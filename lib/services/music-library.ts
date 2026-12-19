/**
 * 音乐库服务：边听边下的持久化正本层。
 *
 * 架构（2026-09 设计，与用户讨论定案）：
 * - 单卷双目录：cache/（audio-serve 中转区）+ library/（正本，歌手/专辑两级目录）
 * - 下载完成 + 完整性校验通过 → ingestFromCache：去重检查（同录音更高音质已存在则放弃）
 *   → 配额检查（默认 20G，满则跳过并提示）→ rename 原子移入 library/ + 写登记表
 *   + 删除 cache 侧记录/文件（cache 只剩进行中的下载，配额失去意义故不再关心）
 * - 一首录音只留一份：dedupeKey（归一化歌名|主歌手）+ 时长容差 ±4s 判定同一录音；
 *   更高音质到达时替换低档文件；跨平台（wy/kg/tx…）同录音复用同一文件
 * - 播放本地优先：uid 精确命中 → dedupeKey+时长模糊命中（跨平台）→ 请求行时长不可信时
 *   按同曲跨平台共识背书库内正本 → cache/旧缓存 → 在线
 * - 多歌手：实体存主歌手目录，浏览页按完整 singer 串筛选（文件系统不做链接）
 *
 * 环境变量：
 * - AUDIO_LIBRARY_DIR       库根目录（默认 data/library）
 * - AUDIO_LIBRARY_QUOTA_GB  库配额 GB（默认 20，最小 1）
 */

import fs from 'fs'
import fsp from 'fs/promises'
import path from 'path'
import { prisma, getStorageSongmidForMusicInfo, backfillMeasuredDuration } from '@/lib/db'
import type { LibrarySong } from '@/lib/generated/prisma'
import { logger } from '@/lib/logger'
import { isIncompleteTrial, judgePayloadLength, minDeclaredBytes, parseDurationFromFile } from '@/lib/server/audio-integrity'
import { judgeUpstreamPayload, readHeadBytes, extFromContainer, mimeFromAudioExt } from '@/lib/server/audio-sniff'
import { getAudioServeConfig, buildFullResponse, buildPartialResponse, buildUnsatisfiable, parseRange, removeAudioCacheFiles, extFromContentType, fileEtag, ifRangeAllowsPartial } from '@/lib/audio-serve'
import { getLyricSidecarPath, getTranslationLyricSidecarPath } from '@/lib/server/lyric-cache'
import { sanitizeFilename, extForQuality } from '@/lib/server/download-utils'
import { QUALITY_ORDER, getAvailableQualities, qualityFromBytes } from '@/lib/quality-options'
import { songIdentity } from '@/lib/song-identity'
import type { QualityInfo } from '@/lib/types/music'
import type { MusicInfo, QualityType } from '@/lib/types/music'
import { parseIntervalToSeconds } from '@/lib/types/player'

// ============================================================================
// 配置
// ============================================================================

export interface MusicLibraryConfig {
  libraryDir: string
  quotaBytes: number
}

let cachedCfg: MusicLibraryConfig | null = null

export function getLibraryConfig(): MusicLibraryConfig {
  if (cachedCfg) return cachedCfg
  const quotaGbRaw = process.env.AUDIO_LIBRARY_QUOTA_GB
  let quotaGb = 20
  if (quotaGbRaw) {
    const n = Number(quotaGbRaw)
    if (Number.isFinite(n) && n >= 1) quotaGb = Math.floor(n)
  }
  cachedCfg = {
    libraryDir: process.env.AUDIO_LIBRARY_DIR?.trim() || path.resolve(process.cwd(), 'data/library'),
    quotaBytes: quotaGb * 1024 * 1024 * 1024,
  }
  return cachedCfg
}

/** 库满标志：ingest 失败时置位，成功后复位；供 /api/library/stats 展示 */
let libraryFull = false

// ============================================================================
// 去重键 / 目录命名
// ============================================================================

/** 判定"同一录音"的时长容差（秒） */
const DURATION_TOLERANCE_SEC = 4
/** 字节/声明时长算出的码率低于这个值就不可能是正常音乐（广告、占位、残包） */
const MIN_PLAUSIBLE_KBPS = 32

/** 归一化：去 HTML 实体残留、合并空白（用于跨平台同名判定） */
function normalizeText(s: string | undefined): string {
  return (s || '').replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim()
}

/** 主歌手：按分隔符切分取第一个，再剥掉尾部 feat./ft. 标注。
 *  分隔符含 &/＆——酷我等平台用 & 分隔多歌手。
 *  注意不能用懒惰正则 + $ 锚定的写法——"灯叔、方大树"这类串会整体匹配失败
 *  回退成完整串，导致目录名/去重键变成合并歌手名。 */
function primarySinger(singer: string): string {
  const normalized = normalizeText(singer)
  if (!normalized) return '未知歌手'
  const first = normalized
    .split(/[、,，/／&\uFF06;；]/)[0]
    .replace(/\s*(?:feat|ft)\..*$/i, '')
    .trim()
  return first || '未知歌手'
}

/** 完整歌手串 → 所有歌手（每段剥 feat./ft. 尾注）。与前端 splitArtists 同规则，
 * 供 /api/library 服务端聚合（含首字母）下发，避免前端引入拼音库。 */
export function splitSingerArtists(singer: string): string[] {
  const normalized = normalizeText(singer)
  if (!normalized) return []
  return normalized
    .split(/[、,，/／&＆;；]/)
    .map(s => s.replace(/\s*(?:feat|ft)\..*$/i, '').trim())
    .filter(Boolean)
}

function buildDedupeKey(name: string, singer: string): string {
  return `${normalizeText(name).toLowerCase()}|${primarySinger(singer).toLowerCase()}`
}

function qualityRank(q: string): number {
  const i = QUALITY_ORDER.indexOf(q as QualityType)
  return i === -1 ? QUALITY_ORDER.length : i
}

function contentTypeForFile(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase()
  const map: Record<string, string> = {
    '.mp3': 'audio/mpeg',
    '.flac': 'audio/flac',
    '.m4a': 'audio/mp4',
    '.aac': 'audio/aac',
    '.ogg': 'audio/ogg',
    '.wav': 'audio/wav',
  }
  // 本表没覆盖的扩展名（.ape / .wv / .dsf 等）回落到嗅探容器表，两边共用一份定义
  return map[ext] ?? mimeFromAudioExt(ext) ?? 'audio/mpeg'
}

/** 目录名 sanitize：复用文件名规则（保留中文，去非法字符，限长） */
function sanitizeDirName(s: string): string {
  return sanitizeFilename(s, 80) || 'unknown'
}

// ============================================================================
// 入库（audio-serve onCached 后台任务调用）
// ============================================================================

export interface IngestResult {
  status: 'ingested' | 'skip-lower' | 'skip-quota' | 'skip-error'
  message?: string
}

/**
 * 把 cache/ 中已完成的文件移入音乐库。
 * 调用时机：audio-serve 下载完成且试听校验通过后的 post-cache 后台任务。
 * 任何失败不影响播放（文件留在 cache/ 继续当缓存用）。
 */
export async function ingestFromCache(cacheKey: string, musicInfo: MusicInfo, quality: QualityType): Promise<IngestResult> {
  try {
    const record = await prisma.audioCache.findUnique({ where: { cacheKey } })
    if (!record || !record.size) return { status: 'skip-error', message: '缓存记录不存在' }

    const srcPath = path.join(getAudioServeConfig().cacheDir, record.filePath)
    const srcStat = await fsp.stat(srcPath).catch(() => null)
    if (!srcStat) return { status: 'skip-error', message: '缓存文件不存在' }

    // 时长以文件探测为准（权威值）：kw 等源的 interval 元数据存在脏值
    // （1-4 秒），旧逻辑在 checkTrialAudio 跳过探测（interval<120）时回退
    // 脏 interval，导致登记时长错误。interval 仅用于试听比对。
    const intervalSec = parseIntervalToSeconds(musicInfo.interval)

    // 容器嗅探门槛：库是不可自愈的永久层（播放时优先于在线源，且「库内已有
    // 更高音质」判定会挡住后续好文件），字节无法证明是已知音频容器的一律
    // 不入库，只留在缓存里继续可用（LRU 自然淘汰）。判据来自全库实测：
    // 302 个可正常播放的文件全部匹配已知容器魔数，唯一未匹配的正是那条
    // 「随机数据被误存为 mp3」的坏文件（audio-serve 现已在上游侧拦截同类载荷）。
    const headBytes = await readHeadBytes(srcPath, 32 * 1024)
    const sniff = judgeUpstreamPayload({ contentType: record.contentType, head: headBytes })
    if (sniff.verdict !== 'audio') {
      logger.warn(
        `[music-library] 载荷未通过容器校验，跳过入库: ${musicInfo.name} — ${sniff.reason}`
      )
      return { status: 'skip-error', message: `容器校验未通过：${sniff.reason}` }
    }

    const lengthCheck = judgePayloadLength({
      head: headBytes,
      sizeBytes: srcStat.size,
      minDeclaredBytes: minDeclaredBytes(musicInfo.types?.map(item => item.size)),
      intervalSec,
      container: sniff.container,
    })
    if (lengthCheck.reject) {
      logger.warn(`[music-library] 载荷长度不合格，跳过入库: ${musicInfo.name} — ${lengthCheck.detail}`)
      return { status: 'skip-error', message: `长度校验未通过：${lengthCheck.detail}` }
    }

    const probedSec = await parseDurationFromFile(srcPath)
    if (isIncompleteTrial(probedSec ?? 0, intervalSec)) {
      return { status: 'skip-error', message: '试听片段，不入库' }
    }
    // 探测失败时才回退 interval，且拒绝明显脏的小值（<30s 多为元数据错误）
    const durationSec = probedSec ?? (intervalSec >= 30 ? intervalSec : 0)

    // 探不出时长又拿字节一算就露馅的载荷不入库：线上实测有 6 行 76,766B / "350s" 的
    // ADTS 广告（1.8kbps）被当成正曲永久登记 —— 因为这里的回退把上游 interval 当实测写进了
    // LibrarySong.durationSec，之后 ±4s 匹配、码率判断都会信它。判据与存量清洗保持一致（32kbps），
    // 免得"入库一套标准、清库另一套标准"。正常文件最便宜的 128k 也有 16KB/s。
    if (probedSec === null && durationSec >= 30) {
      const impliedKbps = (srcStat.size * 8) / durationSec / 1000
      if (impliedKbps < MIN_PLAUSIBLE_KBPS) {
        logger.warn(
          `[music-library] 探不出时长且字节撑不起 interval=${durationSec}s` +
          `（实测仅 ${impliedKbps.toFixed(1)}kbps < ${MIN_PLAUSIBLE_KBPS}kbps 下限），` +
          `疑似广告/占位载荷，跳过入库: ${musicInfo.name}`
        )
        return { status: 'skip-error', message: `字节与声明时长不符（${impliedKbps.toFixed(1)}kbps）` }
      }
    }

    // 记账档位以字节为准，但**只在请求了无损时下判据**，且**永不低于请求档以上**：
    // 拿到 flac 字节却只请求了 320k 就记 320k（不虚报），拿到有损字节却请求了 flac
    // 就降级记（那才是今天的病）。有损档之间不动——320k/128k 没有实测的冒充病例，
    // 而 VBR 的码率天然会漂，照码率改判会把正常文件越记越低、招来重复下载。
    const askedLossless = quality === 'flac' || quality === 'flac24bit'
    const delivered = askedLossless
      ? qualityFromBytes({ container: sniff.container, sizeBytes: srcStat.size, durationSec })
      : null
    const booked = !delivered || qualityRank(delivered) < qualityRank(quality) ? quality : delivered
    if (booked !== quality) {
      logger.warn(
        `[music-library] 请求 ${quality} 但字节只够 ${booked}（容器 ${sniff.container ?? '未识别'}、` +
          `${Math.round((srcStat.size * 8) / 1000 / (durationSec || 1))}kbps），按 ${booked} 记账: ${musicInfo.name}`
      )
    }

    const dedupeKey = buildDedupeKey(musicInfo.name, musicInfo.singer)

    // 去重：同 key 候选中时长容差 ±4s 视为同一录音
    const candidates = await prisma.librarySong.findMany({ where: { dedupeKey } })
    const sameRecording = candidates.filter(row => Math.abs(row.durationSec - durationSec) <= DURATION_TOLERANCE_SEC)

    // 已有同录音的更高或同档音质 → 放弃入库（新文件留在 cache/ 当缓存）
    if (sameRecording.some(row => qualityRank(row.quality) <= qualityRank(booked))) {
      return { status: 'skip-lower', message: '库内已有更高音质' }
    }

    // 配额检查
    const cfg = getLibraryConfig()
    const agg = await prisma.librarySong.aggregate({ _sum: { fileSize: true } })
    const usedBytes = agg._sum.fileSize || 0
    if (usedBytes + srcStat.size > cfg.quotaBytes) {
      libraryFull = true
      logger.warn(
        `[music-library] 配额已满，跳过入库: ${musicInfo.name} ` +
          `used=${(usedBytes / 1024 / 1024 / 1024).toFixed(2)}GB quota=${(cfg.quotaBytes / 1024 / 1024 / 1024).toFixed(0)}GB`
      )
      return { status: 'skip-quota', message: '音乐库配额已满' }
    }

    // 目标路径：library/主歌手/专辑|other/歌手 - 歌名.ext
    const albumDir = sanitizeDirName(normalizeText(musicInfo.albumName) || 'other')
    const singerDir = sanitizeDirName(primarySinger(musicInfo.singer))
    const destDir = path.join(cfg.libraryDir, singerDir, albumDir)
    await fsp.mkdir(destDir, { recursive: true })

    // 扩展名以字节认定的容器为准：上游 Content-Type 会撒谎（全库实测大量 FLAC 被标成
    // audio/mpeg），照它定名就得到一批名叫 .mp3 的 FLAC 文件，serve 时再按扩展名发头
    // 就一路错。存量 AudioCache 记录里仍是假的 contentType，所以这里直接取上面嗅探到的
    // 容器。视频可承载的容器（mp4/asf 等）不在容器表里，仍按记录 contentType 定名——
    // 源偶尔把 MV/MP4 当音频链路返回，按请求音质定名会得到假的 .flac。
    const ext =
      extFromContainer(sniff.container) || extFromContentType(record.contentType) || extForQuality(booked)
    let destName = sanitizeFilename(`${normalizeText(musicInfo.singer)} - ${normalizeText(musicInfo.name)}${ext}`)
    // 同名冲突：同录音（将替换）外，追加序号
    const replacingIds = sameRecording.map(r => r.id)
    const nameTaken = async (n: string) => {
      const exists = await fsp.stat(path.join(destDir, n)).then(() => true).catch(() => false)
      if (!exists) return false
      const row = await prisma.librarySong.findUnique({ where: { filePath: path.join(destDir, n) } })
      // 属于将被替换的同录音条目 → 视为可用（写入时覆盖）
      return !row || !replacingIds.includes(row.id)
    }
    let counter = 2
    while (await nameTaken(destName)) {
      const dot = destName.lastIndexOf('.')
      destName = `${destName.slice(0, dot)}(${counter})${destName.slice(dot)}`
      counter++
    }
    const destPath = path.join(destDir, destName)

    // 移动：同卷 rename 原子且不中断已打开的读句柄（Linux）；
    // Windows 下文件被占用会 EBUSY → 延迟重试；跨卷 EXDEV → 复制后删
    const moved = await moveFileWithRetry(srcPath, destPath)
    if (!moved) return { status: 'skip-error', message: '移动文件失败（可能被占用）' }

    // 删除被替换的同录音旧文件与登记行（新音质更高才走到这里）
    for (const old of sameRecording) {
      if (old.filePath !== destPath) {
        await retireReplacedLibraryFile(old.filePath)
      }
      await prisma.librarySong.delete({ where: { id: old.id } }).catch(() => {})
    }

    await prisma.librarySong.create({
      data: {
        dedupeKey,
        uid: `${musicInfo.source}-${storageSongmidOf(musicInfo)}`,
        name: normalizeText(musicInfo.name) || '未知歌曲',
        singer: normalizeText(musicInfo.singer) || '未知歌手',
        album: normalizeText(musicInfo.albumName) || '',
        quality: booked,
        filePath: destPath,
        fileSize: srcStat.size,
        durationSec,
      },
    })

    // 文件头实测时长回填 MusicInfo：零 peer 的歌只有文件知道自己多长，
    // 不回写则 ±4s 本地匹配与整曲闸门永远用不上这份正本（实测这类行有 1088 条）。
    if (probedSec) {
      await backfillMeasuredDuration(musicInfo.source, storageSongmidOf(musicInfo), probedSec)
        .catch(e => logger.warn('[music-library] 实测时长回填失败:', e))
    }

    // 清掉 cache 侧记录与残留（文件已移走；歌词边车随 removeAudioCacheFiles 一并清理）
    await prisma.audioCache.delete({ where: { cacheKey } }).catch(() => {})
    await removeAudioCacheFiles(srcPath).catch(() => {})

    libraryFull = false
    logger.info(`[music-library] 入库: ${destName} (${booked}, ${(srcStat.size / 1024 / 1024).toFixed(1)}MB)`)
    return { status: 'ingested' }
  } catch (e) {
    logger.error('[music-library] ingest 失败:', e)
    return { status: 'skip-error', message: e instanceof Error ? e.message : String(e) }
  }
}

/** HollyMusic 存储 uid 用的 songmid（kg 为 FileHash 等，规则与 db 层一致） */
function storageSongmidOf(mi: MusicInfo): string {
  return getStorageSongmidForMusicInfo(mi)
}

/** rename + 重试；EXDEV 跨卷退化为复制；Windows 占用（EPERM/EBUSY）延迟重试 */
async function moveFileWithRetry(src: string, dest: string, retries = 3): Promise<boolean> {
  for (let i = 0; i < retries; i++) {
    try {
      await fsp.rename(src, dest)
      return true
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code
      if (code === 'EXDEV') {
        // 跨卷：复制后删源（删失败由 cache 侧自愈回收）
        try {
          await fsp.copyFile(src, dest)
          await fsp.unlink(src).catch(() => {})
          return true
        } catch {
          return false
        }
      }
      if (code === 'EPERM' || code === 'EBUSY') {
        await new Promise(r => setTimeout(r, 2000))
        continue
      }
      logger.warn(`[music-library] move 失败 ${code}:`, e)
      return false
    }
  }
  return false
}

/** 被替换旧文件的宽限期：给还在读旧 inode 的在途交付留足读完的时间 */
const REPLACED_FILE_GRACE_MS = 5 * 60 * 1000

/**
 * 退场被更高音质替换的旧库文件：**先改名再延迟删除**，不直接 unlink。
 *
 * 为什么不能直接删：2026-12-13 线上那次「播到 00:31 卡住」，就是 128k 兜底文件
 * 刚入库 11 秒后就被 flac 升级替换并 unlink —— 在途交付读的路径瞬间消失，
 * 而客户端拿缓存旧前缀续传时服务端已经换成新文件，两个文件的字节拼成了一条流。
 * 改名成 `.old-<时间戳>` 后：新读者再也找不到旧路径（不会误读旧文件），
 * 已经打开旧 inode 的在途流照常读完；过了宽限期再删。删除失败只留孤儿文件，
 * 不影响入库结果。
 */
async function retireReplacedLibraryFile(oldPath: string): Promise<void> {
  // 歌词边车（新文件入库时按新路径另建，旧的一并清掉）
  await Promise.all([
    fsp.unlink(getLyricSidecarPath(oldPath)).catch(() => {}),
    fsp.unlink(getTranslationLyricSidecarPath(oldPath)).catch(() => {}),
  ])

  let target = oldPath
  try {
    const retired = `${oldPath}.old-${Date.now()}`
    await fsp.rename(oldPath, retired)
    target = retired
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return // 文件本来就不在（如历史数据/已被清理）
    // rename 失败（Windows 占用等）：退回直接删，删不掉也只留孤儿
    logger.warn(`[music-library] 旧文件改名退场失败（${code}），改走直接删除: ${oldPath}`)
  }

  const timer = setTimeout(() => {
    fsp.unlink(target).catch(err => {
      const code = (err as NodeJS.ErrnoException).code
      if (code !== 'ENOENT') logger.warn(`[music-library] 被替换旧文件延迟删除失败（留作孤儿）: ${target}`, err)
    })
  }, REPLACED_FILE_GRACE_MS)
  timer.unref?.()
}

// ============================================================================
// 查找与播放服务（本地优先）
// ============================================================================

/** 共识背书的门槛：至少两个不同平台的声明与库内文件吻合 */
const PEER_AGREE_MIN = 2
/** 短于此的声明时长当噪音（铃声/试听片段不会拿来背书） */
const PEER_MIN_DURATION_SEC = 30

/**
 * 同曲在其它平台的声明时长（按平台去重，不含请求方所在平台）。
 * identity = 规范化(歌名|歌手集合)，入库时算好且不含时长/songmid，可放心当同曲键。
 */
async function peerDeclaredSeconds(musicInfo: MusicInfo): Promise<number[]> {
  const identity = songIdentity(musicInfo)
  // 歌名或歌手缺失时 identity 退化成 "|…"，这种键谁都能撞上，不做对照
  if (!identity || identity.endsWith('|')) return []
  const rows = await prisma.musicInfo.findMany({
    where: { identity, source: { not: musicInfo.source }, durationSeconds: { not: null } },
    select: { source: true, durationSeconds: true },
    take: 20,
  })
  const bySource = new Map<string, number>()
  for (const row of rows) {
    const sec = row.durationSeconds
    if (typeof sec !== 'number' || sec < PEER_MIN_DURATION_SEC) continue
    if (!bySource.has(row.source)) bySource.set(row.source, sec)
  }
  return [...bySource.values()]
}

/**
 * 为一次播放请求查找库内文件。
 * 命中规则：uid 精确（任意音质，库内只留最高档）→ dedupeKey+时长模糊（跨平台同录音）
 * → 请求行时长不可信时，按跨平台共识背书库内正本。
 * 返回 null 表示未命中（调用方走 cache/在线）。
 */
export async function findLibrarySong(musicInfo: MusicInfo): Promise<LibrarySong | null> {
  const uid = `${musicInfo.source}-${storageSongmidOf(musicInfo)}`
  const exact = await prisma.librarySong.findFirst({ where: { uid } })
  if (exact && (await fileExists(exact.filePath))) return exact

  const intervalSec = parseIntervalToSeconds(musicInfo.interval)
  const dedupeKey = buildDedupeKey(musicInfo.name, musicInfo.singer)
  const candidates = await prisma.librarySong.findMany({ where: { dedupeKey } })
  const disputed: LibrarySong[] = []
  for (const row of candidates) {
    if (!(await fileExists(row.filePath))) continue
    // 重建索引生成的条目时长未知（0）→ 懒探测回填一次
    if (row.durationSec === 0) {
      const probed = await parseDurationFromFile(row.filePath)
      if (probed) {
        await prisma.librarySong.update({ where: { id: row.id }, data: { durationSec: probed } }).catch(() => {})
        row.durationSec = probed
      }
    }
    if (intervalSec > 0 && Math.abs(row.durationSec - intervalSec) <= DURATION_TOLERANCE_SEC) return row
    if (row.durationSec > 0) disputed.push(row)
  }
  if (disputed.length === 0) return null

  // 请求行自己的 interval 可能是上游脏值（酷我榜单成片给占位 353、新数据归一为空，
  // 单值错报更常见：实测《美人鱼》kw 侧 354/357，其余四源与库内 FLAC 一致 254s）。
  // 只信它会让 ±4s 永远对不上，把库里那份正本误判成"另一版录音"而白回源。
  const peers = await peerDeclaredSeconds(musicInfo)
  if (peers.length < PEER_AGREE_MIN) return null
  for (const row of disputed) {
    const agrees = peers.filter(
      sec => Math.abs(row.durationSec - sec) <= DURATION_TOLERANCE_SEC
    ).length
    if (agrees >= PEER_AGREE_MIN) {
      logger.info(
        `[music-library] 请求时长不可信，按跨平台共识用库内正本: ${musicInfo.name} ` +
        `声明=${intervalSec || '无'}s 库内=${row.durationSec}s 吻合平台数=${agrees}`
      )
      return row
    }
  }
  return null
}

/**
 * 本地优先的音质裁决：库内文件是否应当被服务。
 * - 库内 ≥ 请求档 → 服务（含库内比请求更好的情形，省带宽不降体验）
 * - 库内 < 请求档时看平台可用音质（musicInfo.types）：
 *   · 平台最高档也不超过库内 → 服务（在线拿不到更好的，不白跑回源）
 *   · 平台确有更高档 → 不服务，走在线拉取，完成后自动替换库内低档
 *   · 音质列表未知/为空 → 不服务，在线试探（有机会升库，代价一次回源）
 */
export function shouldServeLibraryFile(
  row: Pick<LibrarySong, 'quality'>,
  requestedQuality: QualityType,
  types?: QualityInfo[]
): boolean {
  const libRank = qualityRank(row.quality)
  if (libRank <= qualityRank(requestedQuality)) return true
  const available = getAvailableQualities(types)
  if (available.length === 0) return false
  // available 已按高→低排序；最高档仍不高于库内 → 平台无更好
  return qualityRank(available[0]) >= libRank
}

/**
 * 用库内文件构建音频响应（支持 Range seek / HEAD）。
 * 音质策略：库内文件音质 ≥ 请求档时直接服务（同录音只留最高档，请求更低档也
 * 服务库内文件——本地秒开优先；库内更低则交回调用方走在线）。
 */
export async function serveFromLibrary(
  musicInfo: MusicInfo,
  requestedQuality: QualityType,
  rangeHeader: string | null,
  isHead: boolean,
  /** 请求的 If-Range 头（可选）：与库内文件指纹对不上时忽略 Range、整段重发 200 */
  ifRangeHeader: string | null = null
): Promise<Response | null> {
  const row = await findLibrarySong(musicInfo)
  if (!row) return null
  // 音质裁决：库内满足请求、或平台确无更高档时才本地服务（见 shouldServeLibraryFile）
  if (!shouldServeLibraryFile(row, requestedQuality, musicInfo.types)) return null

  const stat = await fsp.stat(row.filePath).catch(() => null)
  if (!stat) return null
  const contentType = contentTypeForFile(row.filePath)
  // 强 ETag（size+mtime）：库内文件被更高音质替换后指纹必变。客户端拿旧前缀来续传时
  // 对不上 → 忽略 Range 整段重发，绝不把新旧两份文件的字节拼成一条流
  const etag = fileEtag(stat.size, stat.mtimeMs)
  const effectiveRangeHeader = ifRangeAllowsPartial(ifRangeHeader, etag) ? rangeHeader : null
  const range = parseRange(effectiveRangeHeader, stat.size)
  if (range === 'unsatisfiable') return buildUnsatisfiable(stat.size)
  if (range === null) return buildFullResponse(row.filePath, stat.size, contentType, isHead, 0, etag)
  return buildPartialResponse(row.filePath, stat.size, contentType, range, isHead, etag)
}

async function fileExists(p: string): Promise<boolean> {
  try {
    await fsp.access(p)
    return true
  } catch {
    return false
  }
}

// ============================================================================
// 管理：统计 / 删除 / 重建索引
// ============================================================================

export interface LibraryStats {
  count: number
  totalBytes: number
  quotaBytes: number
  full: boolean
}

export async function getLibraryStats(): Promise<LibraryStats> {
  const [countAgg, sumAgg] = await Promise.all([
    prisma.librarySong.count(),
    prisma.librarySong.aggregate({ _sum: { fileSize: true } }),
  ])
  const totalBytes = sumAgg._sum.fileSize || 0
  const quotaBytes = getLibraryConfig().quotaBytes
  return { count: countAgg, totalBytes, quotaBytes, full: libraryFull || totalBytes >= quotaBytes }
}

export async function deleteLibrarySong(id: number): Promise<boolean> {
  const row = await prisma.librarySong.findUnique({ where: { id } })
  if (!row) return false
  await removeAudioCacheFiles(row.filePath).catch(() => {})
  await prisma.librarySong.delete({ where: { id } })
  // 目录清理：专辑/歌手目录空了顺手删掉（保守：只删空目录）
  const albumDir = path.dirname(row.filePath)
  const singerDir = path.dirname(albumDir)
  await removeDirIfEmpty(albumDir)
  await removeDirIfEmpty(singerDir)
  logger.info(`[music-library] 删除: ${row.filePath}`)
  return true
}

async function removeDirIfEmpty(dir: string): Promise<void> {
  try {
    const entries = await fsp.readdir(dir)
    if (entries.length === 0) await fsp.rmdir(dir)
  } catch {
    // 目录不存在或非空，忽略
  }
}

/**
 * 重建索引：扫描 library/ 目录，为未登记的文件补登记行（uid 空，仅模糊命中）。
 * 用途：DB 丢失 / 手动放入文件后的修复。耗时探测惰性化（时长首次命中时补）。
 */
export async function rebuildLibraryIndex(): Promise<{ scanned: number; added: number }> {
  const cfg = getLibraryConfig()
  const existing = new Set((await prisma.librarySong.findMany({ select: { filePath: true } })).map(r => r.filePath))
  let scanned = 0
  let added = 0

  const walk = async (dir: string, singer: string | null, album: string | null): Promise<void> => {
    const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        await walk(full, singer ?? entry.name, singer ? (album ?? entry.name) : null)
      } else if (/\.(mp3|flac|m4a|aac|ogg|wav)$/i.test(entry.name)) {
        scanned++
        if (existing.has(full)) continue
        // 文件名约定：`歌手 - 歌名.ext`
        const ext = path.extname(entry.name)
        const base = entry.name.slice(0, -ext.length)
        const dashIdx = base.indexOf(' - ')
        const fileSinger = dashIdx > 0 ? base.slice(0, dashIdx) : (singer ?? '未知歌手')
        const fileName = dashIdx > 0 ? base.slice(dashIdx + 3) : base
        const quality = ext === '.flac' ? 'flac' : '320k'
        const stat = await fsp.stat(full).catch(() => null)
        if (!stat) continue
        // 与入库同门槛：容器校验不过的文件不登记（rebuild 是 DB 丢失后的
        // 修复路径，登记坏文件同样会形成永久毒化）
        const sniff = judgeUpstreamPayload({ contentType: null, head: await readHeadBytes(full) })
        if (sniff.verdict !== 'audio') {
          logger.warn(`[music-library] 重建索引跳过非音频容器文件: ${full} — ${sniff.reason}`)
          continue
        }
        await prisma.librarySong.create({
          data: {
            dedupeKey: buildDedupeKey(fileName, fileSinger),
            uid: '',
            name: fileName,
            singer: fileSinger,
            album: album && album !== singer ? album : '',
            quality,
            filePath: full,
            fileSize: stat.size,
            durationSec: 0,
          },
        }).catch(() => {})
        added++
      }
    }
  }

  await walk(cfg.libraryDir, null, null)
  logger.info(`[music-library] 重建索引: 扫描 ${scanned}，新增 ${added}`)
  return { scanned, added }
}
