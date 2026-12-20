/**
 * 歌曲标签（SongTag）接入层（猜你喜欢 v3 曲风画像数据底座）
 *
 * 标签由离线批量任务按单曲 identity 写入 SongTag 表，tagsJson 规范格式：
 *   {"genre":[["流行",0.7],["R&B",0.3]],"language":"国语","era":"2000s","mood":[["伤感",0.6],["抒情",0.4]]}
 *
 * 本模块提供：
 *   1. parseTagsJson      解析与容错（枚举校验、数量截断、兜底占位识别）
 *   2. confidenceWeight   置信度权重：<0.3 不计、0.3~0.7 线性升权、≥0.7 满权重
 *   3. buildTagProfile    用户曲风画像：已知歌信号分 × 置信度权重 × 标签权重 → 各类别归一化 share
 *   4. getTagIndex        全量倒排索引 tag → identity[]（进程级 TTL 缓存，避免每次请求扫 10 万行）
 *   5. describeTagReason  推荐理由文案：只用聚合后的宽泛类别，不展示低置信细标签
 *
 * 设计约束：SongTag 表可能为空（尚未批量打标 / 测试环境）——所有读取都容错返回空，
 * 调用方（guess-service）据此退化回 v2 的歌手 + 专辑画像，不抛错、不影响既有行为。
 */
import { prisma } from '@/lib/db'
import { logger } from '@/lib/logger'

// ============ 标签体系枚举（与离线打标提示词 / 校验规则保持一致） ============

export const GENRES = [
  '流行', '摇滚', '民谣', '说唱', '电子', '舞曲', 'R&B', '爵士', '古典', '古风', '民乐',
  '金属', '朋克', '乡村', '蓝调', '灵魂乐', '放克', '雷鬼', '拉丁', '原声OST', '纯音乐', '儿童', '其他',
] as const
export const LANGUAGES = ['国语', '粤语', '闽南语', '英语', '日语', '韩语', '纯音乐', '其他'] as const
export const ERAS = ['1980前', '1980s', '1990s', '2000s', '2010s', '2020s', '未知'] as const
export const MOODS = [
  '欢快', '抒情', '伤感', '治愈', '燃', '甜蜜', '怀旧', '平静', '忧郁', '励志', '激烈', '黑暗',
] as const

const GENRE_SET = new Set<string>(GENRES)
const LANGUAGE_SET = new Set<string>(LANGUAGES)
const ERA_SET = new Set<string>(ERAS)
const MOOD_SET = new Set<string>(MOODS)

export type TagKind = 'genre' | 'language' | 'era' | 'mood'

export interface TagWeight {
  tag: string
  weight: number
}

/** 解析后的歌曲标签（已做枚举校验与数量截断） */
export interface ParsedSongTag {
  genre: TagWeight[]
  language: string
  era: string
  mood: TagWeight[]
  /** 「模型不认识」兜底占位：曲风只有"其他"、语种"其他"、年代"未知"——不参与画像 */
  unknown: boolean
}

// ============ 解析与容错 ============

function toWeightList(raw: unknown, allowed: Set<string>, maxCount: number, fallback: TagWeight[]): TagWeight[] {
  if (!Array.isArray(raw)) return fallback
  const out: TagWeight[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    let tag: unknown
    let weight: unknown = 1
    if (Array.isArray(item)) {
      tag = item[0]
      weight = item[1]
    } else if (item && typeof item === 'object') {
      tag = (item as Record<string, unknown>).tag
      weight = (item as Record<string, unknown>).weight
    } else {
      continue
    }
    if (typeof tag !== 'string' || !allowed.has(tag) || seen.has(tag)) continue
    const w = typeof weight === 'number' && Number.isFinite(weight) ? Math.min(1, Math.max(0, weight)) : 1
    seen.add(tag)
    out.push({ tag, weight: w })
    if (out.length >= maxCount) break
  }
  return out.length > 0 ? out : fallback
}

/** 解析 tagsJson；坏 JSON / 非对象返回 null */
export function parseTagsJson(tagsJson: string): ParsedSongTag | null {
  let raw: unknown
  try {
    raw = JSON.parse(tagsJson)
  } catch {
    return null
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  const genre = toWeightList(obj.genre, GENRE_SET, 3, [{ tag: '其他', weight: 1 }])
  const mood = toWeightList(obj.mood, MOOD_SET, 2, [{ tag: '平静', weight: 0.5 }])
  const language = typeof obj.language === 'string' && LANGUAGE_SET.has(obj.language) ? obj.language : '其他'
  const era = typeof obj.era === 'string' && ERA_SET.has(obj.era) ? obj.era : '未知'
  const unknown = genre.every(g => g.tag === '其他') && language === '其他' && era === '未知'
  return { genre, language, era, mood, unknown }
}

// ============ 置信度权重 ============

/**
 * 置信度 → 画像权重：<0.3 视为不可信不计入；0.3~0.7 线性升权；≥0.7 满权重。
 * 线上抽检：高置信（≥0.7）偶有误标、中置信（0.4~0.6）噪声更多，因此不按硬阈值一刀切，
 * 而是按置信度加权参与画像；推荐理由只展示聚合后的宽泛类别（见 describeTagReason）。
 */
export function confidenceWeight(c: number): number {
  if (!Number.isFinite(c) || c < 0.3) return 0
  if (c >= 0.7) return 1
  return (c - 0.3) / 0.4
}

// ============ 用户曲风画像 ============

/** 已知歌的标签信号（score = 播放/收藏/歌单信号分，与歌手画像同源） */
export interface TaggedSignal {
  identity: string
  score: number
  tag: ParsedSongTag
  confidence: number
}

/** 画像：每类标签 → 归一化 share（同一类别内合计为 1） */
export interface TagProfile {
  genre: Map<string, number>
  language: Map<string, number>
  era: Map<string, number>
  mood: Map<string, number>
}

const TAG_KINDS: TagKind[] = ['genre', 'language', 'era', 'mood']

function normalize(raw: Map<string, number>): Map<string, number> {
  let sum = 0
  for (const v of raw.values()) sum += v
  const out = new Map<string, number>()
  if (sum <= 0) return out
  for (const [k, v] of raw) if (v > 0) out.set(k, v / sum)
  return out
}

/**
 * 聚合用户曲风画像：每首已知歌的 signal score × confidenceWeight × 标签权重，
 * 累加进对应类别后归一化为 share。兜底占位（unknown）、"其他/未知" 与低置信歌跳过。
 */
export function buildTagProfile(signals: TaggedSignal[]): TagProfile {
  const raw: Record<TagKind, Map<string, number>> = {
    genre: new Map(),
    language: new Map(),
    era: new Map(),
    mood: new Map(),
  }
  const add = (kind: TagKind, tag: string, value: number) => {
    if (!tag || tag === '其他' || tag === '未知' || value <= 0) return
    raw[kind].set(tag, (raw[kind].get(tag) ?? 0) + value)
  }
  for (const s of signals) {
    const cw = confidenceWeight(s.confidence)
    if (cw <= 0 || s.tag.unknown || s.score <= 0) continue
    const base = s.score * cw
    for (const g of s.tag.genre) add('genre', g.tag, base * g.weight)
    add('language', s.tag.language, base)
    add('era', s.tag.era, base)
    for (const m of s.tag.mood) add('mood', m.tag, base * m.weight)
  }
  return {
    genre: normalize(raw.genre),
    language: normalize(raw.language),
    era: normalize(raw.era),
    mood: normalize(raw.mood),
  }
}

/** 取某类别下 share ≥ minShare 的 Top N 标签（排除 其他/未知，同分按字典序保证确定性） */
export function topTagShares(
  map: Map<string, number>,
  limit: number,
  minShare: number,
): Array<{ tag: string; share: number }> {
  return [...map.entries()]
    .filter(([tag, share]) => share >= minShare && tag !== '其他' && tag !== '未知')
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .slice(0, limit)
    .map(([tag, share]) => ({ tag, share }))
}

// ============ 推荐理由文案 ============

const LANGUAGE_LABEL: Record<string, string> = {
  国语: '华语',
  粤语: '粤语',
  闽南语: '闽南语',
  英语: '欧美',
  日语: '日语',
  韩语: '韩语',
  纯音乐: '纯音乐',
  其他: '',
}

const ERA_LABEL: Record<string, string> = {
  '1980前': '1980年前',
  '1980s': '1980年代',
  '1990s': '1990年代',
  '2000s': '2000年代',
  '2010s': '2010年代',
  '2020s': '2020年代',
}

/** 标签命中（单首歌在画像中匹配到的标签及贡献分） */
export interface TagHit {
  kind: TagKind
  tag: string
  /** 画像 share × 类别权重 */
  score: number
}

function topEntry(map: Map<string, number>): { tag: string; share: number } | null {
  let best: { tag: string; share: number } | null = null
  for (const [tag, share] of map) {
    if (!best || share > best.share || (share === best.share && tag < best.tag)) best = { tag, share }
  }
  return best
}

/**
 * 生成推荐理由：只用聚合后的宽泛类别，不展示低置信细标签。
 * 语种与曲风同时命中且都是画像 Top1（share ≥ 0.3）时给组合文案「华语流行」「欧美摇滚」；
 * 否则按贡献分最高的单个标签给「流行歌」「80年代的歌」「伤感的歌」等。
 */
export function describeTagReason(hits: TagHit[], profile: TagProfile): string {
  if (hits.length === 0) return '因为你常听这类歌'
  const genreHit = hits.find(h => h.kind === 'genre')
  const langHit = hits.find(h => h.kind === 'language')
  const topGenre = topEntry(profile.genre)
  const topLang = topEntry(profile.language)
  if (
    genreHit && langHit && topGenre && topLang &&
    genreHit.tag === topGenre.tag && langHit.tag === topLang.tag &&
    topGenre.share >= 0.3 && topLang.share >= 0.3
  ) {
    const langLabel = LANGUAGE_LABEL[langHit.tag] ?? ''
    if (genreHit.tag === '纯音乐') return '因为你常听纯音乐'
    if (langLabel) return `因为你常听${langLabel}${genreHit.tag}`
  }
  const best = [...hits].sort((a, b) => b.score - a.score || (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0))[0]
  switch (best.kind) {
    case 'genre':
      return best.tag === '纯音乐' ? '因为你常听纯音乐' : `因为你常听${best.tag}歌`
    case 'language': {
      const label = LANGUAGE_LABEL[best.tag] ?? ''
      if (best.tag === '纯音乐') return '因为你常听纯音乐'
      return label ? `因为你常听${label}歌` : '因为你常听这类歌'
    }
    case 'era':
      return `因为你常听${ERA_LABEL[best.tag] ?? best.tag}的歌`
    case 'mood':
      return `因为你常听${best.tag}的歌`
    default:
      return '因为你常听这类歌'
  }
}

// ============ 读取（画像用：按 identity 批量查） ============

export interface SongTagRow {
  tag: ParsedSongTag
  confidence: number
}

/** 批量读取若干 identity 的标签（分批 in 查询，避开 SQLite 变量上限） */
export async function loadSongTags(identities: string[]): Promise<Map<string, SongTagRow>> {
  const map = new Map<string, SongTagRow>()
  const uniq = [...new Set(identities)].filter(Boolean)
  if (uniq.length === 0) return map
  const CHUNK = 500
  for (let i = 0; i < uniq.length; i += CHUNK) {
    const rows = await prisma.songTag.findMany({
      where: { identity: { in: uniq.slice(i, i + CHUNK) }, status: 'ok' },
      select: { identity: true, tagsJson: true, confidence: true },
    })
    for (const row of rows) {
      const tag = parseTagsJson(row.tagsJson)
      if (tag) map.set(row.identity, { tag, confidence: row.confidence })
    }
  }
  return map
}

// ============ 全量倒排索引（召回用：tag → identity[]，进程级 TTL 缓存） ============

export interface TagIndex {
  /** `${kind}:${tag}` → identity[]（仅 confidenceWeight>0 且非兜底占位的 ok 行） */
  byTag: Map<string, string[]>
  /** 全部有效 identity（探索位抽样用） */
  identities: string[]
  builtAt: number
}

const TAG_INDEX_TTL_MS = 10 * 60 * 1000
let tagIndexCache: TagIndex | null = null
let tagIndexInflight: Promise<TagIndex> | null = null

/** 清空索引缓存（测试用 / 打标批次大量更新后可手动调用） */
export function clearTagIndexCache(): void {
  tagIndexCache = null
  tagIndexInflight = null
}

async function buildTagIndex(): Promise<TagIndex> {
  const rows = await prisma.songTag.findMany({
    where: { status: 'ok' },
    select: { identity: true, tagsJson: true, confidence: true },
  })
  const byTag = new Map<string, string[]>()
  const identities: string[] = []
  const push = (kind: TagKind, tag: string, identity: string) => {
    if (!tag || tag === '其他' || tag === '未知') return
    const key = `${kind}:${tag}`
    const arr = byTag.get(key)
    if (arr) arr.push(identity)
    else byTag.set(key, [identity])
  }
  for (const row of rows) {
    if (confidenceWeight(row.confidence) <= 0) continue
    const tag = parseTagsJson(row.tagsJson)
    if (!tag || tag.unknown) continue
    identities.push(row.identity)
    for (const g of tag.genre) push('genre', g.tag, row.identity)
    push('language', tag.language, row.identity)
    push('era', tag.era, row.identity)
    for (const m of tag.mood) push('mood', m.tag, row.identity)
  }
  return { byTag, identities, builtAt: Date.now() }
}

/**
 * 取全量标签倒排索引（10 分钟 TTL，进程内共享）。
 * 读库失败不抛错——返回空索引，推荐退化回歌手/专辑画像。
 */
export async function getTagIndex(): Promise<TagIndex> {
  if (tagIndexCache && Date.now() - tagIndexCache.builtAt < TAG_INDEX_TTL_MS) return tagIndexCache
  if (tagIndexInflight) return tagIndexInflight
  tagIndexInflight = buildTagIndex()
    .then(idx => {
      tagIndexCache = idx
      return idx
    })
    .catch(err => {
      logger.warn('[song-tag] 构建标签索引失败，退化为无标签召回:', err)
      return { byTag: new Map(), identities: [], builtAt: Date.now() }
    })
    .finally(() => {
      tagIndexInflight = null
    })
  return tagIndexInflight
}

export { TAG_KINDS }
