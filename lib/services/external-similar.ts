/**
 * 外部相似歌曲召回（猜你喜欢 v3.1 第 4 路召回）
 *
 * 以画像 Top 歌曲为种子，优先调 QQ 音乐匿名相似歌曲接口
 * （music.recommend.TrackRelationServer / GetSimilarSongs，param 为数字 songid），
 * QQ 无结果/失败时用网易云 simiSong 兜底；返回的歌按 songIdentity 映射回本地曲库。
 *
 * 设计要点：
 *   - 种子来自用户画像 Top 歌曲（buildAffinityContext 的 topSongs），按主歌手去重后取前 N 首
 *   - QQ songid 解析：tx 源直接用 MusicInfo.songId；否则 songmid → get_song_detail_yqq；
 *     其它平台歌曲用 do_search_v2 搜索并严格校验 歌名+歌手集合（先精确 identity，再同名同歌手）
 *   - 网易云兜底：wy 源直接用 songId/songmid；其它平台用 cloudsearch 搜索并同样校验
 *   - 只保留本地曲库（allowedSources）里已有的歌；映射不到的歌不现场抓取
 *   - 结果进程内缓存（有结果 6h、空结果 1h，避免"空结果缓存一天"的坑）
 *   - 全程容错：超时/网络错误/坏 JSON 返回空，不影响主推荐链路
 */
import { prisma } from '@/lib/db'
import { logger } from '@/lib/logger'
import { splitSinger, songIdentity } from '@/lib/song-identity'
import type { MusicInfo } from '@/lib/types/music'

const QQ_ENDPOINT = 'https://u.y.qq.com/cgi-bin/musicu.fcg'
const WY_SIMI_ENDPOINT = 'https://music.163.com/api/v1/discovery/simiSong'
const WY_SEARCH_ENDPOINT = 'https://music.163.com/api/cloudsearch/pc'
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
const FETCH_TIMEOUT_MS = 3500
const CACHE_TTL_MS = 6 * 60 * 60 * 1000
const EMPTY_CACHE_TTL_MS = 60 * 60 * 1000
const CACHE_MAX = 500

/** 外部相似权重：与歌手亲和度同量级但低于头部歌手，避免外部结果挤掉主榜 */
export const EXT_SIM_WEIGHT = 0.7
/** 种子数上限（按主歌手去重后取前 N 首） */
export const EXT_SIM_MAX_SEEDS = 6
/** 每个种子最多取多少首外部相似（同一理由的硬上限） */
export const EXT_SIM_MAX_PER_REASON = 8
/** 每个种子最多扫描多少条外部结果 */
const EXT_SIM_SCAN_PER_SEED = 20

export interface ExternalSeed {
  mi: MusicInfo
  score: number
}

/** 外部接口返回的歌曲（仅歌名/歌手，用于算 songIdentity） */
export interface ExternalTrack {
  name: string
  singer: string
}

export interface ExternalSimilarHint {
  score: number
  reason: string
  source: 'external'
}

export interface ExternalSimilarResult {
  candidates: MusicInfo[]
  hints: Map<string, ExternalSimilarHint>
  stats: { seeds: number; qqSeeds: number; wySeeds: number; identities: number; candidates: number }
}

// ============ 通用工具 ============

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null
}

function asArray(v: unknown): unknown[] {
  return Array.isArray(v) ? v : []
}

function asString(v: unknown): string {
  if (typeof v === 'string') return v
  if (typeof v === 'number' && Number.isFinite(v)) return String(v)
  return ''
}

function asNumber(v: unknown): number | null {
  const n =
    typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : Number.NaN
  return Number.isFinite(n) ? n : null
}

const normName = (s: string) => s.toLowerCase().replace(/[\s·・']/g, '')

/** 按 songIdentity 精确匹配，匹配不到再退化为「同名 + 歌手有交集」 */
function matchTrack<T extends ExternalTrack>(
  items: T[],
  seed: { name: string; singer: string },
  targetIdentity: string,
): T | null {
  for (const it of items) {
    if (songIdentity(it) === targetIdentity) return it
  }
  const seedName = normName(seed.name)
  const seedArtists = new Set(splitSinger(seed.singer).map(normName))
  for (const it of items) {
    if (normName(it.name) !== seedName) continue
    if (splitSinger(it.singer).some(a => seedArtists.has(normName(a)))) return it
  }
  return null
}

async function fetchJson(
  url: string,
  headers: Record<string, string>,
  timeoutMs = FETCH_TIMEOUT_MS,
): Promise<unknown | null> {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const res = await fetch(url, { headers, signal: ctrl.signal, cache: 'no-store' })
    if (!res.ok) return null
    return await res.json()
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

// ============ 响应解析（导出供单测） ============

/** QQ GetSimilarSongs 响应 → 相似歌曲列表 */
export function parseQqSimilar(json: unknown): ExternalTrack[] {
  const root = asRecord(json)
  const req = asRecord(root?.req)
  if (!req || asNumber(req.code) !== 0) return []
  const data = asRecord(req.data)
  const out: ExternalTrack[] = []
  for (const raw of asArray(data?.vecSong)) {
    const track = asRecord(asRecord(raw)?.track)
    const name = asString(track?.name)
    const singers = asArray(track?.singer)
      .map(s => asString(asRecord(s)?.name))
      .filter(Boolean)
    if (!name || singers.length === 0) continue
    out.push({ name, singer: singers.join('、') })
  }
  return out
}

export interface QqSearchItem extends ExternalTrack {
  id: number | null
}

/** QQ do_search_v2 响应 → 搜索歌曲列表 */
export function parseQqSearchItems(json: unknown): QqSearchItem[] {
  const root = asRecord(json)
  const data = asRecord(asRecord(root?.a)?.data)
  const body = asRecord(data?.body)
  const itemSong = asRecord(body?.item_song)
  const out: QqSearchItem[] = []
  for (const raw of asArray(itemSong?.items)) {
    const it = asRecord(raw)
    const name = asString(it?.name)
    const singers = asArray(it?.singer)
      .map(s => asString(asRecord(s)?.name))
      .filter(Boolean)
    if (!name || singers.length === 0) continue
    out.push({ id: asNumber(it?.id), name, singer: singers.join('、') })
  }
  return out
}

export interface WySearchItem extends ExternalTrack {
  id: number | null
}

/** 网易云 cloudsearch 响应 → 搜索歌曲列表 */
export function parseWySearchSongs(json: unknown): WySearchItem[] {
  const root = asRecord(json)
  const result = asRecord(root?.result)
  const out: WySearchItem[] = []
  for (const raw of asArray(result?.songs)) {
    const s = asRecord(raw)
    const name = asString(s?.name)
    const arRaw = asArray(s?.ar).length > 0 ? asArray(s?.ar) : asArray(s?.artists)
    const singers = arRaw.map(a => asString(asRecord(a)?.name)).filter(Boolean)
    if (!name || singers.length === 0) continue
    out.push({ id: asNumber(s?.id), name, singer: singers.join('、') })
  }
  return out
}

/** 网易云 simiSong 响应 → 相似歌曲列表 */
export function parseWySimilar(json: unknown): ExternalTrack[] {
  const root = asRecord(json)
  const out: ExternalTrack[] = []
  for (const raw of asArray(root?.songs)) {
    const s = asRecord(raw)
    const name = asString(s?.name)
    const arRaw = asArray(s?.artists).length > 0 ? asArray(s?.artists) : asArray(s?.ar)
    const singers = arRaw.map(a => asString(asRecord(a)?.name)).filter(Boolean)
    if (!name || singers.length === 0) continue
    out.push({ name, singer: singers.join('、') })
  }
  return out
}

// ============ 种子选择（导出供单测） ============

/**
 * 从画像 Top 歌曲里挑外部召回种子：先保证主歌手互不相同，不足时再按最多 2 首/歌手补齐。
 * 输入应已按信号分降序；输出顺序即种子优先级。
 */
export function selectExternalSeeds(
  topSongs: Array<{ mi: MusicInfo; score: number }>,
  maxSeeds = EXT_SIM_MAX_SEEDS,
): ExternalSeed[] {
  const out: ExternalSeed[] = []
  const seenIdentity = new Set<string>()
  const perArtist = new Map<string, number>()
  const push = (s: { mi: MusicInfo; score: number }, maxPerArtist: number): void => {
    if (out.length >= maxSeeds) return
    const id = songIdentity(s.mi)
    if (id === '|' || seenIdentity.has(id)) return
    const artist = splitSinger(s.mi.singer)[0] ?? ''
    const n = perArtist.get(artist) ?? 0
    if (n >= maxPerArtist) return
    perArtist.set(artist, n + 1)
    seenIdentity.add(id)
    out.push(s)
  }
  for (const s of topSongs) push(s, 1)
  for (const s of topSongs) push(s, 2)
  return out
}

// ============ 外部接口调用（带进程内缓存） ============

interface CacheEntry {
  at: number
  items: ExternalTrack[]
}
const qqSimilarCache = new Map<string, CacheEntry>()
const wySimilarCache = new Map<string, CacheEntry>()

function readCache(cache: Map<string, CacheEntry>, key: string): ExternalTrack[] | null {
  const hit = cache.get(key)
  if (!hit) return null
  const ttl = hit.items.length > 0 ? CACHE_TTL_MS : EMPTY_CACHE_TTL_MS
  if (Date.now() - hit.at > ttl) {
    cache.delete(key)
    return null
  }
  return hit.items
}

function writeCache(cache: Map<string, CacheEntry>, key: string, items: ExternalTrack[]): void {
  if (cache.size >= CACHE_MAX && !cache.has(key)) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
  cache.set(key, { at: Date.now(), items })
}

/** 清空外部相似缓存（测试用） */
export function clearExternalSimilarCache(): void {
  qqSimilarCache.clear()
  wySimilarCache.clear()
}

async function qqCall(payload: Record<string, unknown>): Promise<unknown | null> {
  const data = JSON.stringify({ comm: { ct: 24, cv: 0 }, ...payload })
  return fetchJson(`${QQ_ENDPOINT}?format=json&data=${encodeURIComponent(data)}`, {
    'User-Agent': USER_AGENT,
    Referer: 'https://y.qq.com/',
  })
}

/** QQ 相似歌曲（songid 为数字 ID，不是 songmid） */
export async function fetchQqSimilarById(songId: number): Promise<ExternalTrack[]> {
  const key = `qq:${songId}`
  const cached = readCache(qqSimilarCache, key)
  if (cached) return cached
  const j = await qqCall({
    req: {
      module: 'music.recommend.TrackRelationServer',
      method: 'GetSimilarSongs',
      param: { songid: songId },
    },
  })
  const items = parseQqSimilar(j)
  writeCache(qqSimilarCache, key, items)
  return items
}

/** 网易云相似歌曲（simiSong） */
export async function fetchWySimilarById(songId: number): Promise<ExternalTrack[]> {
  const key = `wy:${songId}`
  const cached = readCache(wySimilarCache, key)
  if (cached) return cached
  const j = await fetchJson(
    `${WY_SIMI_ENDPOINT}?songid=${songId}&limit=10&offset=0`,
    { 'User-Agent': USER_AGENT, Referer: 'https://music.163.com/' },
  )
  const items = parseWySimilar(j)
  writeCache(wySimilarCache, key, items)
  return items
}

/** 解析歌曲对应的 QQ 数字 songid：tx 源优先用已存的 songId，其次 songmid 详情，最后搜索匹配 */
export async function resolveQqSongId(seed: ExternalSeed): Promise<number | null> {
  const mi = seed.mi
  if (mi.source === 'tx') {
    const direct = asNumber(mi.songId)
    if (direct && direct > 0) return direct
    if (mi.songmid) {
      const j = await qqCall({
        a: {
          module: 'music.pf_song_detail_svr',
          method: 'get_song_detail_yqq',
          param: { song_mid: mi.songmid },
        },
      })
      const root = asRecord(j)
      const data = asRecord(asRecord(root?.a)?.data)
      const info = asRecord(data?.track_info)
      const id = asNumber(info?.id)
      if (id && id > 0) return id
    }
  }
  const query = [mi.name, splitSinger(mi.singer)[0] ?? ''].filter(Boolean).join(' ').trim()
  if (!query) return null
  const j = await qqCall({
    a: {
      module: 'music.adaptor.SearchAdaptor',
      method: 'do_search_v2',
      param: { search_type: 100, page_num: 1, query, num_per_page: 5 },
    },
  })
  const items = parseQqSearchItems(j)
  const match = matchTrack(items, mi, songIdentity(mi))
  return match?.id ?? null
}

/** 解析歌曲对应的网易云 songid：wy 源直接用，其它平台 cloudsearch 搜索匹配 */
export async function resolveWySongId(seed: ExternalSeed): Promise<number | null> {
  const mi = seed.mi
  if (mi.source === 'wy') {
    const direct = asNumber(mi.songId) ?? asNumber(mi.songmid)
    if (direct && direct > 0) return direct
  }
  const query = [mi.name, splitSinger(mi.singer)[0] ?? ''].filter(Boolean).join(' ').trim()
  if (!query) return null
  const j = await fetchJson(
    `${WY_SEARCH_ENDPOINT}?s=${encodeURIComponent(query)}&type=1&limit=5&offset=0`,
    { 'User-Agent': USER_AGENT, Referer: 'https://music.163.com/' },
  )
  const items = parseWySearchSongs(j)
  const match = matchTrack(items, mi, songIdentity(mi))
  return match?.id ?? null
}

// ============ 第 4 路召回 ============

/**
 * 外部相似召回：QQ 为主、网易云为补。
 * 每个种子最多取 maxPerReason 首（同一理由在榜内上限），按种子信号分与外部排名加权打分；
 * 多个种子召回同一首歌时保留分高的（同分保留种子序靠前的）。
 */
export async function recallExternalSimilar(
  seeds: ExternalSeed[],
  allowedSources: string[],
  opts?: {
    knownIdentities?: Set<string>
    maxSeeds?: number
    maxPerReason?: number
    weight?: number
  },
): Promise<ExternalSimilarResult> {
  const maxSeeds = opts?.maxSeeds ?? EXT_SIM_MAX_SEEDS
  const maxPerReason = opts?.maxPerReason ?? EXT_SIM_MAX_PER_REASON
  const weight = opts?.weight ?? EXT_SIM_WEIGHT
  const known = opts?.knownIdentities ?? new Set<string>()
  const picked = seeds.slice(0, maxSeeds)
  const stats = { seeds: picked.length, qqSeeds: 0, wySeeds: 0, identities: 0, candidates: 0 }
  if (picked.length === 0) return { candidates: [], hints: new Map(), stats }

  // 并发抓取（最多 3 个种子同时进行），结果按种子原顺序落位保证确定性
  const results: Array<{ seed: ExternalSeed; tracks: ExternalTrack[]; from: 'qq' | 'wy' | null }> =
    new Array(picked.length)
  let cursor = 0
  const worker = async (): Promise<void> => {
    while (cursor < picked.length) {
      const idx = cursor++
      const seed = picked[idx]
      let tracks: ExternalTrack[] = []
      let from: 'qq' | 'wy' | null = null
      try {
        const qqId = await resolveQqSongId(seed)
        if (qqId) {
          tracks = await fetchQqSimilarById(qqId)
          if (tracks.length > 0) from = 'qq'
        }
        if (tracks.length === 0) {
          const wyId = await resolveWySongId(seed)
          if (wyId) {
            tracks = await fetchWySimilarById(wyId)
            if (tracks.length > 0) from = 'wy'
          }
        }
      } catch (err) {
        logger.warn(`[guess] 外部相似召回失败（${seed.mi.name}）:`, err)
      }
      results[idx] = { seed, tracks, from }
    }
  }
  await Promise.all(Array.from({ length: Math.min(3, picked.length) }, () => worker()))

  const best = new Map<string, { score: number; reason: string; seedOrder: number }>()
  results.forEach((r, seedOrder) => {
    if (!r) return
    if (r.from === 'qq') stats.qqSeeds++
    else if (r.from === 'wy') stats.wySeeds++
    if (r.tracks.length === 0) return
    const seedStrength = Math.min(8, Math.max(0.5, r.seed.score))
    const reason = `因为你常听《${r.seed.mi.name}》`
    const seenLocal = new Set<string>()
    let taken = 0
    for (let rank = 0; rank < r.tracks.length && rank < EXT_SIM_SCAN_PER_SEED; rank++) {
      if (taken >= maxPerReason) break
      const track = r.tracks[rank]
      const identity = songIdentity(track)
      if (identity === '|' || known.has(identity) || seenLocal.has(identity)) continue
      seenLocal.add(identity)
      taken++
      const rankWeight = Math.max(0.35, 0.8 - 0.03 * rank)
      const score = weight * seedStrength * rankWeight
      const cur = best.get(identity)
      if (!cur || score > cur.score || (score === cur.score && seedOrder < cur.seedOrder)) {
        best.set(identity, { score, reason, seedOrder })
      }
    }
  })
  stats.identities = best.size
  if (best.size === 0) return { candidates: [], hints: new Map(), stats }

  const identities = [...best.keys()]
  const rows = await prisma.musicInfo.findMany({
    where: { identity: { in: identities }, source: { in: allowedSources } },
    take: identities.length * 2,
  })
  const candidates: MusicInfo[] = []
  const hints = new Map<string, ExternalSimilarHint>()
  const seenUid = new Set<string>()
  for (const row of rows) {
    try {
      const mi = JSON.parse(row.data) as MusicInfo
      const uid = `${row.source}-${row.songmid}`
      if (seenUid.has(uid)) continue
      const identity = songIdentity(mi)
      const b = best.get(identity)
      if (!b) continue
      seenUid.add(uid)
      candidates.push(mi)
      if (!hints.has(identity)) {
        hints.set(identity, { score: b.score, reason: b.reason, source: 'external' })
      }
    } catch {
      // data 列解析失败的行跳过
    }
  }
  stats.candidates = candidates.length
  return { candidates, hints, stats }
}
