/**
 * 音频服务核心模块（2026-08 重构）。
 *
 * 设计原则（替代旧 lib/server/audio-cache）：
 * 1. DB 只记录「已完整下载」的文件；进行中状态只存内存 Map
 * 2. 多用户并发同一首歌 → 内存 Map 去重，上游只打 1 次
 * 3. 所有客户端从磁盘文件读，互不干扰；支持 Range seek
 * 4. seek 超出已下载部分 → 等待下载推进（最长 15 秒）→ 超时返回 503 + Retry-After
 * 5. 完整交付语义：请求区间的字节全部交付——miss 时 body 跟随磁盘写入进度
 *    流式发送（无 Range → 200 完整文件；Range → 206 完整区间），不按当前
 *    已下载字节数截断（截断会让下载类客户端把开头片段当完整文件保存）
 * 6. 下载失败 → 删文件 + 删 Map entry（不留半成品，下次重下）；已建立的
 *    跟随流随之 error，客户端可感知失败并重试
 * 7. 磁盘超配额 → LRU 清理 lastAccessAt 最老的
 *
 * 环境变量（仅 3 个）：
 * - ENABLE_FILE_CACHE       总开关，false 时流式透传上游（不缓存、不支持 seek）
 * - AUDIO_CACHE_DIR         缓存根目录
 * - AUDIO_CACHE_QUOTA_GB    磁盘配额（GB）
 */

import crypto from 'crypto'
import fs from 'fs'
import fsp from 'fs/promises'
import path from 'path'
import { EventEmitter } from 'events'
import { prisma } from '@/lib/db'
import { logger } from '@/lib/logger'
import { checkTrialAudio, estimateDurationFromHead, judgePayloadLength } from '@/lib/server/audio-integrity'
import { qualityFromBytes, meetsRequestedQuality } from '@/lib/quality-options'
import type { QualityType } from '@/lib/types/music'
import { judgeUpstreamPayload, readHeadBytes, mimeFromContainer, mimeFromAudioExt, extFromAudioMime } from '@/lib/server/audio-sniff'
import { sourceHealth, isLikelyLocalNetworkFault, type ByteOutcome } from '@/lib/server/source-health'
import { markFake } from '@/lib/server/source-fake-marks'
import { createHeadAccumulator, matchKnownPlaceholder, observeCompleted } from '@/lib/server/audio-fingerprint'
import {
  getLyricSidecarPath,
  getTranslationLyricSidecarPath,
  isLyricSidecarPath,
} from '@/lib/server/lyric-cache'

// ============================================================================
// 上游 URL 解析契约
// ============================================================================

export interface BackendLaneTrace {
  laneId: string
  endpoint: string
  keyHash: string | null
  platform?: string | null
  songId?: string | null
  quality?: string | null
  sourceName?: string | null
}

/** 一次解析的产物：地址 + 命中的音源名与平台（用于假地址时排除重试与健康度归因） */
export interface ResolvedUpstream {
  url: string
  /** 提供该地址的音源名（provider）；未知传 null */
  provider: string | null
  /**
   * 该地址实际对应的平台（歌曲 source）。跨平台换源后它与 cacheKey 里的 source 不同，
   * 健康度按 `音源×平台` 记账，所以必须由解析方回传，不能从 cacheKey 反推。
   */
  platform?: string | null
  /** 脚本本次实际调用过的后端 lane（仅哈希，不含原始 key） */
  usedLanes?: BackendLaneTrace[]
  /** 本次取址的 runner trace，供候选胜者与下载启动日志串联 */
  traceId?: string
}

export type BadLaneReporter = (
  lanes: BackendLaneTrace[],
  context: { provider: string | null; platform: string | null; cacheKey: string; reason: string },
) => void | Promise<void>

export type UpstreamCandidateResolver = (
  quality: QualityType,
  excludeProviders: ReadonlySet<string>,
  excludeLanes: ReadonlySet<string>,
  deadline: number,
) => AsyncIterable<ResolvedUpstream>

interface OpenedUpstream {
  reader: ReadableStreamDefaultReader<Uint8Array> | null
  preReadChunks: Uint8Array[]
  byteReason: string
  size: number
  stallTimer: NodeJS.Timeout
  contentType: string | null
  provider: string | null
  platform: string | null
  payloadVerdict: 'audio' | 'unverified'
  actualQuality?: QualityType | null
  traceId: string | null
  /** 本次实际请求的上游地址（透传钉住/原地续流用；resolver 只回裸字符串时也有） */
  url: string | null
  /** 前 32KiB 指纹（不足 32KiB 为 null）；与 size 一起标识「这是哪一份文件」 */
  headHash: string | null
}

/**
 * defer=1 透传流的「上游钉住」记录：一次播放实际用的上游地址与文件身份。
 *
 * 为什么需要：透传不落盘，客户端中途断流重连（ExoPlayer 自动重试）或拖动会带着
 * `Range: bytes=N-` 再来一次；每次请求都重新解析候选，可能选到**另一份编码不同的同曲
 * 文件**（不同音源/平台），按旧偏移直接拼上去字节就乱了——线上实测 FLAC 在拼接点后
 * 报 PARSING_CONTAINER_MALFORMED。钉住上次胜出的地址，续传就还是同一份字节；
 * 同一响应内上游掉线也用它原地续流（见 buildPassthroughResponse 的 reopen）。
 */
interface DeferredPin {
  url: string
  size: number
  headHash: string | null
  provider: string | null
  platform: string | null
  traceId: string | null
  expiresAt: number
}

/** 钉住有效期：覆盖一首歌的播放/重试窗口即可，过期让位给新解析 */
const DEFERRED_PIN_TTL_MS = 15 * 60_000
/** 钉住的上游失效后、续传拒绝窗口的剩余寿命（覆盖播放器几秒内的同 Range 重试） */
const DEFERRED_PIN_FAILED_TTL_MS = 15_000
/** 钉住表上限（防泄漏，超出按插入序淘汰最旧） */
const DEFERRED_PIN_LIMIT = 512
/** 透传响应内上游中途掉线时，原地重开同一上游续流的最大次数（整条响应累计） */
const PASSTHROUGH_MAX_RESUME = 8

const QUALITY_RANK: Record<QualityType, number> = {
  '128k': 1,
  '320k': 2,
  flac: 3,
  flac24bit: 4,
}

/**
 * 上游 URL 解析器。
 *
 * 返回裸字符串时视为「provider 未知」，此时假地址无法排除重试（只换音质重试）。
 * 需要精确排除坏源时返回 ResolvedUpstream（见 music-source-manager.getMusicUrlWithProvider）。
 */
export type UpstreamUrlResolver = (excludeProviders: ReadonlySet<string>) => Promise<string | ResolvedUpstream>

// ============================================================================
// 配置
// ============================================================================

export interface AudioServeConfig {
  /** 总开关；false 时退化为流式透传（无磁盘缓存、无 seek） */
  enabled: boolean
  /** 磁盘配额（字节） */
  quotaBytes: number
  /** 缓存根目录（绝对路径） */
  cacheDir: string
}

/** defer=1 播放/预取请求（缓存 miss 时只透传不落盘）的入参 */
export interface DeferredServeOptions {
  cacheKey: string
  upstreamUrlResolver: UpstreamUrlResolver
  rangeHeader: string | null
  ifRangeHeader?: string | null
  isHead: boolean
  intervalSec: number
  minDeclaredBytes?: number | null
  onBadLanes?: BadLaneReporter
  candidateResolver?: UpstreamCandidateResolver
  qualityLadder?: QualityType[]
  candidateWidth?: number
  candidateHoldMs?: number
  firstByteTimeoutMs?: number
  swapChainTimeoutMs?: number
}

/** 达标后后台落盘（/api/audio/feedback qualified）的入参 */
export interface CacheInBackgroundOptions {
  cacheKey: string
  upstreamUrlResolver: UpstreamUrlResolver
  intervalSec: number
  minDeclaredBytes?: number | null
  onCached?: () => Promise<void>
  onBadLanes?: BadLaneReporter
  candidateResolver?: UpstreamCandidateResolver
  qualityLadder?: QualityType[]
  candidateWidth?: number
  candidateHoldMs?: number
  firstByteTimeoutMs?: number
  swapChainTimeoutMs?: number
}

let cachedConfig: AudioServeConfig | null = null

export function getAudioServeConfig(): AudioServeConfig {
  if (cachedConfig) return cachedConfig

  const quotaGb = readInt('AUDIO_CACHE_QUOTA_GB', 10, 1)
  const dir = process.env.AUDIO_CACHE_DIR?.trim() || path.resolve(process.cwd(), 'data/audio-cache')

  cachedConfig = {
    enabled: readBool('ENABLE_FILE_CACHE', true),
    quotaBytes: quotaGb * 1024 * 1024 * 1024,
    cacheDir: dir,
  }
  return cachedConfig
}

function readInt(envVar: string, fallback: number, min = 1): number {
  const raw = process.env[envVar]
  if (raw === undefined || raw === '') return fallback
  const n = Number(raw)
  if (!Number.isFinite(n) || !Number.isInteger(n)) return fallback
  return Math.max(min, n)
}

function readBool(envVar: string, fallback: boolean): boolean {
  const raw = process.env[envVar]?.toLowerCase().trim()
  if (raw === undefined || raw === '') return fallback
  return raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on'
}

/** 仅供测试重置用 */
export function _resetAudioServeConfigForTest(): void {
  cachedConfig = null
}

// ============================================================================
// 路径解析（两级分片，避免单目录文件过多）
// ============================================================================

/** cacheKey → sha256 hex 字符串 */
function hashKey(cacheKey: string): string {
  return crypto.createHash('sha256').update(cacheKey).digest('hex')
}

/**
 * cacheKey（`${原始source}:${原始songmid}:${quality}`）→ 原始歌曲 uid（`source-songmid`）。
 * 真实流量的假音频标记要按歌记住，跨平台换源时 cacheKey 的原始 uid 不变，正好当按歌键用。
 */
function songUidFromCacheKey(cacheKey: string): string | null {
  const parts = cacheKey.split(':')
  return parts.length >= 2 && parts[0] && parts[1] ? `${parts[0]}-${parts[1]}` : null
}

/** contentType → 扩展名（默认 .mp3） */
export function extFromContentType(contentType: string | null | undefined): string {
  if (!contentType) return '.mp3'
  const ct = contentType.toLowerCase().split(';')[0].trim()
  const map: Record<string, string> = {
    'audio/mpeg': '.mp3',
    'audio/mp3': '.mp3',
    'audio/mp4': '.m4a',
    'audio/flac': '.flac',
    'audio/x-flac': '.flac',
    'audio/wav': '.wav',
    'audio/x-wav': '.wav',
    'audio/aac': '.aac',
    'audio/ogg': '.ogg',
    'audio/webm': '.webm',
  }
  // 表里没有的先问嗅探容器表（下载侧已把字节认定的 MIME 写进 contentType，
  // 如 audio/x-dsf / audio/ape 这些本表不认识的），都没有才退到 .mp3
  return map[ct] ?? extFromAudioMime(ct) ?? '.mp3'
}

export interface ResolvedPaths {
  /** 缓存根目录（绝对） */
  root: string
  /** 分片子目录（绝对） */
  shardDir: string
  /** 正式文件绝对路径 */
  filePath: string
  /** DB 中存储的相对路径（相对 root） */
  relativeFilePath: string
}

/** 解析 cacheKey 的所有路径（不触碰磁盘）。contentType 可在 fetch 前传 null。 */
export function resolvePaths(cacheKey: string, contentType: string | null): ResolvedPaths {
  const cfg = getAudioServeConfig()
  const hex = hashKey(cacheKey)
  const dir = hex.substring(0, 2)
  const rest = hex.substring(2)
  const ext = extFromContentType(contentType)
  const relative = path.join(dir, rest + ext)
  const base = path.join(cfg.cacheDir, dir, rest)
  return {
    root: cfg.cacheDir,
    shardDir: path.dirname(base),
    filePath: `${base}${ext}`,
    relativeFilePath: relative,
  }
}

// ============================================================================
// 内存进行中任务表（多用户去重核心）
// ============================================================================

interface InflightEntry {
  /** 上游声明的总大小（fetch header 后才有，初始 null） */
  size: number | null
  /** 已落盘字节数 */
  downloadedBytes: number
  /** contentType */
  contentType: string | null
  /** 已知路径（fetch header 后 resolve） */
  paths: ResolvedPaths | null
  /** 是否已完成（用于 close 后清理） */
  done: boolean
  /** 错误（done=true 且 error 非 null 表示失败） */
  error: Error | null
  /** 进度事件总线 */
  emitter: EventEmitter
  /**
   * 首块载荷判定结果（openUpstream 写入）。
   * 供 post-cache 任务（边听边下入库）判断该文件是否可信——
   * `unverified` 的文件可正常播放但不应进永久音乐库。
   */
  payloadVerdict: 'audio' | 'unverified' | null
  /**
   * 这批字节实际由哪个音源、在哪个平台上提供（openUpstream 写入，含换源重试后的最终值）。
   * 健康度按 `音源×平台` 记账用；provider 未知（resolver 只回传裸字符串）时为 null。
   */
  provider: string | null
  platform: string | null
  /** 高置信度坏载荷出现时，通知解析方把对应后端 lane 拉黑 */
  onBadLanes?: BadLaneReporter
  /** 可选候选流模式：manager 按波并发产出候选，audio-serve 逐个股字节验收 */
  candidateResolver?: UpstreamCandidateResolver
  qualityLadder?: QualityType[]
  candidateWidth?: number
  candidateHoldMs?: number
  firstByteTimeoutMs?: number
  swapChainTimeoutMs?: number
}

class AudioServe {
  /** 进行中任务表：cacheKey → entry */
  private inflight = new Map<string, InflightEntry>()
  /** seek 等待超时 */
  private readonly seekTimeoutMs = 15_000
  /** 503 后建议的重试间隔 */
  private readonly retryAfterSec = 3
  /** 上游 stall 超时（覆盖 fetch header + body 全程，无进展即 abort；默认 30s） */
  private readonly fetchTimeoutMs = 30_000
  /** 上游 URL 解析超时（AUDIO_CACHE_READINESS_TIMEOUT_MS，默认 20s） */
  private readonly resolveTimeoutMs = readInt('AUDIO_CACHE_READINESS_TIMEOUT_MS', 20_000, 1_000)
  /** waitForReadiness 兜底超时（防御纵深；正常情况 resolver/fetch 超时先触发并清理 entry） */
  private readonly readinessFallbackMs = 60_000
  /** 已通过试听校验的 cacheKey（避免每次缓存命中都重复解析文件时长） */
  private readonly verifiedKeys = new Set<string>()
  /** defer=1 透传流钉住的上游（见 DeferredPin 说明） */
  private readonly deferredPins = new Map<string, DeferredPin>()
  /** verifiedKeys 上限：超过后整体清空（粗粒度防泄漏，重新校验一遍代价可接受） */
  private static readonly VERIFIED_KEYS_LIMIT = 10_000
  /**
   * 假地址换源重试上限（不含首次尝试）。
   * 上游返回 HTML/JSON/垃圾字节时，排除该音源重新解析——这类地址会被当成
   * 「成功」遮蔽后续可用音源（见 lib/server/audio-sniff.ts 的说明）。
   * 上限 2 次，避免坏源连锁时把客户端等待时间拖长。
   */
  private readonly maxFakeRetries = readInt('AUDIO_FAKE_URL_RETRIES', 2, 0)
  /**
   * 「Content-Length 短到不可能是完整曲子」这一类的重试上限（不含首次）。
   * 比 HTML 假地址那类要宽得多，是刻意的：这类载荷每次解析都**算成功**，所以只有
   * 把同平台候选逐个排除干净，`getMusicUrlWithProvider` 里那条"同平台全失败才换平台"
   * 才会真正触发。上限只是护栏，实际终点由解析侧的总预算（18s）先到。
   */
  private readonly maxUndersizedRetries = 8
  /**
   * 单源「拿到响应头」的上限。与解析段的 8s 分开计，因为它们是两种故障：
   * 实测真货的 header 最长 1428ms（3s 有 2 倍余量），而挂起的上游会一直占满
   * `fetchTimeoutMs` 那 30 秒——上一轮实测的 41.4 秒里有一半是它。
   */
  private readonly firstByteTimeoutMs = readInt('AUDIO_FIRST_BYTE_TIMEOUT_MS', 3_000, 500)
  /**
   * 整条换源链的墙钟上限。以前只有「重试次数」这一道护栏，而每次重解析都是全新的
   * resolver 调用、各自有预算 ⇒ 8 次数秒的超时能叠到 40 秒以上，用户等到的是比
   * 试听片段更差的「一直转圈」。次数护栏留着，真正封顶的是这里。
   */
  private readonly swapChainTimeoutMs = readInt('AUDIO_SWAP_CHAIN_TIMEOUT_MS', 12_000, 1_000)
  /** 初始化幂等 */
  private initPromise: Promise<void> | null = null

  // --------------------------------------------------------------------------
  // 初始化
  // --------------------------------------------------------------------------

  /** 惰性初始化（创建缓存根目录 + 启动清理）。幂等。 */
  ensureInitialized(): Promise<void> {
    if (!this.initPromise) {
      this.initPromise = this.doInit().catch(e => {
        this.initPromise = null
        logger.error('[AudioServe] 初始化失败:', e)
        throw e
      })
    }
    return this.initPromise
  }

  private async doInit(): Promise<void> {
    const cfg = getAudioServeConfig()
    if (!cfg.enabled) {
      logger.info('[AudioServe] 已禁用（ENABLE_FILE_CACHE=false），将流式透传上游')
      return
    }
    await fsp.mkdir(cfg.cacheDir, { recursive: true })
    logger.info(
      `[AudioServe] 初始化完成 | 目录=${cfg.cacheDir} | 配额=${(cfg.quotaBytes / 1024 / 1024 / 1024).toFixed(1)}GB`
    )
  }

  // --------------------------------------------------------------------------
  // 主入口
  // --------------------------------------------------------------------------

  /**
   * serve 一个音频请求。
   *
   * @param opts.cacheKey     缓存键 `${source}:${songmid}:${quality}`
   * @param opts.upstreamUrlResolver  惰性解析上游 URL 的函数（仅在 miss 时调用）
   * @param opts.rangeHeader  请求的 Range 头（null 表示无 Range）
   * @param opts.isHead       HEAD 请求只返回头
   * @param opts.intervalSec  期望时长（秒，来自歌曲元数据 interval）。用于试听
   *                          片段判定：下载完成后实际时长相差太远则不落库
   *                          （详见 lib/server/audio-integrity.ts）
   * @param opts.minDeclaredBytes  这首歌各声明档位的最小字节数（由调用方从
   *                          musicInfo.types 算）。用于在**拿到 Content-Length 时**
   *                          就识破试听片段，不必等整段下完；null/缺省 = 不校验。
   */
  async serve(opts: {
    cacheKey: string
    upstreamUrlResolver: UpstreamUrlResolver
    rangeHeader: string | null
    /** 请求的 If-Range 头（可选）。文件指纹对不上时忽略 Range、整段重发 200 */
    ifRangeHeader?: string | null
    isHead: boolean
    intervalSec: number
    minDeclaredBytes?: number | null
    /** 高置信度假载荷/试听片段被拒时，按后端 lane 记账（可选） */
    onBadLanes?: BadLaneReporter
    /** 候选流模式（与 upstreamUrlResolver 二选一；优先级更高） */
    candidateResolver?: UpstreamCandidateResolver
    qualityLadder?: QualityType[]
    /** 候选流运行参数覆盖；不传沿用实例默认值 */
    candidateWidth?: number
    candidateHoldMs?: number
    firstByteTimeoutMs?: number
    swapChainTimeoutMs?: number
    /** 音频完整写入缓存后触发的后台任务；失败不影响音频交付。 */
    onCached?: () => Promise<void>
    /**
     * 「从本地文件交付」时回调（非 HEAD；整文件与 206 分片都算），给出文件路径与记账长度。
     * 存在的意义：下载交付要在**响应头发出之前**把 Content-Length 算准，而换写 FLAC
     * 链头会改变总长度，只有拿到"具体是哪个文件"才能预读链头。分片也要回调，是因为外层
     * 必须把续传的 Range 换算到**同一套改写后的字节空间**，否则"打过标签的前半 +
     * 没打的后半"会拼成坏文件。调用方不能自己再查一遍 DB——那会和这里的自愈校验
     * （试听片段判定、文件丢失清理）产生两套结论。
     */
    onServedFromDisk?: (info: { filePath: string; size: number; contentType: string }) => void
  }): Promise<Response> {
    const cfg = getAudioServeConfig()

    // 总开关关闭 → 流式透传（不缓存、不支持 seek）
    if (!cfg.enabled) {
      const resolved = await opts.upstreamUrlResolver(new Set())
      const url = typeof resolved === 'string' ? resolved : resolved.url
      return this.passthroughUpstream(url, opts.rangeHeader)
    }

    // 1. 已完整缓存 → 本地 Range（任意 seek）
    const complete = await this.tryServeFromDisk(
      opts.cacheKey,
      opts.rangeHeader,
      opts.isHead,
      opts.intervalSec,
      opts.onServedFromDisk,
      opts.ifRangeHeader ?? null
    )
    if (complete) {
      this.runPostCacheTask(opts.cacheKey, opts.onCached)
      return complete
    }

    // 2. 进行中 → attach 到现有 entry
    // 3. miss    → 创建 entry 并启动后台下载
    let entry = this.inflight.get(opts.cacheKey)
    if (!entry) {
      entry = await this.startDownload(
        opts.cacheKey,
        opts.upstreamUrlResolver,
        opts.intervalSec,
        opts.onCached,
        opts.minDeclaredBytes ?? null,
        opts.onBadLanes,
        opts.candidateResolver,
        opts.qualityLadder,
        opts.candidateWidth,
        opts.candidateHoldMs,
        opts.firstByteTimeoutMs,
        opts.swapChainTimeoutMs
      )
    }

    // 4. 等待 size 已知（fetch header 返回）—— 上游 hang 时这里有上限
    const ready = await this.waitForReadiness(entry)
    if (!ready) {
      return this.build503('上游响应超时（fetch header 未返回）')
    }

    // 失败的 entry
    if (entry.error instanceof Error) {
      return this.build502(entry.error.message)
    }

    // 无 Content-Length → passthrough（无法 seek，给客户端顺序流）
    if (entry.size === null) {
      // 此分支理论上不会触发：startDownload 时若发现无 CL，会直接 resolve response 给首个客户端
      // 但为防外部调用顺序异常，兜底返回 503
      return this.build503('上游未返回 Content-Length，无法缓存')
    }

    // 5. 计算 serve 范围
    // 进行中的流没有稳定 ETag（文件还在写、mtime 一直在变），带了 If-Range 就无从验证：
    // 按 HTTP 语义忽略 Range、整段重发，绝不拿旧前缀去接一个可能已被替换的文件
    const size = entry.size
    const followRangeHeader = ifRangeAllowsPartial(opts.ifRangeHeader, null) ? opts.rangeHeader : null
    const range = parseRange(followRangeHeader, size)
    if (range === 'unsatisfiable') return buildUnsatisfiable(size)

    const serveRange = range === null ? { start: 0, end: size - 1 } : range

    // 6. 若 start 超出已下载 → 等下载推进
    if (serveRange.start >= entry.downloadedBytes && !entry.done) {
      const ok = await this.waitForBytes(entry, serveRange.start + 1)
      if (!ok) {
        logger.warn(
          `[AudioServe] seek 超时 ${opts.cacheKey} @ ${serveRange.start} (已下载 ${entry.downloadedBytes})`
        )
        return this.build503Retry(`seek 到 ${serveRange.start} 等待超时`)
      }
    }

    // 7. 下载失败
    // 注意：用类型断言绕过 TS 对对象属性的过度窄化（前面 if-return 后 TS 认为 entry.error 是 null，
    // 但 await waitForBytes 后 entry.error 实际可能被设置）
    const failureErr = entry.error as Error | null
    if (failureErr) {
      return this.build502(failureErr.message)
    }

    // 8. 找到实际可读文件路径（entry done 后可能 rename 过）
    const filePath = entry.paths!.filePath
    if (!(await fileExists(filePath))) {
      // 文件丢失（极端情况：entry 刚 close + LRU 删了）
      return this.build503('缓存文件丢失，请重试')
    }

    // 刷新 lastAccessAt（DB）
    void this.touchAccess(opts.cacheKey)

    // 9. 跟随交付请求区间的全部字节（见设计原则 5）：
    //    无 Range → 200 完整文件；Range → 206 完整区间。
    //    body 从磁盘增量读取，跟随 downloadedBytes 推进；上游失败时流 error。
    return buildFollowResponse(
      filePath,
      entry,
      size,
      entry.contentType || 'audio/mpeg',
      serveRange,
      range !== null,
      opts.isHead
    )
  }

  // --------------------------------------------------------------------------
  // 延迟落盘模式（defer=1）：缓存 miss 时只透传，不写盘、不写 DB、不入库
  // --------------------------------------------------------------------------

  /**
   * 新客户端（带 defer=1）的播放/预取入口：
   * - 已缓存（AudioCache）→ 照常从磁盘读，支持 Range/ETag；
   * - miss → 打开上游后直接透传给客户端，**不写磁盘、不写 AudioCache 表、不触发入库**。
   *   客户端累计有效播放 ≥ 1/3 后调 /api/audio/feedback(qualified)，
   *   再由 cacheInBackground() 走正常下载 + 入库流程。
   */
  async streamDeferred(opts: DeferredServeOptions): Promise<Response> {
    const complete = await this.tryServeFromDisk(
      opts.cacheKey,
      opts.rangeHeader,
      opts.isHead,
      opts.intervalSec,
      undefined,
      opts.ifRangeHeader ?? null
    )
    if (complete) {
      // 落盘后磁盘文件才是唯一事实来源，钉住的上游可以放手了
      this.deferredPins.delete(opts.cacheKey)
      return complete
    }

    const entry: InflightEntry = {
      size: null,
      downloadedBytes: 0,
      contentType: null,
      paths: null,
      done: false,
      error: null,
      emitter: new EventEmitter(),
      payloadVerdict: null,
      provider: null,
      platform: null,
      onBadLanes: opts.onBadLanes,
      candidateResolver: opts.candidateResolver,
      qualityLadder: opts.qualityLadder,
      candidateWidth: opts.candidateWidth,
      candidateHoldMs: opts.candidateHoldMs,
      firstByteTimeoutMs: opts.firstByteTimeoutMs,
      swapChainTimeoutMs: opts.swapChainTimeoutMs,
    }

    const minDeclared = opts.minDeclaredBytes ?? null
    const pin = this.getDeferredPin(opts.cacheKey)
    // 非零起点的 Range = 客户端手里已经有这份文件的前缀（中途断流重试 / 拖动）。
    // 此时不能把另一份同曲文件的字节按旧偏移接上去，否则容器直接拼坏。
    const continuation = isNonZeroRangeStart(opts.rangeHeader, opts.ifRangeHeader ?? null)

    let opened: OpenedUpstream | null = null
    if (pin) {
      const pinned = await this.openPinnedUpstream(
        opts.cacheKey,
        entry,
        pin,
        minDeclared,
        opts.intervalSec
      )
      if (pinned && AudioServe.sameDeferredFile(pin, pinned)) {
        opened = pinned
        this.setDeferredPin(opts.cacheKey, pinned)
      } else {
        if (pinned) discardOpenedUpstream(pinned)
        if (continuation) {
          // 钉住的上游已经不可用，重新解析大概率是另一份字节：宁可让客户端从头重取，
          // 也不把两份文件的字节拼成一条流。
          // 钉住留个短命尾巴：播放器几秒内还会对同一个 Range 重试，期间继续拒绝换源拼接；
          // 等它放弃并从头重取（Range 起点 0）时再重新解析。
          pin.expiresAt = Math.min(pin.expiresAt, Date.now() + DEFERRED_PIN_FAILED_TTL_MS)
          this.deferredPins.set(opts.cacheKey, pin)
          logger.warn(`[AudioServe] defer 续传时原上游已失效，拒绝换源拼接: ${opts.cacheKey}`)
          return this.build503Retry('原上游已失效，请从头重新播放')
        }
        this.deferredPins.delete(opts.cacheKey)
      }
    }

    if (!opened) {
      try {
        opened = await this.openUpstream(
          opts.cacheKey,
          entry,
          opts.upstreamUrlResolver,
          minDeclared,
          opts.intervalSec
        )
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e)
        logger.warn(`[AudioServe] defer 透传打开上游失败 ${opts.cacheKey}: ${message}`)
        return this.build502(message)
      }
    }

    // 钉住这份透传实际用的上游：后续 Range 续传、同一响应内的掉线续流都必须是同一份字节
    this.setDeferredPin(opts.cacheKey, opened)
    const pinnedUrl = opened.url
    const pinnedProvider = opened.provider
    const pinnedPlatform = opened.platform
    const pinnedTraceId = opened.traceId
    const openedSize = opened.size
    const openedHead = opened.headHash
    const reopen = pinnedUrl
      ? async (): Promise<OpenedUpstream | null> => {
          const next = await this.openPinnedUpstream(
            opts.cacheKey,
            entry,
            { url: pinnedUrl, provider: pinnedProvider, platform: pinnedPlatform, traceId: pinnedTraceId },
            minDeclared,
            opts.intervalSec
          )
          if (!next) return null
          if (next.size !== openedSize || (openedHead && next.headHash && next.headHash !== openedHead)) {
            discardOpenedUpstream(next)
            return null
          }
          return next
        }
      : undefined

    logger.debug(
      `[AudioServe] defer 透传 ${opts.cacheKey} size=${opened.size} type=${opened.contentType}`
    )
    return buildPassthroughResponse(
      opened,
      opts.rangeHeader,
      opts.ifRangeHeader ?? null,
      opts.isHead,
      reopen
    )
  }

  private getDeferredPin(cacheKey: string): DeferredPin | null {
    const pin = this.deferredPins.get(cacheKey)
    if (!pin) return null
    if (pin.expiresAt <= Date.now()) {
      this.deferredPins.delete(cacheKey)
      return null
    }
    return pin
  }

  private setDeferredPin(cacheKey: string, opened: OpenedUpstream): void {
    if (!opened.url) return
    if (this.deferredPins.size >= DEFERRED_PIN_LIMIT && !this.deferredPins.has(cacheKey)) {
      const oldest = this.deferredPins.keys().next().value
      if (oldest !== undefined) this.deferredPins.delete(oldest)
    }
    this.deferredPins.set(cacheKey, {
      url: opened.url,
      size: opened.size,
      headHash: opened.headHash,
      provider: opened.provider,
      platform: opened.platform,
      traceId: opened.traceId,
      expiresAt: Date.now() + DEFERRED_PIN_TTL_MS,
    })
  }

  private static sameDeferredFile(
    pin: Pick<DeferredPin, 'size' | 'headHash'>,
    opened: Pick<OpenedUpstream, 'size' | 'headHash'>
  ): boolean {
    if (pin.size !== opened.size) return false
    if (pin.headHash && opened.headHash) return pin.headHash === opened.headHash
    return true
  }

  /** 直接用钉住的上游地址开流（不走候选竞速；失败即 null，由调用方决定降级或拒绝） */
  private async openPinnedUpstream(
    cacheKey: string,
    entry: InflightEntry,
    pin: Pick<DeferredPin, 'url' | 'provider' | 'platform' | 'traceId'>,
    minDeclaredBytes: number | null,
    intervalSec: number
  ): Promise<OpenedUpstream | null> {
    try {
      return await this.openUpstream(
        cacheKey,
        entry,
        async () => ({
          url: pin.url,
          provider: pin.provider,
          platform: pin.platform,
          traceId: pin.traceId ?? undefined,
        }),
        minDeclaredBytes,
        intervalSec,
        0,
        false
      )
    } catch {
      return null
    }
  }

  /**
   * 达标后的后台落盘：把整首下载进缓存并触发 onCached（歌词 + 入库）。
   * 已缓存/进行中直接返回，不重复回源。
   */
  async cacheInBackground(opts: CacheInBackgroundOptions): Promise<'cached' | 'inflight' | 'started'> {
    await this.ensureInitialized()
    if (this.inflight.has(opts.cacheKey)) return 'inflight'

    const record = await prisma.audioCache.findUnique({ where: { cacheKey: opts.cacheKey } })
    if (record) {
      const filePath = path.join(getAudioServeConfig().cacheDir, record.filePath)
      if (await fileExists(filePath)) return 'cached'
      await prisma.audioCache.delete({ where: { cacheKey: opts.cacheKey } }).catch(() => {})
    }

    const entry = await this.startDownload(
      opts.cacheKey,
      opts.upstreamUrlResolver,
      opts.intervalSec,
      opts.onCached,
      opts.minDeclaredBytes ?? null,
      opts.onBadLanes,
      opts.candidateResolver,
      opts.qualityLadder,
      opts.candidateWidth,
      opts.candidateHoldMs,
      opts.firstByteTimeoutMs,
      opts.swapChainTimeoutMs
    )
    // 后台下载失败时 runDownload 会 emit('error')；无监听者会同步抛错，
    // 这里挂一个空监听把失败留给 runDownload 自己的日志（失败不落库，下次再触发）。
    entry.emitter.on('error', () => {})
    logger.info(`[AudioServe] 达标后台落盘 ${opts.cacheKey}`)
    return 'started'
  }

  // --------------------------------------------------------------------------
  // 已完整缓存分支
  // --------------------------------------------------------------------------

  private async tryServeFromDisk(
    cacheKey: string,
    rangeHeader: string | null,
    isHead: boolean,
    intervalSec: number,
    onServedFromDisk?: (info: { filePath: string; size: number; contentType: string }) => void,
    ifRangeHeader: string | null = null
  ): Promise<Response | null> {
    try {
      const record = await prisma.audioCache.findUnique({ where: { cacheKey } })
      if (!record || !record.size) return null

      const filePath = path.join(getAudioServeConfig().cacheDir, record.filePath)
      if (!(await fileExists(filePath))) {
        // 文件丢失（手动删除 / 磁盘故障）→ 删 DB 记录，回退到 miss
        logger.warn(`[AudioServe] complete 文件丢失，删除记录: ${cacheKey}`)
        await prisma.audioCache.delete({ where: { cacheKey } }).catch(() => {})
        return null
      }

      // 存量自愈：历史版本可能已把试听片段落库（试听能正常播放，不会触发
      // 前端错误处理）。命中时校验真实时长，发现不完整 → 删记录删文件 →
      // 回 miss 重新解析（后台换可用源后即拉到完整版并重新入库）
      //
      // 同一趟里再复核一次字节：写入侧闸门加之前，认不出容器的载荷也会被落盘
      // （dev 遗留 6 行 octet-stream，其中 1 行盘上真有 1077 万字节；2026-11-14 生产
      // 又查到 7 行声明 audio/x-ogg 的 QMC2 密文，合计 203MB）。命中就原样发出去
      // ⇒ 网页转圈、音箱口 415、壳里报 UNSUPPORTED_FORMAT，而账本看着像"这首歌已经
      // 缓存好了"，没有任何自愈路径。判据用字节而不是 contentType：那列要么撒谎
      // （真 flac 也被标成 audio/x-ogg），要么在老数据里是 null（过去一直按 audio/mpeg
      // 发得好好的，拿它当坏证据会把能播的缓存删掉重下）。读不到字节（head 为 null）
      // 时不结论——那是 IO 故障，不是坏载荷。
      if (!this.verifiedKeys.has(cacheKey)) {
        const trialCheck = await checkTrialAudio(filePath, intervalSec)
        if (trialCheck.trial) {
          logger.warn(
            `[AudioServe] 缓存命中试听片段，删除缓存: ${cacheKey} ` +
              `实际=${trialCheck.actualSec?.toFixed(0)}s 期望=${intervalSec}s`
          )
          await prisma.audioCache.delete({ where: { cacheKey } }).catch(() => {})
          // Windows 下文件被并发读者占用时删除失败 → 成为孤儿，由孤儿扫描回收
          await removeAudioCacheFiles(filePath)
          return null
        }
        const head = await readHeadBytes(filePath)
        if (head && judgeUpstreamPayload({ contentType: record.contentType, head }).verdict !== 'audio') {
          logger.warn(
            `[AudioServe] 缓存里这份字节不是已知音频容器，删除缓存: ${cacheKey} ` +
              `（声明 ${record.contentType || '空'}）— 回 miss 重新解析`
          )
          await prisma.audioCache.delete({ where: { cacheKey } }).catch(() => {})
          await removeAudioCacheFiles(filePath)
          return null
        }
        this.rememberVerifiedKey(cacheKey)
      }

      void this.touchAccess(cacheKey)

      const size = record.size
      // 交付用的 Content-Type 以**磁盘上的容器**为准：AudioCache.contentType 可能是历史脏值
      // （线上实测 `kw:41374994:flac` 记的是 audio/mpeg，而首块魔数是 fLaC），缓存命中路径
      // 不重新嗅探就直接发头，不嗅探的播放器/车机会照抄这个值。
      const contentType = mimeFromAudioExt(path.extname(filePath)) ?? record.contentType ?? 'audio/mpeg'
      // 强 ETag（size+mtime）：文件被更高音质替换后指纹必变。客户端拿旧前缀来续传
      // （Range + If-Range）时指纹对不上 → 忽略 Range 整段重发，绝不把两个文件的字节拼成一条流
      const stat = await fsp.stat(filePath)
      const etag = fileEtag(stat.size, stat.mtimeMs)
      const effectiveRangeHeader = ifRangeAllowsPartial(ifRangeHeader, etag) ? rangeHeader : null
      const range = parseRange(effectiveRangeHeader, size)
      // 本地文件交付（整文件或分片）都要告诉外层：外层要能在**同一套字节空间**里
      // 响应续传的 Range，否则"打过标签的前半 + 没打的后半"会拼成坏文件。
      if (!isHead) onServedFromDisk?.({ filePath, size, contentType })
      if (range === 'unsatisfiable') return buildUnsatisfiable(size)
      if (range === null) return buildFullResponse(filePath, size, contentType, isHead, 0, etag)
      return buildPartialResponse(filePath, size, contentType, range, isHead, etag)
    } catch (e) {
      logger.error(`[AudioServe] tryServeFromDisk 失败 ${cacheKey}:`, e)
      return null
    }
  }

  /** 记录已通过试听校验的 cacheKey；超上限整体清空（重新校验代价可接受） */
  private rememberVerifiedKey(cacheKey: string): void {
    if (this.verifiedKeys.size >= AudioServe.VERIFIED_KEYS_LIMIT) {
      this.verifiedKeys.clear()
    }
    this.verifiedKeys.add(cacheKey)
  }

  // --------------------------------------------------------------------------
  // 下载启动（fetch header 后才知道 size 和 contentType）
  // --------------------------------------------------------------------------

  private async startDownload(
    cacheKey: string,
    upstreamUrlResolver: UpstreamUrlResolver,
    intervalSec: number,
    onCached?: () => Promise<void>,
    minDeclaredBytes: number | null = null,
    onBadLanes?: BadLaneReporter,
    candidateResolver?: UpstreamCandidateResolver,
    qualityLadder?: QualityType[],
    candidateWidth?: number,
    candidateHoldMs?: number,
    firstByteTimeoutMs?: number,
    swapChainTimeoutMs?: number,
  ): Promise<InflightEntry> {
    // 同步占位，保证并发请求只创建一个 entry（多用户去重核心）
    const entry: InflightEntry = {
      size: null,
      downloadedBytes: 0,
      contentType: null,
      paths: null,
      done: false,
      error: null,
      emitter: new EventEmitter(),
      payloadVerdict: null,
      provider: null,
      platform: null,
      onBadLanes,
      candidateResolver,
      qualityLadder,
      candidateWidth,
      candidateHoldMs,
      firstByteTimeoutMs,
      swapChainTimeoutMs,
    }
    this.inflight.set(cacheKey, entry)

    // 后台异步执行（不阻塞调用方）
    void this.runDownload(
      cacheKey,
      entry,
      upstreamUrlResolver,
      intervalSec,
      minDeclaredBytes,
      onCached
    ).catch(e => {
      // 防御纵深：runDownload 内部已 catch，正常不会到这里；
      // 但 emit('error') 在无监听者时会同步抛出（EventEmitter 语义），
      // 避免演变为 unhandled rejection 崩溃进程
      logger.error(`[AudioServe] runDownload 未捕获错误 ${cacheKey}:`, e)
    })

    // 后台触发 LRU 检查（新增一条下载，可能需要清理）
    void this.maybeCollect()

    return entry
  }

  private async runDownload(
    cacheKey: string,
    entry: InflightEntry,
    upstreamUrlResolver: UpstreamUrlResolver,
    intervalSec: number,
    minDeclaredBytes: number | null = null,
    onCached?: () => Promise<void>
  ): Promise<void> {
    let stallTimer: NodeJS.Timeout | null = null
    try {
      // ① 打开上游：解析 URL → fetch → 读首块 → 嗅探载荷真伪。
      //    命中假地址（HTML/JSON/垃圾字节）时排除该音源重新解析——这一步
      //    发生在 entry.size 置位之前，客户端响应尚未构造，换源对其无感知。
      const opened = await this.openUpstream(
        cacheKey,
        entry,
        upstreamUrlResolver,
        minDeclaredBytes,
        intervalSec
      )
      stallTimer = opened.stallTimer
      entry.contentType = opened.contentType
      entry.provider = opened.provider
      entry.platform = opened.platform
      entry.payloadVerdict = opened.payloadVerdict
      // stall 超时覆盖 fetch header + body 全程：每次有新数据进展就续期
      const refreshTimer = () => stallTimer?.refresh()
      const { reader, preReadChunks, size } = opened

      entry.size = size
      entry.paths = resolvePaths(cacheKey, entry.contentType)
      await fsp.mkdir(entry.paths.shardDir, { recursive: true })

      logger.debug(
        `[AudioServe] start ${cacheKey} size=${size} type=${entry.contentType} trace=${opened.traceId || '-'}`
      )

      // 边下边写盘（错误路径销毁句柄并清半成品，避免 Windows 文件锁与孤儿文件删不掉）
      const writeStream = fs.createWriteStream(entry.paths.filePath)

      // 写一块 + 推进进度（首块与后续块共用）；顺手攒头部字节供占位指纹使用（同步，
      // 不在完成后再开一次文件 —— 那会多一个 await 并把 entry.done 往后推）
      const head = createHeadAccumulator()
      const writeChunk = async (chunk: Uint8Array): Promise<void> => {
        refreshTimer()
        head.note(chunk)
        await new Promise<void>((resolve, reject) => {
          writeStream.write(chunk, err => (err ? reject(err) : resolve()))
        })
        entry.downloadedBytes += chunk.length
        entry.emitter.emit('progress', entry.downloadedBytes)
      }

      try {
        if (!reader) throw new Error('upstream body empty')

        try {
          // 首块已在 openUpstream 中读出（用于嗅探与占位指纹），先落盘再继续读剩余块
          for (const chunk of preReadChunks) await writeChunk(chunk)
          for (;;) {
            const { done, value } = await reader.read()
            if (done) break
            // 每收到一块数据就续期 stall 定时器（慢速但持续的下载不误杀）
            await writeChunk(value)
          }
        } finally {
          await reader.cancel().catch(() => {})
        }

        await new Promise<void>((resolve, reject) => {
          writeStream.end((err: Error | null) => (err ? reject(err) : resolve()))
        })
      } catch (downloadError) {
        writeStream.destroy()
        await fsp.unlink(entry.paths.filePath).catch(() => {})
        // 地址与首块都是好的，中途断掉：这个源"给得出内容但传不完"，也是坏证据
        if (entry.provider && entry.platform) {
          sourceHealth.recordByte(
            entry.provider, entry.platform, 'truncated',
            `下载中断：${downloadError instanceof Error ? downloadError.message : String(downloadError)}`.slice(0, 120)
          )
        }
        throw downloadError
      }

      // 校验大小
      if (entry.downloadedBytes !== entry.size) {
        logger.warn(
          `[AudioServe] size mismatch: expected ${entry.size}, got ${entry.downloadedBytes}`
        )
        if (entry.provider && entry.platform) {
          sourceHealth.recordByte(
            entry.provider, entry.platform, 'truncated',
            `字节不完整 ${entry.downloadedBytes}/${entry.size}`
          )
        }
        // 删除半成品文件
        await fsp.unlink(entry.paths.filePath).catch(() => {})
        throw new Error(`下载不完整：${entry.downloadedBytes}/${entry.size}`)
      }

      // 试听片段不落库：解析实际时长与期望时长对比，相差太远仅跳过缓存
      // 写入，交付不受影响（用户可正常试听）。文件不主动删除（避免与并发
      // 读者冲突），自然成为孤儿交由孤儿扫描回收；下次播放 miss 重新拉取，
      // 后台换可用源后拿到完整版才会入库。
      const trialCheck = await checkTrialAudio(entry.paths.filePath, intervalSec)
      // 占位载荷定性：完成后用文件头部指纹登记。首次只登记，第二首撞上同一份字节才定性，
      // 此后同类请求在 openUpstream 阶段就被拒（那一侧还能换源，这里字节已经发完了）。
      const fingerprint = observeCompleted({
        cacheKey,
        size: entry.downloadedBytes,
        headHash: head.hash(),
        trial: trialCheck.trial,
      })
      // 合法重复录音（同一份字节、时长对得上）只留一条 debug，绝不参与落库分支
      if (fingerprint.verdict === 'duplicate-ordinary') {
        logger.debug(
          `[AudioServe] 与 ${fingerprint.otherSong} 是同一份字节但时长相符，按合法重复处理: ${cacheKey}`
        )
      }
      // 字节段的"成功"到这里才记（原先在 openUpstream 拿到合法容器就记）：占位载荷也是
      // 合法容器，先领一次好样本会把连续坏清零，死源永远攒不满冷却阈值。试听片段仍算
      // 好样本——源确实给出了合法音频，只是不完整，那是另一档结论。
      if (
        fingerprint.verdict !== 'placeholder' &&
        entry.payloadVerdict === 'audio' && entry.provider && entry.platform
      ) {
        sourceHealth.recordByte(entry.provider, entry.platform, 'audio', opened.byteReason)
      }
      if (fingerprint.verdict === 'placeholder') {
        // 记成 `fake`：这是"字节合法但内容是占位符"的唯一坏证据，要让它进冷却
        if (entry.provider && entry.platform) {
          const reason = `占位载荷：与 ${fingerprint.otherSong} 是同一份字节`
          sourceHealth.recordByte(entry.provider, entry.platform, 'fake', reason)
          void markFake(entry.provider, entry.platform, reason, songUidFromCacheKey(cacheKey))
        }
        logger.warn(
          `[AudioServe] 占位载荷不落库: ${cacheKey} — 与 ${fingerprint.otherSong} 同一份字节（源 ${entry.provider ?? '未知'}）`
        )
      } else if (trialCheck.trial) {
        logger.warn(
          `[AudioServe] 试听片段不落库: ${cacheKey} ` +
            `实际=${trialCheck.actualSec?.toFixed(0)}s 期望=${intervalSec}s`
        )
      } else {
        // 写入 DB（complete）
        await prisma.audioCache.upsert({
          where: { cacheKey },
          create: {
            cacheKey,
            filePath: entry.paths.relativeFilePath,
            size,
            contentType: entry.contentType,
          },
          update: {
            filePath: entry.paths.relativeFilePath,
            size,
            contentType: entry.contentType,
            lastAccessAt: new Date(),
          },
        })
        // 载荷未经证实（未知容器）→ 只当缓存用，不触发入库等 post-cache 任务。
        // 缓存命中路径完全不查源，坏文件留在缓存里影响有限且会随 LRU 淘汰；
        // 而永久音乐库优先于在线源且无自愈路径（见 music-library），不能进。
        if (entry.payloadVerdict === 'audio') {
          this.runPostCacheTask(cacheKey, onCached)
        } else {
          logger.warn(
            `[AudioServe] 载荷未证实，跳过入库等缓存后任务: ${cacheKey}（文件保留为缓存）`
          )
        }
      }

      entry.done = true
      entry.emitter.emit('complete', entry.downloadedBytes)
      logger.debug(`[AudioServe] complete ${cacheKey}`)
    } catch (e) {
      entry.error = e instanceof Error ? e : new Error(String(e))
      entry.done = true
      entry.emitter.emit('error', entry.error)
      logger.warn(`[AudioServe] failed ${cacheKey}: ${entry.error.message}`)
    } finally {
      if (stallTimer) clearTimeout(stallTimer)
      // 完成（成功或失败）后从 Map 移除
      // - 成功 → DB 已是事实来源，新请求查 DB 命中
      // - 失败 → 下次请求重新 startDownload
      this.inflight.delete(cacheKey)
      entry.emitter.removeAllListeners()
    }
  }

  /** 后台执行缓存关联任务（如精确歌词落盘），不阻塞音频响应。 */
  private runPostCacheTask(cacheKey: string, task?: () => Promise<void>): void {
    if (!task) return
    void task().catch(error => {
      logger.warn(`[AudioServe] 缓存后任务失败 ${cacheKey}:`, error)
    })
  }

  // --------------------------------------------------------------------------
  // 上游打开（解析 → fetch → 首块嗅探 → 假地址换源重试）
  // --------------------------------------------------------------------------

  /**
   * 打开上游并返回可读流 + 首块字节。
   *
   * 关键点：**在 entry.size 置位之前完成载荷嗅探**。假地址（HTML/JSON/垃圾字节）
   * 在此阶段被识别并排除该音源重新解析——因为客户端响应要等 waitForReadiness
   * （size 非空）才构造，换源对客户端完全无感知，也不会交付错误字节。
   *
   * `unverified` 只剩一种情形：**一个字节都没拿到 / 首块太短看不清**（见 audio-sniff
   * 的 MIN_JUDGABLE_BYTES）⇒ 没有字节证据，按上游声明继续，交给播放端。
   * 反过来，"拿到足够字节却认不出已知容器"从 2026-11-14 起算 `reject`：生产实测那类
   * 载荷是 QMC2 密文（`.mflac` 原文，声明被写成 `audio/x-ogg`），一旦落进缓存，
   * 以后每次命中都原样重发、播放器只报 UNSUPPORTED_FORMAT，且没有任何自愈路径。
   */
  private async openUpstream(
    cacheKey: string,
    entry: InflightEntry,
    upstreamUrlResolver: UpstreamUrlResolver,
    minDeclaredBytes: number | null = null,
    intervalSec = 0,
    retryLimit?: number,
    useCandidateStream = true,
  ): Promise<OpenedUpstream> {
    if (useCandidateStream && entry.candidateResolver && entry.qualityLadder?.length) {
      return this.openCandidateUpstream(cacheKey, entry, minDeclaredBytes, intervalSec)
    }
    const excluded = new Set<string>()
    let attempt = 0
    let sizeAttempt = 0
    const fakeRetries = retryLimit ?? this.maxFakeRetries
    const undersizedRetries = retryLimit ?? this.maxUndersizedRetries
    const chainTimeoutMs = entry.swapChainTimeoutMs ?? this.swapChainTimeoutMs
    const firstByteTimeoutMs = entry.firstByteTimeoutMs ?? this.firstByteTimeoutMs
    const chainStart = Date.now()

    for (;;) {
      // 整条链的墙钟闸：先算还剩多少，不够一次解析就直接认输，不再试下一只源
      const chainLeftMs = chainTimeoutMs - (Date.now() - chainStart)
      if (chainLeftMs <= 0) {
        logger.warn(
          `[AudioServe] 换源链已用满 ${chainTimeoutMs}ms（已排除 ${excluded.size} 只），停止重试: ${cacheKey}`
        )
        throw new Error(`换源链超过 ${chainTimeoutMs}ms 上限，未取到可播的整曲`)
      }
      // ① URL 解析：洛雪脚本挂起时不再永久卡死（inflight entry 也不残留）
      const resolved = await this.withTimeout(
        upstreamUrlResolver(excluded),
        Math.min(this.resolveTimeoutMs, chainLeftMs),
        '解析上游 URL 超时',
      )
      const url = typeof resolved === 'string' ? resolved : resolved.url
      const provider = typeof resolved === 'string' ? null : resolved.provider
      const usedLanes = typeof resolved === 'string' ? [] : (resolved.usedLanes || [])
      const traceId = typeof resolved === 'string' ? null : (resolved.traceId || null)
      // 平台以解析方回传为准（跨平台换源后与 cacheKey 里的 source 不同）；
      // 老式只回传裸字符串的调用方没有这个信息，退回用 cacheKey 首段猜，且没有 provider
      // 时下面根本不记账，所以这个退回值只可能在"换源但没回传平台"的边角场景被用到。
      const platform = (typeof resolved === 'string' ? null : resolved.platform) ?? cacheKey.split(':')[0] ?? null
      /** 字节段唯一能识破"有地址但播不了"的一段；provider 未知时无法归因，直接不记 */
      const recordByte = (outcome: ByteOutcome, reason?: string) => {
        if (!provider || !platform) return
        sourceHealth.recordByte(provider, platform, outcome, reason)
        // 假音频/试听片段/占位载荷是字节级确定性证据：同步落一份持久标记（重启不丢，
        // 建议层据此摘成员、按歌跳过、启动注入冷却）；truncated/http-error 不持久化
        if (outcome === 'fake') {
          void markFake(provider, platform, reason ?? '假音频', songUidFromCacheKey(cacheKey))
        }
      }
      const reportBadLanes = async (reason: string) => {
        if (!entry.onBadLanes || usedLanes.length === 0) return
        try {
          await entry.onBadLanes(usedLanes, { provider, platform, cacheKey, reason })
        } catch (error) {
          logger.warn('[AudioServe] 后端 lane 负缓存上报失败:', error instanceof Error ? error.message : error)
        }
      }
      entry.provider = provider
      entry.platform = platform

      const controller = new AbortController()
      // 先按「拿响应头」的短闸计时；头一到手就换回正文的 stall 口径（有进展即续期），
      // 所以这条不会误伤慢速但正常的整曲下载
      let stallTimer: NodeJS.Timeout = setTimeout(
        () => controller.abort(),
        firstByteTimeoutMs
      )
      if (stallTimer.unref) stallTimer.unref()

      let resp: Response
      try {
        resp = await fetch(url, {
          signal: controller.signal,
          headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
        })
      } catch (e) {
        clearTimeout(stallTimer)
        // DNS/连不上这类是本机或出口的故障，不是这个源的错：开豁免窗，期间不记坏，
        // 否则一次断网会把全部音源一起冤枉成坏源（护栏见 source-health 的头注释）
        if (isLikelyLocalNetworkFault(e)) {
          sourceHealth.markNetworkOutage()
          logger.warn('[AudioServe] 本机网络疑似故障，本次不计音源坏样本：', e instanceof Error ? e.message : e)
        } else {
          recordByte('http-error', e instanceof Error ? e.message : String(e))
        }
        throw e
      }

      // 响应头已到手 ⇒ 换回正文口径（30s、每有进展即续期）
      clearTimeout(stallTimer)
      stallTimer = setTimeout(() => controller.abort(), this.fetchTimeoutMs)
      if (stallTimer.unref) stallTimer.unref()

      // 非 2xx 属上游侧失败：换源重试（此前直接抛错，慢源会一直挡路）
      if (!resp.ok) {
        await resp.body?.cancel().catch(() => {})
        clearTimeout(stallTimer)
        recordByte('http-error', `上游返回 ${resp.status}`)
        if (provider && attempt < fakeRetries) {
          attempt++
          excluded.add(provider)
          logger.warn(
            `[AudioServe] 上游返回 ${resp.status}，换源重试（排除 ${provider}）: ${cacheKey}`
          )
          continue
        }
        throw new Error(`upstream ${resp.status} ${resp.statusText}`)
      }

      const cl = resp.headers.get('content-length')
      const size = cl ? parseInt(cl, 10) : NaN
      const contentType = resp.headers.get('content-type')

      // 无 Content-Length → 无法缓存（消费 body 释放连接后走错误路径）
      if (!Number.isFinite(size) || size <= 0) {
        await resp.body?.cancel().catch(() => {})
        clearTimeout(stallTimer)
        throw new Error('上游未返回 Content-Length，无法缓存（建议启用透传模式）')
      }

      // ② 读首块用于嗅探（后续块在 runDownload 中继续读同一个 reader）
      const reader = resp.body?.getReader() ?? null
      if (!reader) {
        clearTimeout(stallTimer)
        throw new Error('upstream body empty')
      }

      let firstChunk: Uint8Array | null = null
      const first = await reader.read()
      if (!first.done && first.value) firstChunk = first.value

      const judgment = judgeUpstreamPayload({ contentType, head: firstChunk })

      if (judgment.verdict === 'reject') {
        await reader.cancel().catch(() => {})
        clearTimeout(stallTimer)
        // 最高置信度的坏证据：HTTP 200 但字节是 HTML/JSON/图片等
        recordByte('fake', judgment.reason)
        await reportBadLanes(judgment.reason)
        if (provider && attempt < fakeRetries) {
          attempt++
          excluded.add(provider)
          logger.warn(
            `[AudioServe] 假地址换源重试（排除 ${provider}）: ${cacheKey} — ${judgment.reason}`
          )
          continue
        }
        logger.warn(
          `[AudioServe] 上游返回非音频内容（无可换音源）: ${cacheKey} — ${judgment.reason}`
        )
        throw new Error(`上游返回非音频内容：${judgment.reason}`)
      }

      // 交付长度判据：主判据是**首块解出的真实时长**，解不出才退回字节比值兜底。
      // 这类载荷 HTTP 200、容器也合法，字节嗅探放得过；而下载完成后那次时长判定
      // 只「不落库、照样交付」⇒ 用户先听 60 秒再没声，源也不换。这里只看到首块就判，
      // 正文一字节都不下：记坏 + 排除该源重新解析，同平台用尽后跨平台换源自动接手。
      const lenCheck = judgePayloadLength({
        head: firstChunk,
        sizeBytes: size,
        minDeclaredBytes,
        intervalSec,
        container: judgment.container ?? null
      })
      if (lenCheck.reject) {
        await reader.cancel().catch(() => {})
        clearTimeout(stallTimer)
        const reason = `疑似试听片段（${lenCheck.basis}）：${lenCheck.detail}`
        recordByte('fake', reason)
        await reportBadLanes(reason)
        // provider 认不出来就既不能记账也不能排除，只能直接失败——别拿同一个地址原地打转
        if (provider && !excluded.has(provider) && sizeAttempt < undersizedRetries) {
          sizeAttempt++
          excluded.add(provider)
          logger.warn(
            `[AudioServe] 时长不足整曲、换源重试（排除 ${provider}）: ${cacheKey} — ${reason}`
          )
          continue
        }
        logger.warn(`[AudioServe] 时长不足整曲（无可换音源）: ${cacheKey} — ${reason}`)
        throw new Error(`上游载荷疑似试听片段：${reason}`)
      }

      // 指纹要 32KiB 头部，而真实 HTTPS 首块只有一个 TLS 记录那么大（生产实测同一地址
      // 三次都是 16147 字节）⇒ 只拿首块算哈希会恒为 null，这道闸门就永远不通电。
      // 这里继续预读到攒满 32KiB 或上游结束，预读到的块随返回交给下载器原样写盘。
      // 代价实测 0~154ms（4 次，中位约 43ms），远小于换源重取一次。
      const preReadChunks: Uint8Array[] = firstChunk ? [firstChunk] : []
      const preHead = createHeadAccumulator()
      if (firstChunk) preHead.note(firstChunk)
      while (preHead.hash() === null) {
        const more = await reader.read()
        if (more.done) break
        if (!more.value || more.value.length === 0) continue
        stallTimer.refresh()
        preReadChunks.push(more.value)
        preHead.note(more.value)
      }

      // 占位载荷：同一份头部字节 + 同一声明大小已经发给过**别的歌**。到这里字节已经是
      // 合法音频，所以容器嗅探放得过、只有跨歌曲指纹能识破（成因见 audio-fingerprint 头注释）。
      // 拦在这里是因为此时 entry.size 还没置位、客户端响应尚未构造，换源对调用方无感知。
      {
        const hit = matchKnownPlaceholder({ cacheKey, size, headHash: preHead.hash() })
        if (hit) {
          await reader.cancel().catch(() => {})
          clearTimeout(stallTimer)
          recordByte('fake', `占位载荷：与 ${hit.otherSong} 是同一份字节`)
          if (provider && attempt < fakeRetries) {
            attempt++
            excluded.add(provider)
            logger.warn(
              `[AudioServe] 占位载荷换源重试（排除 ${provider}）: ${cacheKey} — 与 ${hit.otherSong} 同一份字节`
            )
            continue
          }
          logger.warn(`[AudioServe] 占位载荷（无可换音源）: ${cacheKey} — 与 ${hit.otherSong} 同一份字节`)
          throw new Error('上游返回占位载荷（同一份字节已发给其他歌曲）')
        }
      }

      if (judgment.verdict === 'unverified') {
        // 走到这里只可能是"没拿到足够字节"（首块为空或短于 12 字节）——没有字节证据，
        // 只能按上游声明继续交付；这类文件同样不进永久音乐库（见 music-library 的入库门槛）。
        recordByte('unverified', judgment.reason)
        logger.warn(
          `[AudioServe] 首块字节不足、无法按容器判定（按可交付处理，不落永久库）: ${cacheKey} — ${judgment.reason}`
        )
      }

      // 字节证据优先：认出容器就用它的 MIME，认不出（unverified）才沿用上游声明。
      // 上游 Content-Type 会撒谎（全库实测把 FLAC 标成 audio/mpeg 是常态），而缓存
      // 文件名、AudioCache.contentType、响应头三处都由这个值派生——在此纠正一次即可。
      const byteMime = mimeFromContainer(judgment.container)
      if (byteMime && byteMime !== judgment.contentType) {
        logger.info(
          `[AudioServe] 上游 Content-Type 与容器不符，按字节认定 ${byteMime}（原声明 ${judgment.contentType}）: ${cacheKey}`
        )
      }
      entry.contentType = byteMime ?? contentType
      entry.payloadVerdict = judgment.verdict === 'audio' ? 'audio' : 'unverified'
      // 字节段的"成功"不在这里记：占位载荷是合法容器，先领一次好样本会把连续坏清零
      // （source-health 一条好样本即清零），死源永远攒不满冷却阈值、下一首照样选它。
      // 挪到完成阶段，与试听/指纹判据一起下结论。
      const estimated = estimateDurationFromHead(firstChunk, size, judgment.container)
      const actualQuality = qualityFromBytes({
        container: judgment.container,
        sizeBytes: size,
        durationSec: estimated.sec ?? intervalSec,
      })
      return {
        reader,
        preReadChunks,
        byteReason: judgment.reason,
        size,
        stallTimer,
        contentType: entry.contentType,
        provider,
        platform,
        payloadVerdict: entry.payloadVerdict === 'audio' ? 'audio' : 'unverified',
        actualQuality,
        traceId,
        url,
        headHash: preHead.hash(),
      }
    }
  }

  private async openCandidateUpstream(
    cacheKey: string,
    entry: InflightEntry,
    minDeclaredBytes: number | null,
    intervalSec: number,
  ): Promise<OpenedUpstream> {
    const resolver = entry.candidateResolver!
    const ladder = entry.qualityLadder!
    const chainStart = Date.now()
    const deadline = chainStart + (entry.swapChainTimeoutMs ?? this.swapChainTimeoutMs)
    const holdMs = entry.candidateHoldMs ?? 2_000
    const maxOpen = Math.max(1, Math.min(entry.candidateWidth ?? 6, 16))
    let fallback: { opened: OpenedUpstream; quality: QualityType; at: number } | null = null
    const discardOpened = (opened: OpenedUpstream) => {
      clearTimeout(opened.stallTimer)
      opened.reader?.cancel().catch(() => {})
    }
    const discardFallback = () => {
      if (!fallback) return
      discardOpened(fallback.opened)
      fallback = null
    }

    type NextEvent =
      | { type: 'candidate'; candidate: ResolvedUpstream }
      | { type: 'done' }
      | { type: 'iterator-error' }
    type OpenEvent =
      | { type: 'opened'; index: number; opened: OpenedUpstream }
      | { type: 'open-error'; index: number; candidate: ResolvedUpstream }
      | { type: 'abandoned' }
    type RaceEvent = NextEvent | OpenEvent | { type: 'timer' }

    for (const quality of ladder) {
      if (Date.now() >= deadline) break
      const excludedProviders = new Set<string>()
      const excludedLanes = new Set<string>()
      const iterator = resolver(quality, excludedProviders, excludedLanes, deadline)[Symbol.asyncIterator]()
      const pending = new Map<number, Promise<RaceEvent>>()
      let nextRequest: Promise<NextEvent> | null = null
      let iteratorDone = false
      let abandoned = false
      let nextIndex = 0
      const requestNext = (): Promise<NextEvent> => {
        if (!nextRequest) {
          nextRequest = iterator.next().then(
            result => result.done
              ? { type: 'done' as const }
              : { type: 'candidate' as const, candidate: result.value },
            () => ({ type: 'iterator-error' as const }),
          )
        }
        return nextRequest
      }
      const excludeCandidate = (candidate: ResolvedUpstream) => {
        if (candidate.provider) excludedProviders.add(candidate.provider)
        for (const lane of candidate.usedLanes || []) excludedLanes.add(lane.laneId)
      }

      try {
        while (Date.now() < deadline) {
          if (fallback && Date.now() - fallback.at >= holdMs) {
            abandoned = true
            return fallback.opened
          }
          if (iteratorDone && pending.size === 0) break

          const racers: Promise<RaceEvent>[] = [...pending.values()]
          if (!iteratorDone && pending.size < maxOpen) racers.push(requestNext())
          const now = Date.now()
          const holdLeft = fallback ? Math.max(0, holdMs - (Date.now() - fallback.at)) : Infinity
          const waitMs = Math.min(deadline - now, holdLeft)
          racers.push(sleep(waitMs).then(() => ({ type: 'timer' as const })))
          const event = await Promise.race(racers)

          if (event.type === 'timer') {
            if (fallback) {
              abandoned = true
              return fallback.opened
            }
            abandoned = true
            break
          }
          if (event.type === 'candidate') {
            nextRequest = null
            const candidate = event.candidate
            const index = nextIndex++
            const task = this.openUpstream(
              cacheKey,
              entry,
              async () => candidate,
              minDeclaredBytes,
              intervalSec,
              0,
              false,
            ).then<RaceEvent, RaceEvent>(
              opened => abandoned
                ? { type: 'abandoned' }
                : { type: 'opened', index, opened },
              () => abandoned
                ? { type: 'abandoned' }
                : { type: 'open-error', index, candidate },
            )
            pending.set(index, task)
            continue
          }
          if (event.type === 'done' || event.type === 'iterator-error') {
            nextRequest = null
            iteratorDone = true
            continue
          }
          if (event.type === 'abandoned') continue

          pending.delete(event.index)
          if (event.type === 'open-error') {
            excludeCandidate(event.candidate)
            continue
          }

          const opened = event.opened
          const actual = opened.actualQuality || null
          if (meetsRequestedQuality(actual, quality)) {
            abandoned = true
            discardFallback()
            logger.info(
              `[AudioServe] 候选胜出: ${cacheKey} 请求=${quality} 实际=${actual} trace=${opened.traceId || '-'}`,
            )
            return opened
          }
          const candidateRank = actual ? QUALITY_RANK[actual] : 0
          const fallbackRank = fallback?.quality ? QUALITY_RANK[fallback.quality] : 0
          if (!fallback || candidateRank > fallbackRank) {
            discardFallback()
            fallback = { opened, quality: actual || '128k', at: Date.now() }
            logger.info(
              `[AudioServe] 保留低档可播兜底: ${cacheKey} 请求=${quality} 实际=${actual || '未知'}，最多等待 ${holdMs}ms trace=${opened.traceId || '-'}`,
            )
          } else {
            discardOpened(opened)
          }
        }
      } finally {
        try { const closing = iterator.return?.(); closing?.catch(() => {}) } catch {}
      }
      if (fallback) {
        abandoned = true
        return fallback.opened
      }
    }
    throw new Error('所有并发候选均未提供可播音频')
  }

  // --------------------------------------------------------------------------
  // 等待机制
  // --------------------------------------------------------------------------

  /** 等 size 已知（fetch header 返回）。带兜底超时（正常由 resolver/fetch 超时先触发并清理 entry） */
  private waitForReadiness(entry: InflightEntry): Promise<boolean> {
    if (entry.size !== null || entry.error) return Promise.resolve(true)
    return new Promise(resolve => {
      let timer: NodeJS.Timeout | null = null
      const onReady = () => {
        cleanup()
        resolve(true)
      }
      const onError = () => {
        cleanup()
        resolve(true) // error 也算 ready，让调用方走 error 分支
      }
      const cleanup = () => {
        if (timer) clearTimeout(timer)
        entry.emitter.off('progress', onReady)
        entry.emitter.off('complete', onError)
        entry.emitter.off('error', onError)
      }
      // 兜底：resolver(20s) + fetch(30s) + 余量；正常情况 runDownload 侧超时先触发
      timer = setTimeout(() => {
        cleanup()
        resolve(false)
      }, this.readinessFallbackMs)
      // progress 首次触发即表示 size 已知
      entry.emitter.once('progress', onReady)
      entry.emitter.once('error', onError)
      entry.emitter.once('complete', onError)
    })
  }

  /** 等下载推进到 target 字节。超时返回 false。 */
  private waitForBytes(entry: InflightEntry, target: number): Promise<boolean> {
    if (entry.downloadedBytes >= target) return Promise.resolve(true)
    if (entry.done) return Promise.resolve(entry.downloadedBytes >= target)

    return new Promise(resolve => {
      let settled = false
      const finish = (ok: boolean) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        entry.emitter.off('progress', onProgress)
        entry.emitter.off('complete', onComplete)
        entry.emitter.off('error', onError)
        resolve(ok)
      }
      const timer = setTimeout(() => finish(false), this.seekTimeoutMs)
      const onProgress = (downloaded: number) => {
        if (downloaded >= target) finish(true)
      }
      const onComplete = () => finish(entry.downloadedBytes >= target)
      const onError = () => finish(false)
      entry.emitter.on('progress', onProgress)
      entry.emitter.on('complete', onComplete)
      entry.emitter.on('error', onError)
    })
  }

  /** 给 Promise 加超时的通用辅助（超时后 reject，定时器清理） */
  private async withTimeout<T>(p: Promise<T>, timeoutMs: number, label: string): Promise<T> {
    let timer: NodeJS.Timeout | null = null
    try {
      return await Promise.race([
        p,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error(`${label}（${Math.round(timeoutMs / 1000)}s）`)), timeoutMs)
        }),
      ])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  // --------------------------------------------------------------------------
  // passthrough（ENABLE_FILE_CACHE=false）
  // --------------------------------------------------------------------------

  private async passthroughUpstream(
    upstreamUrl: string,
    rangeHeader: string | null
  ): Promise<Response> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.fetchTimeoutMs)
    if (timer.unref) timer.unref()
    let resp: Response
    try {
      resp = await fetch(upstreamUrl, {
        signal: controller.signal,
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
          ...(rangeHeader ? { Range: rangeHeader } : {}),
        },
      })
    } finally {
      // 仅覆盖 header 阶段；body 交给运行时流转（与透传语义一致）
      clearTimeout(timer)
    }
    const headers: Record<string, string> = { 'Cache-Control': 'no-store' }
    const ct = resp.headers.get('content-type')
    if (ct) headers['Content-Type'] = ct
    const cl = resp.headers.get('content-length')
    if (cl) headers['Content-Length'] = cl
    return new Response(resp.body, { status: resp.status, headers })
  }

  // --------------------------------------------------------------------------
  // LRU 清理
  // --------------------------------------------------------------------------

  /** 触发一次 LRU 检查（达配额 80% 时清理到 70%） */
  private async maybeCollect(): Promise<void> {
    try {
      const cfg = getAudioServeConfig()
      const current = await this.getCurrentBytes()
      const high = cfg.quotaBytes * 0.8
      const low = cfg.quotaBytes * 0.7
      if (current < high) return

      logger.info(
        `[AudioServe] LRU 触发：当前 ${(current / 1024 / 1024).toFixed(1)}MB，清理到 ${((low / 1024 / 1024) / 1024).toFixed(1)}GB`
      )
      await this.collectGarbage(low)
    } catch (e) {
      logger.error('[AudioServe] LRU 清理失败:', e)
    }
  }

  /** 当前磁盘缓存总字节（DB 聚合） */
  async getCurrentBytes(): Promise<number> {
    const agg = await prisma.audioCache.aggregate({ _sum: { size: true } })
    return agg._sum.size ?? 0
  }

  /**
   * 清理到 targetBytes：按 lastAccessAt 升序删除最老的。
   * 同步删 DB 记录与磁盘文件。
   */
  async collectGarbage(targetBytes: number): Promise<{ deleted: number; bytesFreed: number }> {
    const cfg = getAudioServeConfig()
    let current = await this.getCurrentBytes()
    if (current <= targetBytes) return { deleted: 0, bytesFreed: 0 }

    let deleted = 0
    let bytesFreed = 0

    // 分批扫描，避免一次拉太多
    while (current > targetBytes) {
      const batch = await prisma.audioCache.findMany({
        orderBy: { lastAccessAt: 'asc' },
        take: 50,
      })
      if (batch.length === 0) break

      for (const row of batch) {
        const filePath = path.join(cfg.cacheDir, row.filePath)
        await removeAudioCacheFiles(filePath)
        await prisma.audioCache.delete({ where: { cacheKey: row.cacheKey } }).catch(() => {})
        deleted++
        bytesFreed += row.size ?? 0
        current -= row.size ?? 0
        if (current <= targetBytes) break
      }
    }

    if (deleted > 0) {
      logger.info(`[AudioServe] LRU 清理：删除 ${deleted} 个文件，释放 ${bytesFreed} 字节`)
    }
    return { deleted, bytesFreed }
  }

  // --------------------------------------------------------------------------
  // 辅助
  // --------------------------------------------------------------------------

  /** 刷新 DB 中 lastAccessAt（serve 命中时调用，LRU 依据） */
  private async touchAccess(cacheKey: string): Promise<void> {
    try {
      await prisma.audioCache.update({
        where: { cacheKey },
        data: { lastAccessAt: new Date() },
      })
    } catch {
      // 记录可能已被 LRU 删，忽略
    }
  }

  private build503(message: string): Response {
    return new Response(
      JSON.stringify({ success: false, error: { code: 'READINESS_TIMEOUT', message } }),
      { status: 503, headers: { 'Content-Type': 'application/json' } }
    )
  }

  private build503Retry(message: string): Response {
    return new Response(
      JSON.stringify({ success: false, error: { code: 'SEEK_TIMEOUT', message } }),
      {
        status: 503,
        headers: {
          'Content-Type': 'application/json',
          'Retry-After': String(this.retryAfterSec),
        },
      }
    )
  }

  private build502(message: string): Response {
    return new Response(
      JSON.stringify({ success: false, error: { code: 'UPSTREAM_FAILED', message } }),
      { status: 502, headers: { 'Content-Type': 'application/json' } }
    )
  }
}

// ============================================================================
// 响应构造（与旧 serve.ts 等价，独立实现避免循环依赖）
// ============================================================================

export interface RangeSpec {
  start: number
  end: number
}

/**
 * 文件内容指纹（强 ETag）：`size-mtimeMs`。
 *
 * 音质升级替换文件后 size/mtime 必变，指纹跟着变；客户端拿旧前缀来续传时
 * 靠它（If-Range）就能被识破——见 [ifRangeAllowsPartial] 与 2026-12-13 线上
 * 「两个文件的字节拼成一条流」那次事故。
 */
export function fileEtag(size: number, mtimeMs: number): string {
  return `"${size.toString(16)}-${Math.floor(mtimeMs).toString(16)}"`
}

/**
 * If-Range 校验：true = 允许按 Range 回 206；false = 必须忽略 Range、整段重发 200。
 *
 * - 没带 If-Range：放行（旧客户端行为不变）
 * - 带了：只认**强比较且完全相等**的 ETag；`W/` 弱校验、HTTP 日期形式、
 *   没有 ETag（如进行中的跟随流）一律不算匹配 —— 宁可整段重发多花一次流量，
 *   也不把"旧文件的前缀 + 新文件的后缀"拼成一条流交给播放器。
 */
export function ifRangeAllowsPartial(ifRangeHeader: string | null | undefined, etag: string | null): boolean {
  if (!ifRangeHeader) return true
  const v = ifRangeHeader.trim()
  if (!v) return true
  if (!etag || etag.startsWith('W/')) return false
  return v === etag
}

/** 解析 Range 头。null = 无 Range；'unsatisfiable' = 416；对象 = 有效范围 */
export function parseRange(rangeHeader: string | null, size: number): RangeSpec | 'unsatisfiable' | null {
  if (!rangeHeader || !rangeHeader.startsWith('bytes=')) return null
  const spec = rangeHeader.slice(6).trim()
  if (spec.includes(',')) return null

  const m = spec.match(/^(\d*)-(\d*)$/)
  if (!m) return null

  const startRaw = m[1]
  const endRaw = m[2]

  let start: number
  let end: number

  if (startRaw === '' && endRaw === '') return null
  if (startRaw === '') {
    const n = parseInt(endRaw, 10)
    if (!Number.isFinite(n) || n <= 0) return null
    start = Math.max(0, size - n)
    end = size - 1
  } else if (endRaw === '') {
    start = parseInt(startRaw, 10)
    if (!Number.isFinite(start)) return null
    end = size - 1
  } else {
    start = parseInt(startRaw, 10)
    end = parseInt(endRaw, 10)
    if (!Number.isFinite(start) || !Number.isFinite(end) || start > end) return null
    end = Math.min(end, size - 1)
  }

  if (start > size - 1) return 'unsatisfiable'
  if (start < 0) start = 0
  return { start, end }
}

/**
 * 把 Node fs.ReadStream 包装成 Web ReadableStream<Uint8Array>。
 *
 * 必要性：直接把 fs.ReadStream cast 成 ReadableStream 传给 Next.js Response，
 * 客户端拖动进度条取消请求时，undici 会调用 stream.cancel()；此时若底层
 * fs.ReadStream 已结束/关闭，再次 cancel/error 会抛
 * `TypeError: Invalid state: ReadableStream is already closed`（ERR_INVALID_STATE），
 * 成为 uncaughtException 导致进程告警甚至崩溃。
 *
 * 本包装：
 * 1. 用 Web ReadableStream 标准生命周期接管 pull/cancel
 * 2. cancel() 主动 destroy 底层 fs.ReadStream，吞掉后续 'error' 事件
 * 3. 底层 'error' 先于 'end' 触发时，通过 controller.error() 优雅传递给下游
 */
function wrapFileStream(nodeStream: fs.ReadStream): ReadableStream<Uint8Array> {
  // pull 模式实现真背压：消费者（响应流）就绪才触发 pull 从底层流 read，
  // 队列积压时 pull 不被调用、底层流保持 paused，内存占用受 ReadableStream
  // 高水位约束（原实现的 pause()+nextTick(resume) 等于从不暂停，慢客户端
  // 拉大文件时整个文件会堆进内存）
  let ended = false
  let streamError: Error | undefined
  let wakeup: (() => void) | undefined

  const onReadable = () => wakeup?.()
  const onEnd = () => {
    ended = true
    wakeup?.()
  }
  const onError = (err: Error) => {
    streamError = err
    ended = true
    wakeup?.()
  }
  nodeStream.on('readable', onReadable)
  nodeStream.on('end', onEnd)
  nodeStream.on('error', onError)

  return new ReadableStream<Uint8Array>({
    pull(controller) {
      return new Promise<void>((resolve, reject) => {
        const attempt = () => {
          if (streamError) {
            reject(streamError)
            return
          }
          const chunk = nodeStream.read()
          // fs.ReadStream 的 chunk 是 Buffer（Uint8Array 子类），直接 enqueue
          if (chunk !== null) {
            controller.enqueue(chunk as Uint8Array)
            resolve()
            return
          }
          if (ended) {
            controller.close()
            resolve()
            return
          }
          // 数据未就绪：挂起等 readable/end/error 任一事件再续读
          wakeup = () => {
            wakeup = undefined
            attempt()
          }
        }
        attempt()
      })
    },
    cancel() {
      // 客户端断连：解绑事件并销毁底层流
      nodeStream.off('readable', onReadable)
      nodeStream.off('end', onEnd)
      nodeStream.off('error', onError)
      nodeStream.destroy()
    },
  })
}

export function buildPartialResponse(
  filePath: string,
  size: number,
  contentType: string,
  range: RangeSpec,
  isHead: boolean,
  /** 文件指纹（见 fileEtag）；给了就带 ETag，客户端续传才有东西可校验 */
  etag?: string | null
): Response {
  const contentLength = range.end - range.start + 1
  const headers: Record<string, string> = {
    'Content-Type': contentType,
    'Content-Length': String(contentLength),
    'Content-Range': `bytes ${range.start}-${range.end}/${size}`,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'public, max-age=3600',
  }
  if (etag) headers['ETag'] = etag
  if (isHead) return new Response(null, { status: 206, headers })
  const stream = fs.createReadStream(filePath, { start: range.start, end: range.end })
  return new Response(wrapFileStream(stream), { status: 206, headers })
}

/** 跟随流：轮询后台写入进度的间隔 */
const FOLLOW_POLL_INTERVAL_MS = 100

/** 跟随流：单次读取块大小 */
const FOLLOW_CHUNK_SIZE = 256 * 1024

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/** 关掉一条已打开但不再使用的上游流 */
function discardOpenedUpstream(opened: OpenedUpstream): void {
  clearTimeout(opened.stallTimer)
  opened.reader?.cancel().catch(() => {})
}

/**
 * Range 是否是「非零起点」的续传请求。
 *
 * 客户端带着 `bytes=N-`（N > 0）来，说明它手里已经有这份文件的前 0..N-1 字节，
 * 服务端必须交付同一份文件的后缀；If-Range 校验不过时服务端会忽略 Range 整段重发，
 * 那种情况不算续传。
 */
function isNonZeroRangeStart(rangeHeader: string | null, ifRangeHeader: string | null): boolean {
  if (!rangeHeader || !ifRangeAllowsPartial(ifRangeHeader, null)) return false
  if (!rangeHeader.startsWith('bytes=')) return false
  const spec = rangeHeader.slice(6).trim()
  const m = spec.match(/^(\d+)-(\d*)$/)
  if (!m) return false
  const start = parseInt(m[1], 10)
  return Number.isFinite(start) && start > 0
}

/**
 * 构造「透传上游」响应（defer=1 且缓存 miss 时使用）。
 *
 * 把 openUpstream() 已读出的首块 + 上游 reader 直接写给客户端：
 * - 不写磁盘、不写 AudioCache 表、不触发入库；
 * - 支持 Range（按需跳过前置字节、只发区间，206 + Content-Range）；
 * - 客户端断开（cancel）即取消上游 reader，避免继续占上游连接与带宽；
 * - 每读一块续期 stallTimer（与下载路径同一套 stall 超时语义）；
 * - 上游中途掉线时用 `reopen`（同一份文件的上游）原地续流：已发字节不重发，
 *   客户端看到的还是一条完整响应，不会触发播放器的断流重试/换源拼接。
 */
function buildPassthroughResponse(
  opened: OpenedUpstream,
  rangeHeader: string | null,
  ifRangeHeader: string | null,
  isHead: boolean,
  reopen?: () => Promise<OpenedUpstream | null>
): Response {
  const size = opened.size
  const contentType = opened.contentType ?? 'audio/mpeg'
  const effectiveRangeHeader = ifRangeAllowsPartial(ifRangeHeader, null) ? rangeHeader : null
  const range = parseRange(effectiveRangeHeader, size)
  if (range === 'unsatisfiable') {
    discardOpenedUpstream(opened)
    return buildUnsatisfiable(size)
  }
  const serveRange = range === null ? { start: 0, end: size - 1 } : range
  const contentLength = serveRange.end - serveRange.start + 1
  const status = range === null ? 200 : 206
  const headers: Record<string, string> = {
    'Content-Type': contentType,
    'Content-Length': String(contentLength),
    'Accept-Ranges': 'bytes',
    // 透传响应不进客户端/中间层 HTTP 缓存：它不是落盘文件，没有稳定 ETag
    'Cache-Control': 'no-store',
  }
  if (range !== null) {
    headers['Content-Range'] = `bytes ${serveRange.start}-${serveRange.end}/${size}`
  }
  if (isHead) {
    discardOpenedUpstream(opened)
    return new Response(null, { status, headers })
  }

  let reader = opened.reader
  let stallTimer: NodeJS.Timeout | null = opened.stallTimer
  let pendingChunks = opened.preReadChunks
  let pendingIdx = 0
  /** 当前上游流里下一字节在整文件中的绝对偏移（续流重开后从 0 重算） */
  let upstreamPos = 0
  let curChunk: Uint8Array | null = null
  /** curChunk[0] 在整文件中的绝对偏移 */
  let curChunkStart = 0
  let curOff = 0
  /** 已发给客户端的字节数（相对 serveRange.start） */
  let sent = 0
  let closed = false
  let resumeCount = 0

  const cleanup = () => {
    if (closed) return
    closed = true
    if (stallTimer) {
      clearTimeout(stallTimer)
      stallTimer = null
    }
    const r = reader
    reader = null
    r?.cancel().catch(() => {})
  }

  const nextChunk = async (): Promise<{ chunk: Uint8Array; start: number } | null> => {
    for (;;) {
      while (pendingIdx < pendingChunks.length) {
        const c = pendingChunks[pendingIdx++]
        if (c.length > 0) {
          const start = upstreamPos
          upstreamPos += c.length
          return { chunk: c, start }
        }
      }
      if (!reader) return null
      const activeReader = reader
      let r: ReadableStreamReadResult<Uint8Array>
      try {
        r = await activeReader.read()
      } catch (e) {
        // 上游中途断流/被 stall 超时 abort：同源重开，从已交付位置接着流。
        // 重开的是同一份文件（size + 前 32KiB 指纹一致），跳过已交付的前缀即可无缝衔接。
        if (closed) throw e
        if (!reopen || resumeCount >= PASSTHROUGH_MAX_RESUME) throw e
        resumeCount++
        reader = null
        if (stallTimer) {
          clearTimeout(stallTimer)
          stallTimer = null
        }
        activeReader.cancel().catch(() => {})
        let next: OpenedUpstream | null = null
        try {
          next = await reopen()
        } catch {
          next = null
        }
        if (!next) throw e
        if (closed) {
          discardOpenedUpstream(next)
          throw e
        }
        reader = next.reader
        stallTimer = next.stallTimer
        pendingChunks = next.preReadChunks
        pendingIdx = 0
        upstreamPos = 0
        continue
      }
      if (r.done) return null
      if (r.value && r.value.length > 0) {
        stallTimer?.refresh()
        const start = upstreamPos
        upstreamPos += r.value.length
        return { chunk: r.value, start }
      }
    }
  }

  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        if (sent >= contentLength) {
          cleanup()
          controller.close()
          return
        }
        for (;;) {
          if (!curChunk || curOff >= curChunk.length) {
            const next = await nextChunk()
            if (!next) {
              cleanup()
              throw new Error(`上游流提前结束：已发 ${sent}/${contentLength}`)
            }
            curChunk = next.chunk
            curChunkStart = next.start
            curOff = 0
          }
          const wantStart = serveRange.start + sent
          const chunkEnd = curChunkStart + curChunk.length
          if (chunkEnd <= wantStart) {
            // 整块都在需要的起点之前（Range 前缀，或续流重开后的已交付前缀）→ 丢弃
            curOff = curChunk.length
            continue
          }
          if (curChunkStart + curOff > serveRange.end) {
            cleanup()
            controller.close()
            return
          }
          const takeStart = Math.max(wantStart, curChunkStart + curOff)
          const takeEnd = Math.min(serveRange.end + 1, chunkEnd)
          const startOff = takeStart - curChunkStart
          const out = curChunk.subarray(startOff, takeEnd - curChunkStart)
          curOff = takeEnd - curChunkStart
          sent += out.length
          controller.enqueue(out)
          return // 交还控制权，形成背压
        }
      } catch (e) {
        cleanup()
        try {
          controller.error(e)
        } catch {
          // 流已被客户端取消
        }
      }
    },
    cancel() {
      cleanup()
    },
  })

  return new Response(stream, { status, headers })
}

/**
 * 构造「跟随后台下载进度」的响应（serve() 缓存 miss 时使用）。
 *
 * 交付请求区间 [serveRange.start, serveRange.end] 的全部字节：
 * - 无 Range（isRangeRequest=false）→ 200 + Content-Length=完整大小
 * - 有 Range → 206 + Content-Range（完整区间，不截断）
 *
 * body 从磁盘增量读取，跟随 entry.downloadedBytes 推进：后台成功时读完区间
 * 并 close；失败时 error（客户端可感知失败并重试，而非保存残缺文件）。
 *
 * 并发要点：
 * - 每个响应持有独立 FileHandle 与各自 offset，多客户端读同一文件互不干扰；
 *   客户端断开（cancel）只关自己的句柄，不影响后台写入与缓存落盘
 * - downloadedBytes 仅在 writeStream.write 回调成功后递增（见 runDownload），
 *   读到的必是已落盘字节，无脏读
 * - 用轮询读 entry 属性而非 emitter 事件等待：runDownload 结束时会
 *   removeAllListeners()，事件监听被清掉会让跟随流永久悬挂
 */
function buildFollowResponse(
  filePath: string,
  entry: InflightEntry,
  size: number,
  contentType: string,
  serveRange: RangeSpec,
  isRangeRequest: boolean,
  isHead: boolean
): Response {
  const contentLength = serveRange.end - serveRange.start + 1
  const status = isRangeRequest ? 206 : 200
  const headers: Record<string, string> = {
    'Content-Type': contentType,
    'Content-Length': String(contentLength),
    'Accept-Ranges': 'bytes',
    // 进行中的交付**不能进客户端 HTTP 缓存**：这条响应可能被中途掐断/换文件，
    // 缓存下来的旧前缀会在下次续传时被拼到别的文件上（2026-12-13 事故）。
    // 落盘完成后的磁盘命中路径自带 ETag + max-age，续传/拖动体验不受影响。
    'Cache-Control': 'no-store',
  }
  if (isRangeRequest) {
    headers['Content-Range'] = `bytes ${serveRange.start}-${serveRange.end}/${size}`
  }
  if (isHead) return new Response(null, { status, headers })

  // 已发送字节数（相对 serveRange.start）
  let sentBytes = 0
  // 惰性打开：无消费者时（HEAD / 响应被直接丢弃）不占文件句柄
  let openPromise: Promise<fsp.FileHandle> | null = null
  let handleClosed = false
  const getHandle = (): Promise<fsp.FileHandle> => {
    if (!openPromise) openPromise = fsp.open(filePath, 'r')
    return openPromise
  }
  const closeHandle = (): void => {
    handleClosed = true
    openPromise
      ?.then(fh => fh.close())
      .catch(() => {})
  }

  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      let fh: fsp.FileHandle
      try {
        fh = await getHandle()
        for (;;) {
          const available = Math.min(entry.downloadedBytes, serveRange.end + 1)
          const readStart = serveRange.start + sentBytes
          if (readStart < available) {
            const len = Math.min(FOLLOW_CHUNK_SIZE, available - readStart)
            const buf = Buffer.alloc(len)
            const { bytesRead } = await fh.read(buf, 0, len, readStart)
            if (bytesRead > 0) {
              controller.enqueue(buf.subarray(0, bytesRead))
              sentBytes += bytesRead
              return // 交还控制权，由流策略形成背压
            }
            // available 声称有数据但 read 返回 0（极端竞态）→ 落到下面轮询
          }
          if (sentBytes >= contentLength) {
            closeHandle()
            controller.close()
            return
          }
          if (entry.done) {
            closeHandle()
            // done 且无 error 时 downloadedBytes 必等于 size（runDownload 已校验），
            // 走到这里说明未收满，防御性按失败处理
            const reason =
              entry.error ?? new Error(`缓存数据不完整: ${entry.downloadedBytes}/${size}`)
            throw reason
          }
          if (handleClosed) return // 客户端已取消
          await sleep(FOLLOW_POLL_INTERVAL_MS)
        }
      } catch (e) {
        closeHandle()
        try {
          controller.error(e)
        } catch {
          // 流已被客户端取消（enqueue/close 抛 Invalid state）→ 静默退出
        }
      }
    },
    cancel() {
      closeHandle()
    },
  })

  return new Response(stream, { status, headers })
}

export function buildFullResponse(
  filePath: string,
  size: number,
  contentType: string,
  isHead: boolean,
  /** 从文件的第几个字节开始发（音箱 seek 用：那条流本身就是"从中间开始的一首歌"，不是原文件的区间） */
  start = 0,
  /** 文件指纹（见 fileEtag）；给了就带 ETag */
  etag?: string | null
): Response {
  const headers: Record<string, string> = {
    'Content-Type': contentType,
    'Content-Length': String(size),
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'public, max-age=3600',
  }
  if (etag) headers['ETag'] = etag
  if (isHead) return new Response(null, { status: 200, headers })
  const stream = start > 0 ? fs.createReadStream(filePath, { start }) : fs.createReadStream(filePath)
  return new Response(wrapFileStream(stream), { status: 200, headers })
}

export function buildUnsatisfiable(size: number): Response {
  return new Response(null, {
    status: 416,
    headers: { 'Content-Range': `bytes */${size}` },
  })
}

async function fileExists(p: string): Promise<boolean> {
  try {
    await fsp.access(p)
    return true
  } catch {
    return false
  }
}

/** 删除音频缓存及其同目录的歌词边车文件。 */
export async function removeAudioCacheFiles(audioFilePath: string): Promise<void> {
  await Promise.all([
    fsp.unlink(audioFilePath).catch(() => {}),
    fsp.unlink(getLyricSidecarPath(audioFilePath)).catch(() => {}),
    fsp.unlink(getTranslationLyricSidecarPath(audioFilePath)).catch(() => {}),
  ])
}

// ============================================================================
// 全局单例
// ============================================================================

export const audioServe = new AudioServe()

// ============================================================================
// 上层接口（供 admin/cache 路由与 clear 路由调用）
// ============================================================================

/** 统计：磁盘缓存总数与字节 */
export async function getStats(): Promise<{
  total: number
  totalBytes: number
}> {
  try {
    const [total, agg] = await Promise.all([
      prisma.audioCache.count(),
      prisma.audioCache.aggregate({ _sum: { size: true } }),
    ])
    return {
      total,
      totalBytes: agg._sum.size ?? 0,
    }
  } catch (e) {
    logger.error('[AudioServe] getStats 失败:', e)
    return { total: 0, totalBytes: 0 }
  }
}

/** 清空所有音频缓存（DB + 文件） */
export async function clearAllAudioCache(): Promise<{ count: number; bytes: number } | null> {
  try {
    const cfg = getAudioServeConfig()
    const all = await prisma.audioCache.findMany({ select: { filePath: true, size: true } })
    let bytes = 0
    for (const row of all) {
      const fp = path.join(cfg.cacheDir, row.filePath)
      await removeAudioCacheFiles(fp)
      bytes += row.size ?? 0
    }
    const result = await prisma.audioCache.deleteMany({})
    return { count: result.count, bytes }
  } catch (e) {
    logger.error('[AudioServe] clearAllAudioCache 失败:', e)
    return null
  }
}

export interface OrphanFile {
  absolutePath: string
  relativePath: string
  size: number
}

/**
 * 扫描孤儿文件：磁盘上存在但 DB 无记录的文件。
 * 新设计里 DB 即事实来源，孤儿即"DB 已删但文件还在"的残留。
 */
export async function scanOrphanFiles(): Promise<{ count: number; bytes: number; orphans: OrphanFile[] }> {
  const cfg = getAudioServeConfig()
  const orphans: OrphanFile[] = []

  if (!(await fileExists(cfg.cacheDir))) {
    return { count: 0, bytes: 0, orphans: [] }
  }

  // DB 中所有 relativePath
  const records = await prisma.audioCache.findMany({ select: { filePath: true } })
  const known = new Set(records.map(r => r.filePath))

  // 遍历磁盘
  async function walk(dir: string) {
    const entries = await fsp.readdir(dir, { withFileTypes: true })
    for (const e of entries) {
      const full = path.join(dir, e.name)
      if (e.isDirectory()) {
        await walk(full)
      } else if (e.isFile()) {
        const rel = path.relative(cfg.cacheDir, full).split(path.sep).join('/')
        if (isLyricSidecarPath(rel)) continue
        if (!known.has(rel)) {
          try {
            const stat = await fsp.stat(full)
            orphans.push({ absolutePath: full, relativePath: rel, size: stat.size })
          } catch {
            // 文件可能被并发删
          }
        }
      }
    }
  }

  await walk(cfg.cacheDir).catch(() => {})

  const bytes = orphans.reduce((s, o) => s + o.size, 0)
  return { count: orphans.length, bytes, orphans }
}

/** 删除指定的孤儿文件（来自 scanOrphanFiles 结果） */
export async function deleteOrphanFiles(
  orphans: OrphanFile[]
): Promise<{ deleted: number; bytes: number }> {
  let deleted = 0
  let bytes = 0
  for (const o of orphans) {
    await fsp.unlink(o.absolutePath).catch(() => {})
    deleted++
    bytes += o.size
  }
  return { deleted, bytes }
}

// ============================================================================
// 惰性初始化触发（首次 import 时排队，route 调用 ensureInitialized 再等待）
// ============================================================================

// 惰性初始化：此处的 void 是不等它完成（route 会 await ensureInitialized），
// 但必须挂 catch —— 磁盘配额统计/缓存清理失败若抛成未处理拒绝，Node 会直接终止进程
void audioServe.ensureInitialized().catch((err) => {
  logger.error('[audio-serve] 初始化失败（route 首次调用会重试）:', err)
})
