/**
 * 音源周测（3c 的先验来源）。
 *
 * 要解决的问题：健康账本是纯内存的，重启即清零，于是 3c 每次冷启动都全盲——实测面板上
 * 只有 1/31 格有数据，因为瀑布止于首个出货的源，排在后面的源天然没有样本。周测主动把
 * 「启用源 × 平台」全矩阵跑一遍并落库，启动时再把判坏的格子作为先验注回账本。
 *
 * 三条设计约束：
 * 1. **不写实时账本**（取址走 manager.probeSourceUrl，字节段在这里自己判）。探测证据与
 *    真实用户证据必须分开，否则探测自身的抖动会被 3c 当成"用户遇到的坏"去熔断。
 * 2. **只取址不够**。摸底实测过：地址给了、Content-Type 谎称 audio/mpeg、真取是 404 + 64
 *    字节文本。所以每格都要拉一次首块，判据复用生产的 judgeUpstreamPayload。
 * 3. **先验只设冷却，不塞假样本**。冷却到期照常半开，一次真实成功即彻底恢复——先验错了
 *    最多浪费一首歌，不会把一个源永久锁死。
 */

import { logger } from '@/lib/logger'
import { prisma } from '@/lib/db'
import { musicSourceManager, readUrlBudgets } from '@/lib/music-source-manager'
import { sourceHealth } from '@/lib/server/source-health'
import { judgeUpstreamPayload, SNIFF_HEAD_BYTES } from '@/lib/server/audio-sniff'
import { judgePayloadLength, minDeclaredBytes as computeMinDeclaredBytes } from '@/lib/server/audio-integrity'
import { parseIntervalToSeconds } from '@/lib/types/player'
import { safePublicFetch } from '@/lib/server/url-guard'
import { listSourcesWithStatus } from '@/lib/services/source-manager-service'
import type { SourceProbeVerdict, SourceWithStatus } from '@/lib/services/source-manager-service'
import type { MusicInfo, QualityType } from '@/lib/types/music'

/** 全平台清单（与音源脚本声明的平台口径一致） */
export const PLATFORMS = ['kw', 'tx', 'wy', 'kg', 'mg'] as const
/** 每平台几首基准曲。2 首是摸底用的量：单首会把"源里没这首歌"当成坏 */
const SAMPLES_PER_PLATFORM = 2
/** 固定探测音质。摸底结论：坏的主流形态与音质档无关，多档只会成倍放大成本 */
const PROBE_QUALITY: QualityType = '320k'
/** 首块预算与字节数 */
const HEAD_TIMEOUT_MS = 8_000
const HEAD_BYTES = 64 * 1024
/** 格与格之间的喘息：NAS 是低配常驻进程，探测不该排到用户请求前面 */
const GAP_BETWEEN_CELLS_MS = 150
/** 先验有效期：跨过一个完整周期仍算数，再老就不认（音源更新后随时可能恢复） */
const PRIOR_TTL_MS = 9 * 24 * 60 * 60 * 1000
const DEFAULT_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000

/** 计坏的结局（与账本的 RESOLVE_BAD ∪ BYTE_BAD 同口径；no-address 与 unverified 不算坏） */
const BAD_OUTCOMES: ReadonlySet<string> = new Set(['timeout', 'error', 'ssrf', 'fake', 'http-error', 'head-error'])
/** 挂起类：先验冷却按长档注入（与账本内部分档一致） */
const HANG_OUTCOMES: ReadonlySet<string> = new Set(['timeout', 'head-error'])

export type ProbeCellOutcome =
  | 'ok' | 'no-address' | 'timeout' | 'error' | 'ssrf' | 'fake'
  | 'http-error' | 'head-error' | 'unverified' | 'unsupported'

export interface ProbeCellResult {
  source: string
  platform: string
  songmid: string
  outcome: ProbeCellOutcome
  latencyMs: number | null
  reason: string | null
  container: string | null
}

export interface ProbeSummary {
  runId: number
  total: number
  /** 真打了上游的格数。`unsupported`（脚本没这平台 / 被 pt 摘掉）不计入：它 0ms、没出网 */
  probed: number
  /** 不适用（压根没测的格）：与 probed 一起凑成 total */
  skipped: number
  okCount: number
  badCount: number
  startedAt: Date
}

/** 每个 `源×平台` 最近一次周测的结论 */
export interface ProbeCellVerdict {
  outcome: string
  reason: string | null
  runAt: Date
  latencyMs: number | null
}

/** 单飞：同一进程内绝不并跑两批（一起打会把第三方接口惹毛，结果也互相干扰） */
let running: Promise<ProbeSummary> | null = null

function envInt(name: string, fallback: number): number {
  const raw = process.env[name]
  if (raw === undefined || raw === '') return fallback
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? n : fallback
}

export function probeIntervalMs(): number {
  return envInt('SOURCE_PROBE_INTERVAL_HOURS', DEFAULT_INTERVAL_MS / 3600_000) * 3600_000
}

export function probeEnabled(): boolean {
  return process.env.SOURCE_PROBE_ENABLED !== '0'
}

/** 上一批里"至少有一个源真出过货"的歌——用来给基准曲排序，见 pickProbeSamples */
async function provenSongmids(): Promise<Set<string>> {
  const last = await prisma.sourceProbeRun.findFirst({
    where: { status: 'done' }, orderBy: { startedAt: 'desc' }, select: { startedAt: true },
  })
  if (!last) return new Set()
  const rows = await prisma.sourceProbeResult.findMany({
    where: { runAt: last.startedAt, outcome: 'ok' }, select: { songmid: true }, distinct: ['songmid'],
  })
  return new Set(rows.map(r => r.songmid))
}

/**
 * 除 songmid 外还需额外键才能取址的平台。缺这些键的行不是坏数据，但会让所有源退化成
 * "按歌名+歌手再搜一遍"，冷门歌就全体解不出 —— 一格好源都被记成坏源（NAS 实测：全库 kg
 * 只有 6 行缺 hash，而这 6 行恰好都是被真人播过的，于是全被"优先播过的"规则选成基准曲）。
 * wy/mg 用 songmid 本身即可取址，不设额外要求。
 */
const EXTRA_RESOLVE_KEYS: Record<string, (d: Record<string, unknown>) => boolean> = {
  kg: d => !!d.hash,
  tx: d => !!(d.mid || d.strMediaMid),
  kw: d => !!d.songmid && !!d.albumId,
}

function hasResolveKeys(platform: string, dataJson: string | null): boolean {
  const check = EXTRA_RESOLVE_KEYS[platform]
  if (!check) return true
  let parsed: Record<string, unknown>
  try {
    parsed = JSON.parse(dataJson || '') as Record<string, unknown>
  } catch {
    return false
  }
  return check(parsed)
}

/**
 * 基准样本。四条规则都是被实测逼出来的：
 * 1. 优先"真被播过"的歌（被播过即说明有源解得动），不足再退推荐白名单、退不限时长
 *    ——NAS 首批 mg 一首都没选上（那几行 MusicInfo 时长为空），而家人正好在连听 mg；
 * 2. **先滤掉取址键不全的行**（见 hasResolveKeys）：这类行会让整列好源被误判为坏；
 * 3. **上一批有源出货过的歌优先**：避免一次选样把整列带偏（NAS 上两首 kg 冷门歌让 7 个源
 *    里 6 个被判"全格皆坏"，实际是这些源没这首歌的版权）；
 * 4. 排序带 id 兜底，同一份库每次选出的是同一批样本，跨批次才可比。
 */
export async function pickProbeSamples(perPlatform = SAMPLES_PER_PLATFORM): Promise<Record<string, MusicInfo[]>> {
  const out: Record<string, MusicInfo[]> = {}
  const proven = await provenSongmids()
  // 候选窗口要明显宽于 perPlatform：NAS 实测 kg 播过的只有 13 首，且前 6 首全是缺 hash 的
  // 稀疏行（弱源入库），窗口开 6 时过滤后凑不满 2 首 → 直接退回，等于没过滤。
  const pool = Math.max(perPlatform * 20, 40)
  for (const platform of PLATFORMS) {
    const played = await prisma.$queryRaw<{ id: number }[]>`
      SELECT m.id AS id
      FROM MusicInfo m JOIN PlayHistory p ON p.musicInfoId = m.id
      WHERE m.source = ${platform} AND m.durationSeconds > 0
      GROUP BY m.id
      ORDER BY SUM(p.playCount) DESC, MAX(p.playedAt) DESC, m.id ASC
      LIMIT ${pool}
    `
    let ids = played.map(r => Number(r.id))
    if (ids.length < pool) {
      const recommended = await prisma.musicInfo.findMany({
        where: { source: platform, durationSeconds: { gt: 0 }, isRecommended: true, id: { notIn: ids } },
        orderBy: { updatedAt: 'desc' }, take: pool - ids.length, select: { id: true },
      })
      ids = ids.concat(recommended.map(r => r.id))
    }
    if (ids.length < perPlatform) {
      // 最后一级不限时长：宁可测一首时长未知的歌，也不能让整个平台没样本
      const any = await prisma.musicInfo.findMany({
        where: { source: platform, id: { notIn: ids } },
        orderBy: { updatedAt: 'desc' }, take: pool - ids.length, select: { id: true },
      })
      ids = ids.concat(any.map(r => r.id))
    }
    const rows = await prisma.musicInfo.findMany({ where: { id: { in: ids } } })
    const picked = ids
      .map(id => rows.find(r => r.id === id))
      .filter((r): r is NonNullable<typeof r> => r !== undefined)
    // 合格样本够用才过滤；一个平台一首都不合格时退回全部候选，不能让整平台没样本
    const qualified = picked.filter(r => hasResolveKeys(platform, r.data))
    const usable = qualified.length >= perPlatform ? qualified : picked
    const rank = (row: { songmid: string }) => (proven.has(row.songmid) ? 0 : 1)
    const ranked = [...usable].sort((a, b) => rank(a) - rank(b) || a.id - b.id)
    out[platform] = ranked.slice(0, perPlatform).map(toProbeMusicInfo)
  }
  return out
}

type MusicInfoRow = {
  source: string; songmid: string; data: string; name: string | null; singer: string | null
  durationSeconds: number | null; hash: string | null; copyrightId: string | null
  songId: string | null; albumId: string | null; albumMid: string | null; strMediaMid: string | null
}

/** 搜索结果原样（data 列）就是脚本在生产里拿到的对象；缺 types 时补空数组，与读库边界同口径 */
function toProbeMusicInfo(row: MusicInfoRow): MusicInfo {
  let parsed: Record<string, unknown> = {}
  try {
    parsed = JSON.parse(row.data) as Record<string, unknown>
  } catch {
    parsed = {}
  }
  const base = parsed as Partial<MusicInfo>
  return {
    ...base,
    source: row.source,
    // 必须收成字符串：库里 kg 的 `data.songmid` 有的是**数字**（`327803`），而它下面要写进
    // `SourceProbeResult.songmid`（String 列）—— 生产实测过一次整批 88 格在 Prisma 校验上炸掉。
    // 传进脚本的对象形状本身不受影响（脚本自己拿到的 kg songmid 也是数字）。
    songmid: base.songmid !== undefined ? String(base.songmid) : row.songmid,
    name: base.name ?? row.name ?? '',
    singer: base.singer ?? row.singer ?? '',
    types: Array.isArray(base.types) ? base.types : [],
  } as unknown as MusicInfo
}

/**
 * 首块验证：把"拿到了地址"与"地址真能给音频字节"分开计。
 * 走 safePublicFetch（逐跳 SSRF 校验），只读头部，不落磁盘缓存也不进音乐库。
 *
 * 除了容器嗅探，这里还要做**试听片段早判**（与播放路径 audio-serve 同一个
 * `judgePayloadLength`）：只查魔数的话，12.5 秒的 ADTS 试听片段是合法容器，
 * 周测会判 ok，建议层就会一直把这种源×平台当成好成员加进聚合（2026-12-25 实测：
 * 念心 kw / stellarwave kw 两格就是这么"复活"的）。时长判据需要整曲总长度
 * （Range 响应的 Content-Range / 200 的 Content-Length）、样本曲期望时长与
 * 各档最小声明字节数；拿不到就不判（宁放过不误杀，与播放路径同口径）。
 */
export async function verifyHead(
  url: string,
  opts: { intervalSec?: number; minDeclaredBytes?: number | null } = {}
): Promise<{ outcome: ProbeCellOutcome; reason: string | null; container: string | null }> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), HEAD_TIMEOUT_MS)
  timer.unref?.()
  try {
    const resp = await safePublicFetch(url, {
      signal: controller.signal,
      headers: {
        Range: `bytes=0-${HEAD_BYTES - 1}`,
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
      },
    })
    const body = new Uint8Array(await resp.arrayBuffer())
    await resp.body?.cancel().catch(() => {})
    const judgment = judgeUpstreamPayload({
      contentType: resp.headers.get('content-type'),
      head: body.subarray(0, SNIFF_HEAD_BYTES),
    })
    if (judgment.verdict === 'audio') {
      const totalBytes = declaredTotalBytes(resp.headers, resp.status)
      if (totalBytes !== null) {
        const lenCheck = judgePayloadLength({
          head: body,
          sizeBytes: totalBytes,
          minDeclaredBytes: opts.minDeclaredBytes ?? null,
          intervalSec: opts.intervalSec ?? 0,
          container: judgment.container,
        })
        if (lenCheck.reject) {
          return {
            outcome: 'fake',
            reason: `疑似试听片段（${lenCheck.basis}）：${lenCheck.detail}`,
            container: judgment.container,
          }
        }
      }
      return { outcome: 'ok', reason: null, container: judgment.container }
    }
    if (!resp.ok) return { outcome: 'http-error', reason: `HTTP ${resp.status}｜${judgment.reason}`, container: null }
    if (judgment.verdict === 'reject') return { outcome: 'fake', reason: judgment.reason, container: null }
    return { outcome: 'unverified', reason: judgment.reason, container: null }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return { outcome: 'head-error', reason: message.slice(0, 120), container: null }
  } finally {
    clearTimeout(timer)
  }
}

/** 整曲总字节数：206 的 Content-Range（bytes 0-65535/总长）优先，200 才信 Content-Length */
function declaredTotalBytes(
  headers: { get(name: string): string | null },
  status: number
): number | null {
  const range = headers.get('content-range')
  if (range) {
    const m = /\/\s*(\d+)\s*$/.exec(range)
    if (m) {
      const total = Number(m[1])
      if (Number.isFinite(total) && total > 0) return total
    }
  }
  if (status === 200) {
    const cl = headers.get('content-length')
    if (cl) {
      const total = Number(cl)
      if (Number.isFinite(total) && total > 0) return total
    }
  }
  return null
}

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms))

/**
 * 一档源实际要探哪些平台 —— **以脚本自报的范围为准**。
 *
 * 原来这里读的是 `pt`（面板「编辑源」里勾的支持平台），没勾就铺满全平台。两个毛病：
 * 勾少了 → 脚本其实有的平台每周都不测，管理员永远看不到"它后来修好了"；勾着但脚本压根
 * 没这个平台 → 那格测出来的 `error` 说的不是"这源不行"，只是"我们测了一件不存在的事"。
 *
 * 所以口径改成：脚本声明了哪些平台（且有 `musicUrl` 操作）就测哪些 —— 这才是"这源现在
 * 到底能不能用"的事实。`pt` 不裁这一刀：它是**取址瀑布**的开关（把已知失效的平台手动
 * 摘掉），拿它当测量范围等于用结论去定义题目，那个平台一旦被勾掉就再没有翻身的数据。
 * 只有脚本没加载起来、声明拿不到时，才退回 `pt`，两者都空再退回全平台 —— 宁可测出 error，
 * 也不能让一档源从矩阵里静默消失。
 */
export function scopePlatformsForSource(s: {
  pt?: string[]
  supportedSources?: string[]
  supportedActions?: Record<string, string[]>
}): string[] {
  const declared = s.supportedSources ?? []
  if (declared.length) {
    const usable = PLATFORMS.filter(p => declared.includes(p) && (s.supportedActions?.[p] ?? []).includes('musicUrl'))
    // 声明了却一个都取不了址：按声明测（那本身就是"这源不行"的数据，不该静默）
    return usable.length ? usable : [...PLATFORMS.filter(p => declared.includes(p))]
  }
  const whitelist = s.pt?.length ? PLATFORMS.filter(p => s.pt!.includes(p)) : []
  return whitelist.length ? [...whitelist] : [...PLATFORMS]
}

/** 一批要探的格子：每档源的范围按 `scopePlatformsForSource` 定，每平台 × 每首基准曲各一格 */
export function planCells(
  sources: {
    name: string
    pt?: string[]
    supportedSources?: string[]
    supportedActions?: Record<string, string[]>
  }[],
  samples: Record<string, MusicInfo[]>
): { source: string; platform: string; musicInfo: MusicInfo }[] {
  const cells: { source: string; platform: string; musicInfo: MusicInfo }[] = []
  for (const s of sources) {
    for (const platform of scopePlatformsForSource(s)) {
      for (const musicInfo of samples[platform] || []) {
        cells.push({ source: s.name, platform, musicInfo })
      }
    }
  }
  return cells
}

async function probeOne(
  cell: { source: string; platform: string; musicInfo: MusicInfo },
  resolveTimeoutMs: number
): Promise<ProbeCellResult> {
  const resolved = await musicSourceManager.probeSourceUrl(cell.source, cell.musicInfo, PROBE_QUALITY, resolveTimeoutMs)
  const base = { source: cell.source, platform: cell.platform, songmid: cell.musicInfo.songmid }
  if (!resolved.ok) {
    return { ...base, outcome: resolved.outcome, latencyMs: resolved.latencyMs, reason: resolved.reason, container: null }
  }
  const head = await verifyHead(resolved.url, {
    intervalSec: parseIntervalToSeconds(cell.musicInfo.interval),
    minDeclaredBytes: computeMinDeclaredBytes(cell.musicInfo.types?.map(t => t.size)),
  })
  return { ...base, outcome: head.outcome, latencyMs: resolved.latencyMs, reason: head.reason, container: head.container }
}

/**
 * 跑一批周测。同一时刻进程内只会有一个在跑（重复调用复用同一个 promise）。
 */
export function runSourceProbe(trigger: 'manual' | 'schedule' = 'schedule'): Promise<ProbeSummary> {
  if (running) return running
  running = doRun(trigger).finally(() => { running = null })
  return running
}

export function isProbeRunning(): boolean {
  return running !== null
}

async function doRun(trigger: 'manual' | 'schedule'): Promise<ProbeSummary> {
  const startedAt = new Date()
  const run = await prisma.sourceProbeRun.create({ data: { startedAt, trigger, samples: '{}' } })
  const summary: ProbeSummary = { runId: run.id, total: 0, probed: 0, skipped: 0, okCount: 0, badCount: 0, startedAt }
  try {
    await musicSourceManager.ensureFresh()
    const [sources, samples] = await Promise.all([listSourcesWithStatus(), pickProbeSamples()])
    // 脚本自报的平台与每平台的操作来自已加载的实例（键 = config.name || path，与 probeSourceUrl 同一个）
    const statuses = new Map(musicSourceManager.getHealthStatus().map(s => [s.name, s]))
    const enabled = sources.filter(s => s.enabled).map(s => {
      const name = s.name || s.path
      const status = statuses.get(name)
      return {
        ...s, name,
        supportedSources: status?.supportedSources ?? [],
        supportedActions: status?.supportedActions ?? {},
      }
    })
    const cells = planCells(enabled, samples)
    summary.total = cells.length

    const snapshot: Record<string, { songmid: string; name: string; singer: string }[]> = {}
    for (const [platform, list] of Object.entries(samples)) {
      snapshot[platform] = list.map(m => ({ songmid: m.songmid, name: m.name, singer: m.singer }))
    }
    await prisma.sourceProbeRun.update({
      where: { id: run.id }, data: { samples: JSON.stringify(snapshot), total: cells.length },
    })

    // 取址预算沿用瀑布的单源档：探测看到的"慢"要和真实用户会等的时间同一把尺
    const perSourceBudget = readUrlBudgets().perSourceMs
    for (const cell of cells) {
      const result = await probeOne(cell, perSourceBudget)
      // 「不适用」那一格不进口径：它没出网、也没花时间。算进分母会让"出货 x/y"
      // 因为管理员摘了某平台而看着变差 —— 那是决定，不是坏消息
      if (result.outcome === 'unsupported') summary.skipped++
      else summary.probed++
      if (result.outcome === 'ok') summary.okCount++
      if (BAD_OUTCOMES.has(result.outcome)) summary.badCount++
      await prisma.sourceProbeResult.create({
        data: {
          runAt: startedAt, source: result.source, platform: result.platform, songmid: result.songmid,
          quality: PROBE_QUALITY, outcome: result.outcome, latencyMs: result.latencyMs,
          // 源脚本抛的错常整段带换行（墨澜把所有后端的失败原因拼在一起），不压平会把
          // 面板 title 与日志排版撑坏
          reason: result.reason ? result.reason.replace(/\s+/g, ' ').trim().slice(0, 160) : null,
          container: result.container,
        },
      })
      await sleep(GAP_BETWEEN_CELLS_MS)
    }

    await prisma.sourceProbeRun.update({
      where: { id: run.id },
      data: { finishedAt: new Date(), status: 'done', probed: summary.probed, okCount: summary.okCount, badCount: summary.badCount },
    })
    logger.info(`[source-probe] 周测完成（${trigger}）：出货 ${summary.okCount}/${summary.probed}，坏 ${summary.badCount}，不适用 ${summary.skipped}，计划 ${summary.total} 格`)
    return summary
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    await prisma.sourceProbeRun.update({
      where: { id: run.id },
      data: { finishedAt: new Date(), status: 'failed', detail: message.slice(0, 400) },
    }).catch(() => {})
    logger.warn('[source-probe] 周测失败:', err)
    throw new Error(`周测失败：${message}`)
  }
}

/** 一格在一批里的汇总：几首基准曲合成一格（有一首出货就算这格可用） */
export interface ProbeBatchCell {
  samples: number
  okCount: number
  /** 判坏的行数（超时/报错/假地址/HTTP 错）——与 no-address、unsupported 分得开 */
  badCount: number
  /** 出货那几行的取址耗时，给建议当依据用 */
  latencies: number[]
  /** 第一句坏因，面板直接展示（"为什么建议摘掉它"没有这句就说不清） */
  badReason: string | null
  /** 本格里 outcome=fake（假音频/试听片段）的行数：字节级确定性证据，建议层单次即摘 */
  fakeCount: number
}

/** 一批周测（一个 runAt 一批），按时间新→旧排 */
export interface ProbeBatch {
  runAt: Date
  cells: Map<string, ProbeBatchCell>
}

export const probeCellKey = (source: string, platform: string): string => `${source}\u0000${platform}`

/**
 * 最近几批周测，**按批分开**留着。
 *
 * 为什么不用下面的 `latestProbeCells()`：那个已经把历史压成"每格最新一次"，而建议要的是
 * "连续两批同向"——只看最新一批会因为一首冷门歌没版权、或某次网络抖动就误摘一个平台。
 */
export async function recentProbeBatches(limit = 4): Promise<ProbeBatch[]> {
  const runs = await prisma.sourceProbeRun.findMany({
    where: { status: 'done' }, orderBy: { startedAt: 'desc' }, take: limit, select: { startedAt: true },
  })
  if (!runs.length) return []
  const rows = await prisma.sourceProbeResult.findMany({
    where: { runAt: { in: runs.map(r => r.startedAt) } },
    select: { runAt: true, source: true, platform: true, outcome: true, latencyMs: true, reason: true },
  })
  const byRun = new Map<number, Map<string, ProbeBatchCell>>()
  for (const r of rows) {
    const at = r.runAt.getTime()
    const cells = byRun.get(at) ?? new Map<string, ProbeBatchCell>()
    byRun.set(at, cells)
    const key = probeCellKey(r.source, r.platform)
    const cell = cells.get(key) ?? { samples: 0, okCount: 0, badCount: 0, latencies: [], badReason: null, fakeCount: 0 }
    cell.samples++
    if (r.outcome === 'ok') {
      cell.okCount++
      if (typeof r.latencyMs === 'number') cell.latencies.push(r.latencyMs)
    } else if (BAD_OUTCOMES.has(r.outcome)) {
      cell.badCount++
      if (r.outcome === 'fake') cell.fakeCount++
      cell.badReason = cell.badReason ?? (r.reason ?? r.outcome)
    }
    cells.set(key, cell)
  }
  return runs.map(r => ({ runAt: r.startedAt, cells: byRun.get(r.startedAt.getTime()) ?? new Map<string, ProbeBatchCell>() }))
}

/**
 * 每个 `源×平台` 最近一次的结论。
 *
 * 一格里有多首基准曲，取值规则：有一首出货就算这格可用（个别歌缺版权不代表源坏了）；
 * 全不出货时取最恶劣的那个结局（坏 > 无地址 > 认不出），这才是要注入先验的东西。
 */
export async function latestProbeCells(): Promise<Map<string, ProbeCellVerdict>> {
  const since = new Date(Date.now() - PRIOR_TTL_MS)
  const rows = await prisma.sourceProbeResult.findMany({
    where: { runAt: { gte: since } },
    orderBy: { runAt: 'asc' },
    select: { runAt: true, source: true, platform: true, outcome: true, reason: true, latencyMs: true },
  })
  const grouped = new Map<string, { runAt: Date; rows: typeof rows }>()
  for (const r of rows) {
    const key = `${r.source}\u0000${r.platform}`
    const g = grouped.get(key)
    if (!g) grouped.set(key, { runAt: r.runAt, rows: [r] })
    // 行已按 runAt 升序：同一批累加，遇到更新的批次整组替换
    else if (r.runAt.getTime() > g.runAt.getTime()) { g.runAt = r.runAt; g.rows = [r] }
    else if (r.runAt.getTime() === g.runAt.getTime()) g.rows.push(r)
  }
  const cells = new Map<string, ProbeCellVerdict>()
  for (const [key, g] of grouped) {
    cells.set(key, pickVerdict(g.rows, g.runAt))
  }
  return cells
}

const OUTCOME_SEVERITY: ProbeCellOutcome[] = [
  'ok', 'no-address', 'unverified', 'unsupported', 'http-error', 'head-error', 'error', 'ssrf', 'fake', 'timeout',
]

function pickVerdict(rows: { outcome: string; reason: string | null; latencyMs: number | null }[], runAt: Date): ProbeCellVerdict {
  const ok = rows.find(r => r.outcome === 'ok')
  if (ok) return { outcome: 'ok', reason: ok.reason, runAt, latencyMs: ok.latencyMs }
  const worst = rows.reduce((acc, r) => (
    OUTCOME_SEVERITY.indexOf(r.outcome as ProbeCellOutcome) > OUTCOME_SEVERITY.indexOf(acc.outcome as ProbeCellOutcome) ? r : acc
  ), rows[0])
  return { outcome: worst.outcome, reason: worst.reason, runAt, latencyMs: worst.latencyMs }
}

/**
 * 用最近一次周测给空账本注入先验（启动时调用）。
 *
 * 只设冷却、不伪造样本窗：真实流量的证据必须是自己的。到期后照常放半开，一次成功就
 * 彻底恢复，所以先验判错最多让一首歌多等一轮。
 */
export async function seedHealthFromProbe(): Promise<number> {
  const cells = await latestProbeCells()
  let seeded = 0
  for (const [key, verdict] of cells) {
    if (!BAD_OUTCOMES.has(verdict.outcome)) continue
    const [source, platform] = key.split('\u0000')
    const ageMin = Math.max(1, Math.round((Date.now() - verdict.runAt.getTime()) / 60_000))
    sourceHealth.seedCooldown(source, platform, {
      hangLike: HANG_OUTCOMES.has(verdict.outcome),
      reason: `来自 ${ageMin} 分钟前的周测：${verdict.reason || verdict.outcome}`,
    })
    seeded++
  }
  if (seeded) logger.info(`[source-probe] 已按最近一次周测给 ${seeded} 个 源×平台 注入冷却先验`)
  return seeded
}

/** 面板/接口用：最近一批的元数据 + 是否在跑 */
export async function probeStatus() {
  const last = await prisma.sourceProbeRun.findFirst({ orderBy: { startedAt: 'desc' } })
  return {
    running: isProbeRunning(),
    last: last ? {
      id: last.id, startedAt: last.startedAt, finishedAt: last.finishedAt, trigger: last.trigger,
      status: last.status, total: last.total, probed: last.probed, okCount: last.okCount,
      badCount: last.badCount, detail: last.detail,
    } : null,
  }
}

/**
 * 给音源清单挂上最近一次周测结论（面板「周测」列）。
 * 键口径与账本一致：`config.name || path`，否则挂不上（3b-2 就踩过这个）。
 */
export async function attachProbeVerdicts(list: SourceWithStatus[]): Promise<void> {
  const cells = await latestProbeCells()
  if (cells.size === 0) return
  for (const s of list) {
    const name = s.name || s.path
    const verdicts: SourceProbeVerdict[] = []
    for (const platform of PLATFORMS) {
      const v = cells.get(`${name}\u0000${platform}`)
      if (v) verdicts.push({ platform, outcome: v.outcome, reason: v.reason, runAt: v.runAt.getTime(), latencyMs: v.latencyMs })
    }
    if (verdicts.length) s.probe = verdicts
  }
}

const SCHEDULER_GLOBAL_KEY = Symbol.for('holly.sourceProbeScheduler')

/**
 * 周测排期：启动后先补跑（距上次超过一个周期就跑），之后按周期轮。
 * 与 cover-backfill 同一套写法：globalThis 守卫（dev 热重载会重复注册），定时器 unref
 * 不让它拖住进程退出。SOURCE_PROBE_ENABLED=0 可整体关掉。
 */
export function startSourceProbeScheduler(opts: { firstDelayMs?: number } = {}): void {
  const holder = globalThis as Record<symbol, unknown>
  if (holder[SCHEDULER_GLOBAL_KEY]) return
  holder[SCHEDULER_GLOBAL_KEY] = true
  if (!probeEnabled()) {
    logger.info('[source-probe] SOURCE_PROBE_ENABLED=0，周测与先验注入均关闭')
    return
  }

  const intervalMs = probeIntervalMs()
  const runIfStale = async (why: string) => {
    try {
      const last = await prisma.sourceProbeRun.findFirst({
        where: { status: 'done' }, orderBy: { startedAt: 'desc' }, select: { startedAt: true },
      })
      if (last && Date.now() - last.startedAt.getTime() < intervalMs) {
        logger.info(`[source-probe] ${why}：距上次周测不足周期，跳过`)
        return
      }
      await runSourceProbe('schedule')
    } catch (err) {
      logger.warn(`[source-probe] ${why}失败:`, err)
    }
  }

  const first = setTimeout(() => {
    // 先注先验再考虑补跑：刚重启的进程要立刻知道"上次测出来谁坏"，这一步不该等几秒以上
    void seedHealthFromProbe().catch(err => logger.warn('[source-probe] 先验注入失败（不影响取址）:', err))
    void runIfStale('启动补跑判定')
    const timer = setInterval(() => void runIfStale('周期轮'), intervalMs)
    timer.unref?.()
  }, opts.firstDelayMs ?? 30_000)
  first.unref?.()
}
