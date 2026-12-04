/* eslint-disable @typescript-eslint/no-explicit-any */
import crypto from 'crypto'
import { PrismaClient, Prisma } from './generated/prisma'
import { logger } from './logger'
import type { MusicInfo } from './types/music'
import { dedupeByIdentity, songIdentity } from './song-identity'

// 全进程唯一连接池：dev 热重载会重复执行模块顶层，挂到 globalThis 上复用；
// 生产/测试环境模块本身即单例。其它模块一律 import 本实例，勿再 new PrismaClient()
const globalForPrisma = globalThis as unknown as { __hollyPrisma?: PrismaClient }
export const prisma = globalForPrisma.__hollyPrisma ?? new PrismaClient()
if (process.env.NODE_ENV !== 'production') globalForPrisma.__hollyPrisma = prisma

function stableStringify(obj: any): string {
  if (obj === null || typeof obj !== 'object') return JSON.stringify(obj)
  if (Array.isArray(obj)) return '[' + obj.map(v => stableStringify(v)).join(',') + ']'
  const keys = Object.keys(obj).sort()
  return '{' + keys.map(k => JSON.stringify(k) + ':' + stableStringify(obj[k])).join(',') + '}'
}

export function computeChecksum(mi: MusicInfo) {
  const payload = {
    name: mi.name,
    singer: mi.singer,
    source: mi.source,
    songmid: mi.songmid,
    albumId: mi.albumId || null,
    albumName: mi.albumName || null,
    interval: mi.interval,
    types: mi.types || [],
    _types: mi._types || {},
    typeUrl: mi.typeUrl || {},
    img: mi.img || null,
    hash: (mi as any).hash || null,
    copyrightId: (mi as any).copyrightId || null,
    songId: (mi as any).songId || null,
    strMediaMid: (mi as any).strMediaMid || null,
    albumMid: (mi as any).albumMid || null,
    lrc: mi.lrc || null,
    lrcUrl: mi.lrcUrl || null,
    mrcUrl: mi.mrcUrl || null,
    trcUrl: mi.trcUrl || null,
  }
  const s = stableStringify(payload)
  return crypto.createHash('md5').update(s).digest('hex')
}

/**
 * 读库边界归一化。
 *
 * `MusicInfo.types` 在接口里是必填数组，但 `data` 列存的是上游原样 JSON——重建索引、
 * 批量导入（scripts/push-music-info）、老版本写入的行都可能整个缺掉这个键，于是下游
 * 任何 `mi.types.map(...)` 都会抛 TypeError（实测：/api/share 落地页 500、Subsonic
 * stream 同形）。只补这一个字段：它是唯一被无条件解引用的，其余字段各有下游按各自的
 * 可选性处理，在这里统一改写反而会把「声明必填但实际可缺」的既有形态悄悄改掉。
 */
function normalizeMusicInfo(parsed: MusicInfo): MusicInfo {
  return Array.isArray(parsed.types)
    ? parsed
    : { ...parsed, types: [] }
}

export async function getMusicInfo(source: string, songmid: string): Promise<MusicInfo | null> {
  try {
    const row = await prisma.musicInfo.findUnique({
      where: {
        source_songmid: {
          source,
          songmid,
        },
      },
    })
    if (!row || !row.data) return null
    return normalizeMusicInfo(JSON.parse(row.data))
  } catch (e) {
    console.warn('getMusicInfo error', e)
    return null
  }
}

/**
 * 解析对外 song id：`source-songmid`，source 取第一个 '-' 之前的部分。
 * kg 的存储键 FileHash 是纯 hex 不含 '-'，其他源的 songmid 也都不含 '-'，故取第一个 '-' 即可。
 * 单条与批量两条路径共用这一个口径，避免两处解析漂移。
 */
function splitSongId(id: unknown): [source: string, songmid: string] | null {
  if (!id || typeof id !== 'string') return null
  const idx = id.indexOf('-')
  if (idx <= 0 || idx === id.length - 1) return null
  return [id.slice(0, idx), id.slice(idx + 1)]
}

/**
 * 批量 id → MusicInfo。
 *
 * 列表接口一次要几十上百个 id，逐条 await getMusicInfo 就是 N+1：生产 NAS 上实测
 * 200 个 id 串行 164ms，按 source 分组发 `songmid IN (...)` 只用 9ms（6 条查询）。
 * 返回的 Map 以**传入的原 id** 为键（查的就是那格 songmid，故 `${row.source}-${row.songmid}`
 * 必然还原得出原 id），语义与 resolveMusicInfoById 一致：解析不了或库里没有的键不会出现。
 */
export async function getMusicInfoMapByIds(ids: readonly (string | null | undefined)[]): Promise<Map<string, MusicInfo>> {
  const bySource = new Map<string, Set<string>>()
  for (const id of ids) {
    const parsed = splitSongId(id)
    if (!parsed) continue
    const [source, songmid] = parsed
    const set = bySource.get(source)
    if (set) set.add(songmid)
    else bySource.set(source, new Set([songmid]))
  }

  const out = new Map<string, MusicInfo>()
  for (const [source, songmids] of bySource) {
    const rows = await prisma.musicInfo.findMany({
      where: { source, songmid: { in: [...songmids] } },
    })
    for (const row of rows) {
      if (!row.data) continue
      // 坏 JSON 与 getMusicInfo 的行为一致：当作没有，不把整张列表带崩
      try {
        out.set(`${row.source}-${row.songmid}`, normalizeMusicInfo(JSON.parse(row.data)))
      } catch (e) {
        console.warn('getMusicInfoMapByIds parse error', row.source, row.songmid, e)
      }
    }
  }
  return out
}

/**
 * 批量 id → MusicInfo **行主键**（`MusicInfo.id`）。
 *
 * 歌单加歌要把 `PlaylistEntry.musicInfoId` 填上，只需要主键，不需要整条 MusicInfo——
 * 用 getMusicInfoMapByIds 会把每行的 `data` JSON 解析出来再丢掉。分组方式与那条一样：
 * 按 source 合并成 `songmid IN (...)`，一批 300 首就是 ≤5 条查询而不是 300 条。
 * 键为传入的原 id（与 getMusicInfoMapByIds 同口径），库里没有的 id 不会出现。
 */
export async function getMusicInfoRowIdsByUids(uids: readonly string[]): Promise<Map<string, number>> {
  const bySource = new Map<string, Set<string>>()
  for (const uid of uids) {
    const parsed = splitSongId(uid)
    if (!parsed) continue
    const [source, songmid] = parsed
    const set = bySource.get(source)
    if (set) set.add(songmid)
    else bySource.set(source, new Set([songmid]))
  }

  const out = new Map<string, number>()
  for (const [source, songmids] of bySource) {
    const rows = await prisma.musicInfo.findMany({
      where: { source, songmid: { in: [...songmids] } },
      select: { id: true, songmid: true },
    })
    for (const row of rows) out.set(`${source}-${row.songmid}`, row.id)
  }
  return out
}

/**
 * 统一的 id → MusicInfo 解析入口。
 *
 * 对外 song id 统一为 `source-songmid` 复合格式（见 subsonic-search / subsonic-getstarred），
 * 其中 songmid 为存储键（kg 用 FileHash，其他源用原 songmid，见 getStorageSongmid）。
 * 本函数解析出 (source, songmid) 后走精确匹配 getMusicInfo（findUnique 复合唯一键），
 * 不做全库模糊回退，保证 id → DB 记录的映射唯一正确，避免播错歌。
 *
 * 所有接口（stream/getSong/getCoverArt/getLyrics/getStarred/playlist）都通过此入口解析 id。
 * 要一次解析几十个 id 的是列表接口，别在这里循环调用本函数——用 getMusicInfoMapByIds。
 */
export async function resolveMusicInfoById(id: string): Promise<MusicInfo | null> {
  const parsed = splitSongId(id)
  if (!parsed) return null
  const musicInfo = await getMusicInfo(parsed[0], parsed[1])
  if (!musicInfo) return musicInfo
  // 原来这里只认"酷我 + 353/空"，换个源或换个占位值就整条失效。改成按可信度触发、
  // 不限来源：interval 无效（空或短到不可能是整曲）时才找共识，合理值一律原样返回
  // —— 不去动它，才不会把现场版/剪辑版这种真实差异改错。
  const storedSec = intervalToSeconds(musicInfo.interval)
  // 353 是酷我榜单接口历史上发过的占位值，数值本身看着合理（5:53），只能按来源点名拦。
  // 但 2026-12-04 线上普查：interval=353 的 45 行全在 tx(22)/kg(10)/mg(7)/wy(6)，**kw 名下 0 行**，
  // 且这些行的 peer 也落在 349~358（《下沙》tx353/kg356/kw354，真长就是 5:53）—— 所以绝不能把
  // 这条推广到别的源，否则会把真实 353s 改错。留着的理由是榜单脚本若退回旧版会再灌进来。
  const isKwLegacyPlaceholder = musicInfo.source === 'kw' && storedSec === 353
  if (!isKwLegacyPlaceholder && storedSec !== null && storedSec >= MIN_PLAUSIBLE_SEC) return musicInfo

  const identity = songIdentity(musicInfo)
  if (!identity || identity.endsWith('|')) return { ...musicInfo, interval: '' }
  const rows = await prisma.musicInfo.findMany({
    where: {
      identity,
      source: { not: musicInfo.source },
      durationSeconds: { not: null },
    },
    select: { durationSeconds: true },
    take: 20,
  })
  const durations = rows
    .map(row => row.durationSeconds)
    .filter((value): value is number => typeof value === 'number' && value >= 120 && value <= 900 && value !== 353)
    .sort((a, b) => a - b)
  if (durations.length === 0) return { ...musicInfo, interval: '' }

  const middle = Math.floor(durations.length / 2)
  const median = durations.length % 2 === 0
    ? Math.round((durations[middle - 1] + durations[middle]) / 2)
    : durations[middle]
  logger.debug('[db] 不可信时长已用跨平台共识替换', { id, median })
  return { ...musicInfo, interval: String(median) }
}

export async function getFirstMusicInfoByAlbumId(albumId: string): Promise<MusicInfo | null> {
  try {
    const row = await prisma.musicInfo.findFirst({
      where: { albumId },
      orderBy: { id: 'asc' },
    })
    if (!row || !row.data) return null
    return normalizeMusicInfo(JSON.parse(row.data))
  } catch (e) {
    console.warn('getFirstMusicInfoByAlbumId error', e)
    return null
  }
}

/** 按传统 Subsonic getLyrics 的 artist + title 参数查找已缓存歌曲。 */
export async function getFirstMusicInfoByArtistAndTitle(artist: string, title: string): Promise<MusicInfo | null> {
  try {
    const row = await prisma.musicInfo.findFirst({
      where: {
        name: title,
        singer: artist,
      },
      orderBy: { id: 'asc' },
    })
    if (!row?.data) return null
    return normalizeMusicInfo(JSON.parse(row.data))
  } catch (error) {
    logger.warn('getFirstMusicInfoByArtistAndTitle error', error)
    return null
  }
}

/**
 * 按 albumId 查询整专辑所有歌曲（从 data 列还原原始 MusicInfo），按 id asc 排序。
 * 第一首即代表曲（与 getFirstMusicInfoByAlbumId 一致）。
 */
export async function getMusicInfoListByAlbumId(albumId: string): Promise<MusicInfo[]> {
  try {
    const rows = await prisma.musicInfo.findMany({
      where: { albumId },
      orderBy: { id: 'asc' },
    })
    const list: MusicInfo[] = []
    for (const row of rows) {
      if (!row.data) continue
      try {
        list.push(normalizeMusicInfo(JSON.parse(row.data)))
      } catch {
        // 跳过解析失败的行
      }
    }
    return list
  } catch (e) {
    console.warn('getMusicInfoListByAlbumId error', e)
    return []
  }
}

/**
 * 从 DB 随机抽取 size 首歌曲（还原为 MusicInfo）。
 * 用于 getRandomSongs 接口：从历史搜索/播放入库的曲目中随机推荐。
 * Prisma 不支持随机排序，用原生 SQL ORDER BY RANDOM()。
 * 超采一倍后按歌曲标识归并同曲多副本（跨音源/同音源多版本），再截取 size，
 * 保证随机听的列表里同一首歌只出现一次。
 */
export async function getRandomMusicInfoList(size: number, allowedSources?: string[]): Promise<MusicInfo[]> {
  try {
    const limit = Math.max(1, Math.min(size, 500))
    // 优先从推荐白名单抽取；尚未配置推荐时回退所有已入库歌曲，
    // 避免 getRandomSongs 等入口因空白名单而始终返回空列表。
    // 两种查询都按 allowedSources 过滤为启用音源，保证抽出的歌可播放。
    let rows = allowedSources && allowedSources.length > 0
      ? await prisma.$queryRaw<{ data: string | null }[]>`
          SELECT data FROM MusicInfo WHERE source IN (${Prisma.join(allowedSources)}) AND isRecommended = 1 ORDER BY RANDOM() LIMIT ${limit * 2}
        `
      : await prisma.$queryRaw<{ data: string | null }[]>`
          SELECT data FROM MusicInfo WHERE isRecommended = 1 ORDER BY RANDOM() LIMIT ${limit * 2}
        `
    if (rows.length === 0) {
      rows = allowedSources && allowedSources.length > 0
        ? await prisma.$queryRaw<{ data: string | null }[]>`
            SELECT data FROM MusicInfo WHERE source IN (${Prisma.join(allowedSources)}) ORDER BY RANDOM() LIMIT ${limit * 2}
          `
        : await prisma.$queryRaw<{ data: string | null }[]>`
            SELECT data FROM MusicInfo ORDER BY RANDOM() LIMIT ${limit * 2}
          `
    }
    const list: MusicInfo[] = []
    for (const row of rows) {
      if (!row.data) continue
      try {
        list.push(normalizeMusicInfo(JSON.parse(row.data)))
      } catch {
        // 跳过解析失败的行
      }
    }
    return dedupeByIdentity(list, s => s).slice(0, limit)
  } catch (e) {
    console.warn('getRandomMusicInfoList error', e)
    return []
  }
}

/**
 * 推荐歌曲精简视图（用于管理后台列表展示，直接查反范式列，不解析 data JSON）。
 */
export interface RecommendedSongView {
  uid: string
  source: string
  name: string | null
  singer: string | null
  img: string | null
  albumName: string | null
  updatedAt: Date
}

/**
 * 列出推荐白名单中的歌曲（分页，按 updatedAt 倒序）。
 */
export async function listRecommendedMusicInfo(
  page = 1,
  limit = 50,
  opts?: { keyword?: string; sortBy?: 'updatedAt' | 'name' | 'singer'; sortOrder?: 'asc' | 'desc' },
): Promise<{ list: RecommendedSongView[]; total: number }> {
  try {
    const take = Math.max(1, Math.min(limit, 200))
    const skip = Math.max(0, page - 1) * take
    const keyword = opts?.keyword?.trim()
    const where = {
      isRecommended: true,
      ...(keyword
        ? { OR: [{ name: { contains: keyword } }, { singer: { contains: keyword } }] }
        : {}),
    }
    const sortBy = opts?.sortBy ?? 'updatedAt'
    const sortOrder = opts?.sortOrder === 'asc' ? 'asc' : 'desc'
    const [rows, total] = await Promise.all([
      prisma.musicInfo.findMany({
        where,
        orderBy: { [sortBy]: sortOrder } as Prisma.MusicInfoOrderByWithRelationInput,
        skip,
        take,
        select: {
          source: true,
          songmid: true,
          name: true,
          singer: true,
          img: true,
          albumName: true,
          updatedAt: true,
        },
      }),
      prisma.musicInfo.count({ where }),
    ])
    const list: RecommendedSongView[] = rows.map(r => ({
      uid: `${r.source}-${r.songmid}`,
      source: r.source,
      name: r.name,
      singer: r.singer,
      img: r.img,
      albumName: r.albumName,
      updatedAt: r.updatedAt,
    }))
    return { list, total }
  } catch (e) {
    console.warn('listRecommendedMusicInfo error', e)
    return { list: [], total: 0 }
  }
}

/**
 * 解析对外 uid（`source-{存储songmid}`）为 (source, songmid)。
 * 与 resolveMusicInfoById 一致：取第一个 '-' 分隔，保证 kg 的 FileHash（纯 hex）正确解析。
 */
function parseUid(uid: string): { source: string; songmid: string } | null {
  if (!uid || !uid.includes('-')) return null
  const idx = uid.indexOf('-')
  const source = uid.substring(0, idx)
  const songmid = uid.substring(idx + 1)
  if (!source || !songmid) return null
  return { source, songmid }
}

/**
 * 设置单首歌曲的推荐状态。记录不存在返回 updated: 0。
 */
export async function setRecommendedStatus(uid: string, value: boolean): Promise<{ updated: number }> {
  const parsed = parseUid(uid)
  if (!parsed) return { updated: 0 }
  try {
    await prisma.musicInfo.update({
      where: { source_songmid: { source: parsed.source, songmid: parsed.songmid } },
      data: { isRecommended: value },
    })
    return { updated: 1 }
  } catch (e) {
    // Prisma P2025: 记录不存在（update 的 where 未命中）
    console.warn('setRecommendedStatus error', e)
    return { updated: 0 }
  }
}

/**
 * 批量设置推荐状态。返回成功更新的数量。
 *
 * 原实现 Promise.all 逐条 update：全选上百首时会同时发起上百条写事务，
 * 在 SQLite 上表现为写锁竞争（P2034 / timeout），成功条数还会随机掉。
 * 现改为分块 updateMany，并发度固定为 1；未命中的 uid 天然不计入 count，
 * 与单条版 P2025 记 0 的口径一致。
 */
const RECOMMENDED_BATCH_CHUNK = 200

export async function setRecommendedBatch(uids: string[], value: boolean): Promise<{ updated: number }> {
  if (!Array.isArray(uids) || uids.length === 0) return { updated: 0 }
  const pairs = uids.map(u => parseUid(u)).filter((p): p is { source: string; songmid: string } => p !== null)
  if (pairs.length === 0) return { updated: 0 }
  let updated = 0
  try {
    for (let i = 0; i < pairs.length; i += RECOMMENDED_BATCH_CHUNK) {
      const res = await prisma.musicInfo.updateMany({
        where: { OR: pairs.slice(i, i + RECOMMENDED_BATCH_CHUNK).map(p => ({ source: p.source, songmid: p.songmid })) },
        data: { isRecommended: value },
      })
      updated += res.count
    }
  } catch (e) {
    // 部分批次已生效时保留已计数结果，仅告警不抛给调用方
    console.warn('setRecommendedBatch error', e)
  }
  return { updated }
}

/**
 * 清空全部推荐（一条 SQL，不先查 uid）。返回取消的条数。
 */
export async function clearAllRecommended(): Promise<{ updated: number }> {
  const result = await prisma.musicInfo.updateMany({
    where: { isRecommended: true },
    data: { isRecommended: false },
  })
  return { updated: result.count }
}

/**
 * 计算用于 DB 查询/对外 id 的 songmid（存储键）。
 *
 * 关键设计：分离"原始数据"与"查询键"。
 * - `data` 列存原始 musicInfo（songmid 保持各音源原值，如 kg 的 Audioid），
 *   播放时从 data 列拉起原始数据，保证外部脚本拿到正确的结构。
 * - `songmid` 列（复合唯一键的一部分、对外 id 的一部分）存"存储键"：
 *   kg 源的 Audioid 不唯一（同一首歌多个版本 Audioid 相同但 FileHash 不同），
 *   故 kg 用 FileHash 作存储键以保证 (source, songmid) 真正唯一；
 *   其他源的原始 songmid 已唯一，直接用。
 *
 * 这样对外 id = `source-{存储songmid}`，resolveMusicInfoById 解析后用 (source, 存储songmid)
 * 精确命中 DB 行，再从 data 列读出原始 musicInfo。
 */
function getStorageSongmid(mi: MusicInfo): string {
  if (mi.source === 'kg') {
    // kg 优先用 FileHash（唯一），回退到原 songmid
    const hash = (mi as any).hash
    if (hash) return String(hash)
  }
  return String(mi.songmid)
}

/**
 * 计算对外 id 用的 songmid（存储键）。
 * 供 search/getStarred 等输出 song id 时使用，保证 id 与 DB 的 songmid 列一致，
 * 使 resolveMusicInfoById 能精确命中。
 */
export function getStorageSongmidForMusicInfo(mi: MusicInfo): string {
  return getStorageSongmid(mi)
}

type MusicInfoWriteClient = Pick<PrismaClient, 'musicInfo'>
type UpsertMusicInfoAction = { action: 'insert' | 'update' | 'noop' }

function isUniqueConstraintError(error: unknown): boolean {
  return Boolean(
    error
    && typeof error === 'object'
    && 'code' in error
    && (error as { code?: string }).code === 'P2002'
  )
}

/**
 * 这一格到底有没有值。空数组 / 空对象 / 空串都算没有：
 * 搜索映射常带 `types: []`、`typeUrl: {}`、`img: null`，它们不是"上游说这歌没封面"，
 * 只是那条路径压根没取这个字段。
 */
function hasValue(v: unknown): boolean {
  if (v === null || v === undefined) return false
  if (typeof v === 'string') return v.trim() !== ''
  if (Array.isArray(v)) return v.length > 0
  if (typeof v === 'object') return Object.keys(v as object).length > 0
  return true
}

/**
 * 用新载荷补旧行，只补不减。
 *
 * 为什么必须这样：`MusicInfo` 的入库路径不止一条（搜索 / 发现页榜单 / 歌单导入 / 专辑逐首），
 * 每条路径从上游拿到的字段完整度不同 —— 例如 music-core 的搜索映射把 `img` 恒写成 null，
 * 而发现页那份是带封面 URL 的。update 分支原先整行覆盖，于是"搜一次就把更完整的那行改薄"，
 * 实测一次批量搜索就弄丢 106 行封面、38 行 mrcUrl（逐字地址）。
 * 真要有值的变更，新载荷必然带着新值，不会被这条规则挡下来；
 * 代价是**再也没法通过 upsert 主动清空某个字段**（真要清只能直接改库）。
 */
export function mergeMusicInfoPreserving(existing: MusicInfo, incoming: MusicInfo): MusicInfo {
  const src = existing as unknown as Record<string, unknown>
  const out: Record<string, unknown> = { ...(incoming as unknown as Record<string, unknown>) }
  for (const key of Object.keys(src)) {
    if (!hasValue(out[key])) out[key] = src[key]
  }
  return out as unknown as MusicInfo
}

function parseStoredMusicInfo(data: string | null | undefined): MusicInfo | null {
  if (!data) return null
  try {
    const parsed = JSON.parse(data)
    return parsed && typeof parsed === 'object' ? parsed as MusicInfo : null
  } catch {
    return null
  }
}

/**
 * `interval` 在各入库路径写法不一：搜索/发现页给 `mm:ss`（或 `h:mm:ss`），
 * Subsonic 与部分链服务给纯秒数。只按 `Number()` 解的话 `mm:ss` 恒为 NaN，
 * `durationSeconds` 列就整源为空 —— 专辑匹配、换源、批量解析里的
 * durationMatches 全都在用这一列判"是不是同一版本"。
 */
export function intervalToSeconds(interval: unknown): number | null {
  if (interval == null || interval === '') return null
  const s = String(interval).trim()
  if (/^\d+(?:\.\d+)?$/.test(s)) return Number(s)
  const parts = s.split(':')
  if (parts.length < 2 || parts.length > 3 || parts.some(p => !/^\d{1,2}$/.test(p))) return null
  const [h, m, sec = 0] = parts.length === 3 ? parts.map(Number) : [0, ...parts.map(Number)]
  const total = h * 3600 + m * 60 + Number(sec)
  return Number.isFinite(total) && total > 0 ? total : null
}

// ============================================================================
// interval 可信度闸门（写侧）
//
// 上游给时长会撒常量：实测酷我热歌榜（kbangserver.kuwo.cn/ksong.s?id=16）一次 100 条里
// 51 条 duration="358"，《如愿》《黄昏》这种 4 分半的歌全标 358；另有 29/21/16/58 这类
// 散值。tx/kg/wy/mg 也零星出现 358（22/14/6/5 行），说明是若干后端共用同一坏字段，
// 不是某家独有 —— 所以按"具体数值白名单"补不动，只能按可信度判。
// 判据用同 identity 的其它平台声明做共识（identity 不含时长/songmid，可安全当同曲键）。
// ============================================================================

/** 短于此不可能是整曲（试听、铃声、解析错位都落在这以下） */
const MIN_PLAUSIBLE_SEC = 60
/** 参与共识的声明取值范围：区间外的值既不当证据，也不被当成候选 */
const PEER_MIN_SEC = 60
const PEER_MAX_SEC = 1800
/** 与共识差这么多才算脏值；差得少视为版本差异（现场版/剪辑版/淡出长度不同） */
const CONSENSUS_OVERRIDE_GAP_SEC = 60
/** 彼此相差在该容差内的声明算同一个值 */
const CONSENSUS_CLUSTER_SEC = 4
/** 至少几个不同平台声明同一值才算共识（单点不足以推翻自己的值） */
const CONSENSUS_MIN_SOURCES = 2
/** 同一 identity 最多取多少行做共识样本 */
const PEER_SAMPLE_LIMIT = 60

type PeerDuration = { source: string; durationSeconds: number }

/**
 * 从其它平台的声明里取共识秒数：以每个观测值为簇心，数"有多少个不同平台落在 ±4s 内"，
 * 取平台数最多的簇；不足 CONSENSUS_MIN_SOURCES 个平台则返回 null（无从对照）。
 * 刻意不按平台预先压扁成一个值 —— 同一平台常存着多个版本（实测《曹操 (Live)》同一
 * identity 下有 528/135/105 三伙），先 min() 或先取首条会让少数派冒充多数派。
 */
export function consensusSeconds(peers: PeerDuration[]): number | null {
  const sane = peers.filter(peer =>
    typeof peer.durationSeconds === 'number' && Number.isFinite(peer.durationSeconds) &&
    peer.durationSeconds >= PEER_MIN_SEC && peer.durationSeconds <= PEER_MAX_SEC
  )
  let bestSources = 0
  let bestSum = 0
  let bestCount = 0
  for (const center of new Set(sane.map(peer => peer.durationSeconds))) {
    const cluster = sane.filter(peer => Math.abs(peer.durationSeconds - center) <= CONSENSUS_CLUSTER_SEC)
    const sources = new Set(cluster.map(peer => peer.source)).size
    if (sources > bestSources) {
      bestSources = sources
      bestSum = cluster.reduce((sum, peer) => sum + peer.durationSeconds, 0)
      bestCount = cluster.length
    }
  }
  if (bestSources < CONSENSUS_MIN_SOURCES || bestCount === 0) return null
  return Math.round(bestSum / bestCount)
}

/**
 * 一条 interval 该按多少秒入库；返回 null 表示"明显不合理且无从对照"，应当写空。
 * 纯函数，便于把判据单独测清楚。
 *
 * `measuredSec` 是库里已按文件头实测过的时长（`intervalSource === 'file'`）。
 * 拿不到跨平台共识时它顶上来：零 peer 的歌（实测 1088 行）只有文件自己知道真实长度，
 * 不认它就等于"每下载一次、下次搜索又被上游脏值冲掉"。
 */
export function credibleIntervalSec(
  rawInterval: unknown,
  peers: PeerDuration[],
  measuredSec: number | null = null,
): number | null {
  const parsed = intervalToSeconds(rawInterval)
  const consensus = consensusSeconds(peers)
  if (consensus !== null) {
    if (parsed === null || parsed < MIN_PLAUSIBLE_SEC) return consensus
    if (Math.abs(parsed - consensus) > CONSENSUS_OVERRIDE_GAP_SEC) return consensus
    return parsed
  }
  if (measuredSec !== null && Number.isFinite(measuredSec)) {
    if (parsed === null) return measuredSec
    if (Math.abs(parsed - measuredSec) > CONSENSUS_OVERRIDE_GAP_SEC) return measuredSec
    return parsed
  }
  // 无从对照：只否掉明显不合理的值，别拿"我没证据"当"它错了"
  return parsed !== null && parsed < MIN_PLAUSIBLE_SEC ? null : parsed
}

/** identity → 该平台组内各源的声明秒数 */
type PeerIndex = Map<string, PeerDuration[]>

function identityKey(mi: MusicInfo): string {
  const identity = songIdentity(mi)
  // 歌名或歌手缺失时 identity 退化成 "|…"，这种键谁都能撞上，不参与对照
  return identity && !identity.endsWith('|') ? identity : ''
}

/** 一次性把本批所有 identity 的peer声明捞回来，避免逐首查（N+1） */
async function loadPeerIndex(
  client: MusicInfoWriteClient,
  musicInfos: MusicInfo[],
): Promise<PeerIndex> {
  const identities = [...new Set(musicInfos.map(identityKey).filter(Boolean))]
  const index: PeerIndex = new Map()
  if (identities.length === 0) return index
  const rows = await client.musicInfo.findMany({
    where: {
      identity: { in: identities },
      durationSeconds: { gte: PEER_MIN_SEC, lte: PEER_MAX_SEC },
    },
    select: { identity: true, source: true, durationSeconds: true },
    take: identities.length * PEER_SAMPLE_LIMIT,
  }) ?? []
  for (const row of rows) {
    if (!row.identity || typeof row.durationSeconds !== 'number') continue
    const list = index.get(row.identity) ?? []
    list.push({ source: row.source, durationSeconds: row.durationSeconds })
    index.set(row.identity, list)
  }
  return index
}

/** 把已定稿的秒数记回索引，让同一批里靠后的条目能用上靠前条目的声明 */
function rememberDuration(index: PeerIndex, mi: MusicInfo): void {
  const identity = identityKey(mi)
  if (!identity) return
  const sec = intervalToSeconds(mi.interval)
  if (sec === null || sec < PEER_MIN_SEC || sec > PEER_MAX_SEC) return
  const list = index.get(identity) ?? []
  if (list.some(item => item.source === mi.source)) return
  list.push({ source: mi.source, durationSeconds: sec })
  index.set(identity, list)
}

/** 值没变时保留原写法（"3:00" 不会被改写成 "180"，免得 checksum 整批漂移白写一遍） */
function applyCredibleInterval(mi: MusicInfo, index: PeerIndex, stored?: MusicInfo | null): MusicInfo {
  const identity = identityKey(mi)
  if (!identity) return mi
  const peers = (index.get(identity) ?? []).filter(peer => peer.source !== mi.source)
  const measured = stored?.intervalSource === 'file' ? intervalToSeconds(stored.interval) : null
  const corrected = credibleIntervalSec(mi.interval, peers, measured)
  const parsed = intervalToSeconds(mi.interval)
  if (corrected === parsed) return mi
  if (corrected === null) {
    logger.debug('[db] interval 明显不合理且无跨平台共识，按未知入库', {
      source: mi.source, songmid: mi.songmid, raw: mi.interval,
    })
    return { ...mi, interval: '' }
  }
  logger.debug('[db] interval 与可信基准不符，按基准入库', {
    source: mi.source, songmid: mi.songmid, raw: mi.interval, corrected,
    basis: measured !== null && consensusSeconds(peers) === null ? 'file' : 'peer-consensus',
  })
  return { ...mi, interval: String(corrected) }
}

/**
 * 入库时用文件头实测时长回填 MusicInfo（`ingestFromCache` 调用）。
 *
 * 为什么必须回写：`findLibrarySong` 的 ±4s 与整曲闸门都读 MusicInfo.interval。库里躺着
 * 完整文件却因上游脏值/空值对不上，这类歌会永远每次联网（实测零 peer 的置空行有 1088 条）。
 * 只在确有出入（>60s 或原本无效）时才写，避免每下载一次就抖一次 checksum。
 */
export async function backfillMeasuredDuration(
  source: string,
  songmid: string,
  measuredSec: number,
): Promise<boolean> {
  const sec = Math.round(measuredSec)
  if (!Number.isFinite(sec) || sec < MIN_PLAUSIBLE_SEC) return false
  try {
    const row = await prisma.musicInfo.findUnique({
      where: { source_songmid: { source, songmid } },
      select: { data: true },
    })
    const stored = parseStoredMusicInfo(row?.data)
    if (!stored) return false
    const current = intervalToSeconds(stored.interval)
    if (current !== null && Math.abs(current - sec) <= CONSENSUS_OVERRIDE_GAP_SEC && stored.intervalSource === 'file') {
      return false
    }
    if (current !== null && Math.abs(current - sec) <= CONSENSUS_OVERRIDE_GAP_SEC) {
      // 数值本来就对，只补来源标记，让闸门以后优先信它
      const tagged = { ...stored, intervalSource: 'file' as const }
      await prisma.musicInfo.update({
        where: { source_songmid: { source, songmid } },
        data: { data: JSON.stringify(tagged) },
      })
      return true
    }
    const next = { ...stored, interval: String(sec), intervalSource: 'file' as const }
    await prisma.musicInfo.update({
      where: { source_songmid: { source, songmid } },
      data: {
        data: JSON.stringify(next),
        durationSeconds: sec,
        checksum: computeChecksum(next as MusicInfo),
      },
    })
    logger.info(`[db] 文件头实测时长已回填: ${source}-${songmid} ${current ?? '无'}s -> ${sec}s`)
    return true
  } catch (e) {
    logger.error('[db] backfillMeasuredDuration 失败:', e)
    return false
  }
}

async function upsertMusicInfoWithClient(
  client: MusicInfoWriteClient,
  rawInput: MusicInfo,
  peerIndex?: Map<string, PeerDuration[]>,
): Promise<UpsertMusicInfoAction> {
  const index = peerIndex ?? await loadPeerIndex(client, [rawInput])
  // 存储键：kg 用 FileHash，其他源用原 songmid（详见 getStorageSongmid）
  const storageSongmid = getStorageSongmid(rawInput)

  let existing = await client.musicInfo.findUnique({
      where: {
        source_songmid: {
          source: rawInput.source,
          songmid: storageSongmid,
        },
      },
      select: {
        checksum: true,
        // update 分支要拿旧行的 data 做"只补不减"的合并（见 mergeMusicInfoPreserving）
        data: true,
      },
    })

  // 先取回库里那一行，可信度判定才能用上"已按文件头实测过"的标记（见 applyCredibleInterval）
  let stored = parseStoredMusicInfo(existing?.data)
  const mi = applyCredibleInterval(rawInput, index, stored)
  const checksum = computeChecksum(mi)
  const dataJson = JSON.stringify(mi)

  if (!existing) {
    const durationSeconds = intervalToSeconds(mi.interval)

    try {
      await client.musicInfo.create({
        data: {
          source: mi.source,
          songmid: storageSongmid,
          data: dataJson,
          checksum,
          // 同款歌分组键，供换源按组查本地副本
          identity: songIdentity(mi),
          // denormalized/searchable fields
          name: mi.name || null,
          singer: mi.singer || null,
          albumId: mi.albumId != null ? String(mi.albumId) : null,
          albumName: mi.albumName || null,
          img: (mi as any).img || null,
          durationSeconds,

          // source-specific identifiers
          songId: (mi as any).songId != null ? String((mi as any).songId) : null,
          albumMid: (mi as any).albumMid != null ? String((mi as any).albumMid) : null,
          strMediaMid: (mi as any).strMediaMid != null ? String((mi as any).strMediaMid) : null,
          hash: (mi as any).hash || null,
          copyrightId: (mi as any).copyrightId != null ? String((mi as any).copyrightId) : null,

          // structured JSON stored as text for SQLite
          typesJson: JSON.stringify(mi.types || []),
          typesMapJson: JSON.stringify(mi._types || {}),
          typeUrlJson: JSON.stringify(mi.typeUrl || {}),

          // lyrics / resource urls
          lrc: (mi as any).lrc || null,
          lrcUrl: (mi as any).lrcUrl || null,
          mrcUrl: (mi as any).mrcUrl || null,
          trcUrl: (mi as any).trcUrl || null,
        },
      })
      return { action: 'insert' }
    } catch (error) {
      // findUnique 与 create 之间，另一条请求可能已插入同一首歌。
      // P2002 不是业务失败，重新读取后按正常 checksum 逻辑处理即可。
      if (!isUniqueConstraintError(error)) throw error
      existing = await client.musicInfo.findUnique({
        where: {
          source_songmid: {
            source: mi.source,
            songmid: storageSongmid,
          },
        },
        select: {
          checksum: true,
          data: true,
        },
      })
      if (!existing) throw error
      stored = parseStoredMusicInfo(existing.data)
    }
  }

  if (existing.checksum === checksum) {
    return { action: 'noop' }
  }

  // 新载荷可能只是比库里缺字段（不同入库路径的完整度不一样），整行覆盖会把更完整的那行改薄，
  // 所以先只补不减地合并；合并结果再过一次可信度判定（幂等），让"库里已实测"的证据也能生效；
  // 与库里一致就当 noop，避免每次搜索都白写一遍。
  stored = parseStoredMusicInfo(existing.data)
  const merged = applyCredibleInterval(
    stored ? mergeMusicInfoPreserving(stored, mi) : mi,
    index,
    stored,
  )
  if (stored && computeChecksum(merged) === existing.checksum) {
    return { action: 'noop' }
  }
  const mergedJson = JSON.stringify(merged)

  const durationSeconds = intervalToSeconds(merged.interval)

  await client.musicInfo.update({
      where: {
        source_songmid: {
          source: mi.source,
          songmid: storageSongmid,
        },
      },
      data: {
        data: mergedJson,
        checksum: computeChecksum(merged),
        // 上游改名/换歌手时重算，行会自然迁移到正确的同款歌组
        identity: songIdentity(merged),
        // update denormalized/searchable fields as above
        name: merged.name || null,
        singer: merged.singer || null,
        albumId: merged.albumId != null ? String(merged.albumId) : null,
        albumName: merged.albumName || null,
        img: (merged as any).img || null,
        durationSeconds,

        songId: (merged as any).songId != null ? String((merged as any).songId) : null,
        albumMid: (merged as any).albumMid != null ? String((merged as any).albumMid) : null,
        strMediaMid: (merged as any).strMediaMid != null ? String((merged as any).strMediaMid) : null,
        hash: (merged as any).hash || null,
        copyrightId: (merged as any).copyrightId != null ? String((merged as any).copyrightId) : null,

        typesJson: JSON.stringify(merged.types || []),
        typesMapJson: JSON.stringify(merged._types || {}),
        typeUrlJson: JSON.stringify(merged.typeUrl || {}),

        lrc: (merged as any).lrc || null,
        lrcUrl: (merged as any).lrcUrl || null,
        mrcUrl: (merged as any).mrcUrl || null,
        trcUrl: (merged as any).trcUrl || null,
      },
  })
  return { action: 'update' }
}

export async function upsertMusicInfo(mi: MusicInfo): Promise<UpsertMusicInfoAction> {
  try {
    return await upsertMusicInfoWithClient(prisma, mi)
  } catch (e) {
    logger.error('upsertMusicInfo error', e)
    return { action: 'noop' }
  }
}

/**
 * 将一批歌曲作为同一个 SQLite 事务入库，避免每首歌曲各自提交造成大量磁盘同步与写锁竞争。
 * 任一写入失败会回滚整批，由调用方决定是否降级继续返回业务数据。
 */
export async function upsertMusicInfosInTransaction(musicInfos: MusicInfo[]): Promise<UpsertMusicInfoAction[]> {
  if (musicInfos.length === 0) return []
  return prisma.$transaction(async tx => {
    // 一次取回本批全部 identity 的跨平台声明，逐条按可信度校正后再写（避免 N+1 查询）
    const peerIndex = await loadPeerIndex(tx, musicInfos)
    const normalized = musicInfos.map(musicInfo => {
      const corrected = applyCredibleInterval(musicInfo, peerIndex)
      rememberDuration(peerIndex, corrected)
      return corrected
    })
    const actions: UpsertMusicInfoAction[] = []
    for (const musicInfo of normalized) {
      actions.push(await upsertMusicInfoWithClient(tx, musicInfo, peerIndex))
    }
    return actions
  }, { maxWait: 10_000, timeout: 30_000 })
}

const dbAPI = {
  getMusicInfo,
  getFirstMusicInfoByAlbumId,
  getFirstMusicInfoByArtistAndTitle,
  getMusicInfoListByAlbumId,
  getRandomMusicInfoList,
  upsertMusicInfo,
  upsertMusicInfosInTransaction,
  resolveMusicInfoById,
  listRecommendedMusicInfo,
  setRecommendedStatus,
  setRecommendedBatch,
}

export default dbAPI
