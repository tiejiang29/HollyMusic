/**
 * 跨平台换源（同名歌跨平台匹配）
 *
 * 参考洛雪移动端的换源机制：按「歌名 + 歌手 + 时长容差」在其他平台
 * 搜索同一首歌，用于：
 * - 服务端自动换源（方案A）：播放瀑布在某平台全部失败后，尝试其他平台的同款
 * - 手动换源（方案B）：/api/music/alternatives 返回候选列表供用户选择
 */

import * as musicSearch from '@/lib/music-core/music-search'
import { prisma } from '@/lib/db'
import { songIdentity } from '@/lib/song-identity'
import { getSearchSources } from '@/lib/search-config'
import { logger } from '@/lib/logger'
import type { MusicInfo, SourceType } from '@/lib/types/music'

/** 换源候选的同分平台顺序；网易刻意排最后，优先使用其它平台 */
const TOGGLE_SOURCE_ORDER: SourceType[] = ['tx', 'kw', 'kg', 'mg', 'wy']

/** 时长容差（秒）：同名翻唱/Live 常有 ±几秒差异，超太多视为不同版本 */
const INTERVAL_TOLERANCE_SECONDS = 4

/**
 * 换源结果缓存：source-songmid → 匹配结果（带过期时间）。
 *
 * 命中结果稳定，可以长缓存；未命中（null）只做短时去抖——旧实现把 null 也无限期缓存，
 * 于是一次上游抖动或候选校验瞬时不过，就会把这首歌在本进程内判成「永远无替代」，
 * 表现成反复点都播不出来（详见 lib/music-source-manager.ts 的换源调用方）。
 */
interface ToggleCacheEntry { value: MusicInfo | null; expiresAt: number }
const toggleCache = new Map<string, ToggleCacheEntry>()
const platformCache = new Map<string, { candidates: AlternativeCandidate[]; expiresAt: number }>()
const TOGGLE_CACHE_MAX = 300
/** 命中缓存时长（10 分钟） */
const TOGGLE_HIT_TTL_MS = 10 * 60 * 1000
/** 未命中缓存时长（60 秒；仅用于抑制同一首歌的密集重复搜索） */
const TOGGLE_MISS_TTL_MS = 60 * 1000

function cacheKey(musicInfo: MusicInfo): string {
  return `${musicInfo.source}-${musicInfo.songmid}`
}

function cacheGet(key: string): MusicInfo | null | undefined {
  const entry = toggleCache.get(key)
  if (!entry) return undefined
  if (entry.expiresAt <= Date.now()) {
    toggleCache.delete(key)
    return undefined
  }
  return entry.value
}

function cacheSet(key: string, value: MusicInfo | null): void {
  if (toggleCache.size >= TOGGLE_CACHE_MAX) {
    // 简单清空策略：容量满时全清（换源命中本身有播放 URL 缓存兜底，损失可接受）
    toggleCache.clear()
  }
  toggleCache.set(key, {
    value,
    expiresAt: Date.now() + (value ? TOGGLE_HIT_TTL_MS : TOGGLE_MISS_TTL_MS),
  })
}

/** 仅供单测：清空换源缓存 */
export function clearToggleCache(): void {
  toggleCache.clear()
  platformCache.clear()
}

/** "04:29" → 269 秒；解析失败返回 null */
export function parseIntervalToSeconds(interval?: string | null): number | null {
  if (!interval) return null
  const m = interval.trim().match(/^(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?$/)
  if (!m) return null
  if (m[3] != null) {
    // hh:mm:ss
    return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])
  }
  return Number(m[1]) * 60 + Number(m[2])
}

/** 歌手名拆分（平台常见分隔符） */
function splitArtists(singer?: string | null): string[] {
  if (!singer) return []
  return singer
    .split(/[/,、&＆]/)
    .map(s => s.trim().toLowerCase())
    .filter(Boolean)
}

/** 歌名归一化：去空白与常见装饰符，用于宽松比对 */
function normalizeName(name?: string | null): string {
  if (!name) return ''
  return name.replace(/[\s'"'’“”()（）\[\]【】]/g, '').toLowerCase()
}

/**
 * 判断候选是否为同一首歌：
 * - 歌名宽松相等（归一化后互相包含）
 * - 至少一位歌手匹配（原唱/合唱任一命中即可）
 * - 时长若双方都有，容差 ±INTERVAL_TOLERANCE_SECONDS 秒
 */
function isSameSong(
  candidate: MusicInfo,
  name: string,
  singer: string,
  intervalSec: number | null
): boolean {
  const candName = normalizeName(candidate.name)
  const origName = normalizeName(name)
  if (!candName || !origName) return false
  if (!candName.includes(origName) && !origName.includes(candName)) return false

  const candArtists = splitArtists(candidate.singer)
  const origArtists = splitArtists(singer)
  if (candArtists.length > 0 && origArtists.length > 0) {
    const overlap = candArtists.some(a => origArtists.includes(a))
    if (!overlap) return false
  }

  if (intervalSec != null) {
    const candSec = parseIntervalToSeconds(candidate.interval)
    if (candSec != null && Math.abs(candSec - intervalSec) > INTERVAL_TOLERANCE_SECONDS) {
      return false
    }
  }

  return true
}

export interface AlternativeCandidate {
  musicInfo: MusicInfo
  source: SourceType
  intervalMatched: boolean
}

/** 候选排序：时长精确匹配的排前面，再按平台优先级 */
function sortCandidates(candidates: AlternativeCandidate[]): AlternativeCandidate[] {
  const orderIndex = new Map(TOGGLE_SOURCE_ORDER.map((s, i) => [s, i]))
  return candidates.sort((a, b) => {
    if (a.intervalMatched !== b.intervalMatched) return a.intervalMatched ? -1 : 1
    return (orderIndex.get(a.source) ?? 99) - (orderIndex.get(b.source) ?? 99)
  })
}

/**
 * 本地优先：库内已有同款歌（同 identity 分组键）的其它平台副本时直接返回，
 * 毫秒级命中，不再等上游搜索。identity 由写入路径/回填脚本维护，
 * 为空的存量行查不到（宁可漏一条，走上游兜底），不影响正确性。
 */
async function findLocalAlternatives(musicInfo: MusicInfo, intervalSec: number | null): Promise<AlternativeCandidate[]> {
  const identity = songIdentity(musicInfo)
  if (identity === '|') return []
  const enabled = await getSearchSources()
  // 无启用音源配置（空数组）时只排除当前源；有配置时限定在启用源内
  const enabledOthers = enabled.length > 0 ? enabled.filter(s => s !== musicInfo.source) : null
  if (enabledOthers && enabledOthers.length === 0) return []
  const rows = await prisma.musicInfo.findMany({
    where: {
      identity,
      source: enabledOthers ? { in: enabledOthers } : { not: musicInfo.source },
    },
    take: 10,
  })
  const candidates: AlternativeCandidate[] = []
  for (const row of rows) {
    try {
      const mi = JSON.parse(row.data ?? '') as MusicInfo
      candidates.push({
        musicInfo: mi,
        source: mi.source ?? row.source,
        intervalMatched: intervalSec != null && parseIntervalToSeconds(mi.interval) != null,
      })
    } catch {
      // data 列解析失败的行跳过
    }
  }
  return candidates
}

export interface FindAlternativesResult {
  candidates: AlternativeCandidate[]
  /** 候选来源：local=库内同款歌副本，upstream=上游平台实时搜索 */
  origin: 'local' | 'upstream'
}

/**
 * 换源候选：默认本地优先——库内已有同款歌（同 identity 分组键）的其它平台副本时
 * 直接返回，不再实时搜上游；库内无副本或 opts.forceUpstream 时走上游搜索
 * （每平台取前 5 个候选做匹配，避免大歌单关键词命中过多翻唱）。
 */
async function searchUpstreamAlternatives(
  musicInfo: MusicInfo,
  platforms: SourceType[],
): Promise<AlternativeCandidate[]> {
  const { name, singer } = musicInfo
  if (!name || platforms.length === 0) return []
  const intervalSec = parseIntervalToSeconds(musicInfo.interval)
  const keyword = singer ? `${name} ${singer}` : name
  const candidates: AlternativeCandidate[] = []

  await Promise.all(
    platforms.map(async plat => {
      try {
        const result = await musicSearch.search(plat, keyword, 1, 8)
        const list = result?.list ?? []
        const matched = list
          .filter((item: MusicInfo) => isSameSong(item, name, singer ?? '', intervalSec))
          .slice(0, 2)
        for (const item of matched) {
          candidates.push({
            musicInfo: item,
            source: plat,
            intervalMatched: intervalSec != null && parseIntervalToSeconds(item.interval) != null,
          })
        }
      } catch (err) {
        logger.debug(`[source-toggle] ${plat} 平台搜索失败: ${err instanceof Error ? err.message : err}`)
      }
    })
  )
  return candidates
}

/**
 * 只解析复合源点名的平台：本地有同款就直接用，缺的平台才并行搜上游。
 * 结果按「原歌 + 平台集合」缓存，避免同一首歌在多个音质档里重复搜四平台。
 */
export async function findAlternativesForPlatforms(
  musicInfo: MusicInfo,
  platforms: readonly SourceType[],
): Promise<AlternativeCandidate[]> {
  const wanted = [...new Set(platforms)].filter(platform => platform !== musicInfo.source).sort()
  if (!musicInfo.name || wanted.length === 0) return []
  const key = `${musicInfo.source}-${musicInfo.songmid}|${wanted.join(',')}`
  const cached = platformCache.get(key)
  if (cached && cached.expiresAt > Date.now()) return cached.candidates
  if (cached) platformCache.delete(key)

  const intervalSec = parseIntervalToSeconds(musicInfo.interval)
  const local = (await findLocalAlternatives(musicInfo, intervalSec))
    .filter(candidate => wanted.includes(candidate.source))
  const found = new Set(local.map(candidate => candidate.source))
  const upstream = await searchUpstreamAlternatives(musicInfo, wanted.filter(platform => !found.has(platform)))
  const merged = sortCandidates([...local, ...upstream])
    .filter(candidate => wanted.includes(candidate.source))
  const deduped: AlternativeCandidate[] = []
  const seen = new Set<string>()
  for (const candidate of merged) {
    const id = `${candidate.source}-${candidate.musicInfo.songmid}`
    if (seen.has(id)) continue
    seen.add(id)
    deduped.push(candidate)
    if (deduped.length >= wanted.length * 2) break
  }

  if (platformCache.size >= TOGGLE_CACHE_MAX) platformCache.clear()
  platformCache.set(key, {
    candidates: deduped,
    expiresAt: Date.now() + (deduped.length > 0 ? TOGGLE_HIT_TTL_MS : TOGGLE_MISS_TTL_MS),
  })
  return deduped
}

export async function findAlternatives(
  musicInfo: MusicInfo,
  opts: { forceUpstream?: boolean } = {}
): Promise<FindAlternativesResult> {
  const { name, source } = musicInfo
  if (!name) return { candidates: [], origin: 'upstream' }
  const intervalSec = parseIntervalToSeconds(musicInfo.interval)

  const local = opts.forceUpstream ? [] : await findLocalAlternatives(musicInfo, intervalSec)
  if (local.length > 0) {
    logger.info(
      `[source-toggle] 本地同款歌命中: ${source}-${musicInfo.name}，库内副本 ${local.length} 条，跳过上游搜索`
    )
    return { candidates: sortCandidates(local), origin: 'local' }
  }

  const others = TOGGLE_SOURCE_ORDER.filter(s => s !== source)
  const candidates = await searchUpstreamAlternatives(musicInfo, others)
  return { candidates: sortCandidates(candidates), origin: 'upstream' }
}

/**
 * 自动换源：返回最优替代版本；无替代返回 null。结果有缓存。
 */
export async function findBestAlternative(musicInfo: MusicInfo): Promise<MusicInfo | null> {
  const key = cacheKey(musicInfo)
  const cached = cacheGet(key)
  if (cached !== undefined) return cached

  const { candidates } = await findAlternatives(musicInfo)
  const best = candidates[0]?.musicInfo ?? null
  cacheSet(key, best)
  if (best) {
    logger.info(
      `[source-toggle] 换源命中: ${musicInfo.source}-${musicInfo.name} → ${best.source}-${best.name} (${best.singer})`
    )
  } else {
    logger.info(`[source-toggle] 无替代版本: ${musicInfo.source}-${musicInfo.name}`)
  }
  return best
}
