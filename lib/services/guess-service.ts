/**
 * 猜我喜欢（Guess You Like）推荐服务
 *
 * v2 算法：在 v1 content-based 基础上引入歌曲级播放统计（lib/services/play-stats.ts）——
 * 同一首歌跨音源/同源多副本的播放计数先按歌曲标识合并（totalPlays = Σ 副本计数），
 * 画像信号全部先落到"这首歌"上，再统一聚合进歌手/专辑亲和度：
 *
 *   播放   ln(1 + totalPlays) × 2^(−距最近一次天数/14)（半衰期 14 天）
 *   收藏   权重 5（显式表态，不衰减；同一首歌多份副本只计一次）
 *   歌单   权重 3（主动收集，不衰减；同上）
 * 专辑加成 = ALBUM_BONUS × ln(1 + 专辑内歌曲分之和)，重听越狠加成越大。
 *
 * v3 深化（纯后端、依赖离线批量写入的 SongTag 单曲标签）：
 *   - 曲风画像：已知歌的标签按 信号分 × 置信度权重 聚合出 曲风/语种/年代/情绪 share
 *   - 多路召回：歌手路 + 专辑路（修复只命中专辑的歌被 reason 过滤误杀）+ 标签路
 *   - 标签路：从画像 Top 标签的倒排索引里按当日种子抽样候选，按命中标签 share 打分
 *   - 探索位：每 EXPLORE_EVERY 首插 1 首画像标签之外的歌，理由「为你探索新风格」
 *   - 理由按来源区分：歌手 / 专辑 / 曲风画像（宽泛类别），不再清一色"因为你常听 X"
 *   - 多样性：每歌手/专辑最多 2 首、同一标签理由最多 MAX_PER_TAG_REASON 首，超出延后补尾
 *   - 无 SongTag 数据时自动退化回 v2 行为（歌手 + 专辑画像），不影响既有路径
 *
 * v3.1 调优（离线评估诊断后的修正）：
 *   - 第 4 路召回：外部相似（QQ 音乐 GetSimilarSongs 为主、网易云 simiSong 为补），
 *     种子取画像 Top 歌曲，外部结果按 songIdentity 映射回本地曲库，理由「因为你常听《X》」
 *   - 标签召回重做：去掉纯语种等宽泛维度，改为「曲风/年代/情绪」跨类别交集抽样（每对抽 160），
 *     稀有标签（倒排 ≤8000）允许单标签抽样；候选按自身完整 SongTag 对画像打分，
 *     要求至少命中两个维度（或单个稀有标签），按倒排稀有度加权
 *   - 排序不再两轮补尾：按组内核心配额（歌手 2 / 专辑 2 / 标签理由 10 / 外部理由 8）给溢出项
 *     乘衰减系数后与其余候选统一按有效分排序，避免「标签候选排在 20+ 分的歌手溢出歌之前」的倒挂
 *   - 全局软配额：标签理由 ≤ 15% 榜位、外部相似 ≤ 20% 榜位（榜单未满时允许回填）；歌手整榜 ≤ 6 首、专辑 ≤ 4 首、
 *     同一标签理由 ≤ 15 首、同一外部理由 ≤ 8 首
 *
 * v3.2 标签路降权 + 曲风多样性：
 *   - 标签分整体降权：TAG_WEIGHT_SCALE 2.5 → 1.5，标签候选不再压过中低亲和度歌手候选
 *   - 标签召回纳入次要曲风：曲风召回阈值 0.15 → 0.02、取前 4；稀有标签单抽上限 8000 → 10000；
 *     次要曲风与首要年代/情绪交集每对抽 50，先于首要曲风抽样保证预算；候选按主曲风各保留 ≤120 首；
 *     候选必须命中画像曲风（只靠年代/情绪/语种匹配的不算画像召回）
 *   - 排序侧曲风配额：标签路同一主曲风最多占标签配额的 50%（流行 ≤15/30），软约束——榜单未满时
 *     第一轮回填只补不触发曲风配额的候选，第二轮才放宽
 *   - 无 SongTag 数据时自动退化回 v2 行为（歌手 + 专辑画像），不触发标签/外部召回
 *
 * 排序：score = Σ(候选歌匹配到的歌手亲和度) + 专辑亲和加成 + 标签画像分 + 外部相似分 + jitter。
 * jitter 用 mulberry32 PRNG，种子 = hash(username + 当天日期)：
 * 同一用户同一天结果稳定（"每日"语义），第二天自动换血。
 * 分页从完整榜切片。
 *
 * 冷启动兜底：画像为空时回退随机池——推荐白名单优先，不足 FALLBACK_POOL_TARGET
 * 从全库确定性补齐；画像存在但榜单不足请求 size（画像太窄被剔除后枯竭）时，
 * 用同一池子补足到 size，理由标「为你随机推荐」。池子按 (username, 当天) 种子
 * 洗牌并写入当日缓存，与个性化路径共用同一套分页切片，保证同一天内刷新不变、翻页不重叠。
 */
import { prisma, getStorageSongmidForMusicInfo } from '@/lib/db'
import { getSearchSources } from '@/lib/search-config'
import { logger } from '@/lib/logger'
import { dedupeByIdentity, splitSinger, songIdentity } from '@/lib/song-identity'
import {
  mergePlayRows,
  loadMusicInfoByIds,
  loadMusicInfoByUids,
  loadUnresolvedByUid,
} from '@/lib/services/play-stats'
import {
  buildTagProfile,
  describeTagReason,
  getTagIndex,
  loadSongTags,
  topTagShares,
  type TagHit,
  type TagKind,
  type TagProfile,
  type TaggedSignal,
} from '@/lib/services/song-tag'
import {
  EXT_SIM_MAX_PER_REASON,
  EXT_SIM_MAX_SEEDS,
  recallExternalSimilar,
  selectExternalSeeds,
} from '@/lib/services/external-similar'
import type { MusicInfo, Song } from '@/lib/types/music'

// 同曲归并工具位于 lib/song-identity.ts，此处再导出维持既有引用路径
export { splitSinger, songIdentity }

// ============ 可调参数 ============
const FAVORITE_WEIGHT = 5
const PLAYLIST_WEIGHT = 3
/** 播放权重半衰期（天）：两周前的播放影响力减半 */
const HALF_LIFE_DAYS = 14
/** 亲和度低于此值的歌手不参与召回（≈ 一次播放衰减后的量级） */
const ARTIST_AFFINITY_THRESHOLD = 0.3
/** 参与召回的 Top 歌手数 */
const TOP_ARTISTS = 15
/** 专辑亲和加成 */
const ALBUM_BONUS = 2
/** 参与专辑加成的专辑数上限 */
const TOP_ALBUMS = 10
/** 候选池上限 */
const MAX_CANDIDATES = 300
/** 完整推荐榜上限（分页从这份榜切片） */
const MAX_RANKED = 200
/** 冷启动兜底池目标规模：白名单不足时从全库补齐，支撑整日翻页不重叠 */
const FALLBACK_POOL_TARGET = 100
/** 歌手多样性：核心区同一歌手最多出现次数（溢出部分按衰减系数参与统一排序） */
const MAX_PER_ARTIST = 2
/** 歌手整榜硬上限：溢出衰减后仍最多出现次数 */
const MAX_PER_ARTIST_TOTAL = 6
/** 专辑：核心区最多 2 首，整榜最多 4 首 */
const MAX_PER_ALBUM = 2
const MAX_PER_ALBUM_TOTAL = 4
/** 歌手溢出衰减系数：20 分的歌手第 3 首有效分 ≈ 2，与标签/外部候选交错 */
const ARTIST_OVERFLOW_DECAY = 0.1
/** 非歌手组（专辑/标签/外部）溢出衰减系数 */
const OTHER_OVERFLOW_DECAY = 0.5
/** jitter 幅度：只够打乱同分段位，不影响大局 */
const JITTER_SCALE = 2

// ---- v3 标签画像 / 标签召回 / 探索位 ----
/** 标签召回：首要曲风每个「曲风×年代/情绪」组合交集抽取的候选 identity 数 */
const TAG_PER_PAIR = 160
/** 标签召回：次要曲风每个组合交集抽取的候选 identity 数（次要曲风只求覆盖、不求量） */
const TAG_SECONDARY_PER_PAIR = 50
/** 标签召回：稀有标签（倒排规模 ≤ 此值）允许单标签抽样（放到 10000 让 摇滚/舞曲/OST 也能单抽） */
const TAG_RARE_MAX_LIST = 10000
/** 标签召回：每个稀有标签抽取的候选 identity 数 */
const TAG_RARE_PER_TAG = 60
/** 标签召回：参与抽样的 identity 上限（避免标签很偏时一次查太多） */
const TAG_SAMPLED_MAX = 1000
/** 标签召回：合并打分后最多保留的候选数 */
const TAG_CANDIDATES_MAX = 400
/** 标签召回：截断候选时每个主曲风最多保留的候选数（避免 流行 把次要曲风候选挤出候选池） */
const TAG_CANDIDATES_PER_GENRE = 120
/** 标签分与歌手亲和度同量级：画像 share 之和 × 该系数（v3.2：2.5 → 1.5，标签路整体降权，让歌手路优先） */
const TAG_WEIGHT_SCALE = 1.5
/** 各类标签在标签分中的相对权重（曲风 > 情绪 > 年代 > 语种；语种只参与打分/理由，不单独召回） */
const TAG_KIND_BOOST: Record<TagKind, number> = { genre: 1, language: 0.4, era: 0.7, mood: 0.8 }
/** 参与召回的画像标签：每类取前 N 个（语种不参与召回，避免"华语歌"这种覆盖全库的宽泛标签；曲风取前 4 让次要曲风也参与召回） */
const TAG_RECALL_TOP: Record<TagKind, number> = { genre: 4, language: 0, era: 2, mood: 2 }
/** 参与召回的画像标签：最低 share 阈值（曲风阈值 0.02 让次要曲风也能召回，配合排序侧曲风配额实现多样性） */
const TAG_RECALL_MIN_SHARE: Record<TagKind, number> = { genre: 0.02, language: 1, era: 0.15, mood: 0.12 }
/** 倒排稀有度基准：tagSpecificity = min(1, (基准/倒排规模)^0.35)，越窄的标签分越高 */
const TAG_RARITY_REF = 3000
/** 只命中单一维度时要求的稀有度门槛（≈ 倒排 ≤ 8000 的标签才够格） */
const TAG_SINGLE_MIN_SPEC = 0.7
/** 同一标签理由在榜内核心区/整榜上限 */
const MAX_PER_TAG_CORE = 10
const MAX_PER_TAG_REASON = 15
/** 曲风多样性：同一主曲风的标签候选最多占标签配额的 50%（流行不再独占标签路） */
const TAG_GENRE_QUOTA_RATIO = 0.5
/** 外部相似理由在榜内上限 */
const MAX_PER_EXT_REASON = EXT_SIM_MAX_PER_REASON
/** 全局配额（软配额）：标签理由 ≤ 15% 榜位、外部相似 ≤ 20% 榜位；榜单没被其它路填满时允许回填 */
const TAG_QUOTA_RATIO = 0.15
const EXT_QUOTA_RATIO = 0.2
/** 探索位：每 EXPLORE_EVERY 首插入 1 首画像之外的歌 */
const EXPLORE_EVERY = 10
/** 探索位：每轮最多插入的探索歌数量（= 探索池大小） */
const EXPLORE_POOL_SIZE = 12
/** 探索位理由文案 */
const EXPLORE_REASON = '为你探索新风格'

// ============ 纯函数（导出供单测） ============

/** FNV-1a 32 位字符串哈希（PRNG 种子用，不涉安全） */
export function hashSeed(str: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return h >>> 0
}

/** mulberry32：可复现的小型 PRNG，同种子同序列 */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a |= 0
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** 服务器本地时区的日期键（"每日"的"日"以服务器时区为准，不用 UTC） */
export function dayKey(d = new Date()): string {
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

/** 播放时间衰减因子：半衰期 HALF_LIFE_DAYS，未来时间按 0 天算 */
export function recencyDecay(playedAt: Date, now = new Date()): number {
  const days = Math.max(0, (now.getTime() - playedAt.getTime()) / 86_400_000)
  return Math.pow(2, -days / HALF_LIFE_DAYS)
}

/** Fisher–Yates 洗牌：随机源由调用方注入（mulberry32），同种子同序，不修改原数组 */
export function shuffle<T>(items: T[], rand: () => number): T[] {
  const arr = [...items]
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1))
    ;[arr[i], arr[j]] = [arr[j], arr[i]]
  }
  return arr
}

export interface AffinityContext {
  /** 歌手 → 亲和度 */
  artistAffinity: Map<string, number>
  /** 专辑名 → 亲和度 */
  albumAffinity: Map<string, number>
  /** 已知的歌（历史 ∪ 收藏 ∪ 歌单），排序阶段剔除 */
  knownUids: Set<string>
  /** 已知歌曲的跨副本标识（songIdentity），听过 A 源副本就不推 B 源同曲 */
  knownIdentities: Set<string>
  /** 画像里是否至少有一个有效信号 */
  personalized: boolean
  /** 曲风画像（来自 SongTag；无标签数据时缺省，退化为 v2 歌手/专辑画像） */
  tagProfile?: TagProfile
  /** 画像 Top 歌曲（按信号分降序，外部相似召回的种子来源） */
  topSongs?: Array<{ mi: MusicInfo; score: number }>
}

/** 召回提示（identity → 附加分 + 推荐理由）：标签画像路 / 外部相似路共用 */
export interface TagHint {
  score: number
  reason: string
  /** tag = 标签画像；external = 外部相似（缺省按 tag 处理，兼容旧调用方） */
  source?: 'tag' | 'external'
  /** 候选的主曲风（来自 SongTag），排序侧做曲风多样性配额用；缺省不参与曲风配额 */
  genre?: string
}

type GroupType = 'artist' | 'album' | 'tag' | 'external'

/** 各组核心区配额（组内前 N 首保留原分）与整榜硬上限 */
const GROUP_CORE_LIMIT: Record<GroupType, number> = {
  artist: MAX_PER_ARTIST,
  album: MAX_PER_ALBUM,
  tag: MAX_PER_TAG_CORE,
  external: MAX_PER_EXT_REASON,
}
const GROUP_HARD_LIMIT: Record<GroupType, number> = {
  artist: MAX_PER_ARTIST_TOTAL,
  album: MAX_PER_ALBUM_TOTAL,
  tag: MAX_PER_TAG_REASON,
  external: MAX_PER_EXT_REASON,
}

/** 排序候选：返回带 reason 的完整榜（已做多样性约束与剔除） */
export function rankCandidates(
  candidates: MusicInfo[],
  ctx: AffinityContext,
  username: string,
  date = dayKey(),
  opts?: { includePlayed?: boolean; tagHints?: Map<string, TagHint> },
): Array<Song & { reason: string }> {
  const known = opts?.includePlayed ? new Set<string>() : ctx.knownUids
  const knownSongs = opts?.includePlayed ? new Set<string>() : ctx.knownIdentities
  const rand = mulberry32(hashSeed(`${username}:${date}`))

  const scored = candidates
    .map(mi => {
      const uid = `${mi.source}-${getStorageSongmidForMusicInfo(mi)}`
      // 匹配到的歌手取各自亲和度求和；主歌手 = 亲和度最高者（推荐理由用）
      let bestArtist = ''
      let bestAffinity = 0
      let artistSum = 0
      for (const artist of splitSinger(mi.singer)) {
        const a = ctx.artistAffinity.get(artist)
        if (a === undefined) continue
        artistSum += a
        if (a > bestAffinity) {
          bestAffinity = a
          bestArtist = artist
        }
      }
      const albumBonus = mi.albumName ? (ctx.albumAffinity.get(mi.albumName) ?? 0) : 0
      const identity = songIdentity(mi)
      const hint = identity !== '|' ? opts?.tagHints?.get(identity) : undefined
      const hintScore = hint?.score ?? 0
      const rawScore = artistSum + albumBonus + hintScore + rand() * JITTER_SCALE
      // 理由按来源区分：歌手命中优先（保持既有行为），其次专辑，最后标签/外部相似
      let reason = ''
      let groupKey = ''
      let groupType: GroupType = 'tag'
      if (bestArtist) {
        reason = `因为你常听 ${bestArtist}`
        groupKey = `artist:${bestArtist}`
        groupType = 'artist'
      } else if (albumBonus > 0 && mi.albumName) {
        reason = `因为你常听专辑《${mi.albumName}》`
        groupKey = `album:${mi.albumName}`
        groupType = 'album'
      } else if (hint) {
        reason = hint.reason
        groupType = hint.source === 'external' ? 'external' : 'tag'
        groupKey = `${groupType}:${hint.reason}`
      }
      // 只有标签路候选带主曲风（用于曲风多样性配额）；歌手/专辑/外部候选不参与曲风配额
      const genre = groupType === 'tag' ? (hint?.genre ?? '') : ''
      return { mi, uid, rawScore, reason, groupKey, groupType, genre }
    })
    .filter(item => !known.has(item.uid) && !knownSongs.has(songIdentity(item.mi)) && item.reason)
    .sort((a, b) => b.rawScore - a.rawScore)

  // 同一首歌多副本（跨音源 / 同音源多版本）只保留一份；没封面的副本让位给有封面的
  const unique = dedupeByIdentity(scored, s => s.mi).sort((a, b) => b.rawScore - a.rawScore)

  // v3.1 统一排序：组内前 core 首保留原分，溢出项乘衰减系数后与其余候选一起按有效分排序。
  // 不再有「第一轮填满标签候选、歌手溢出全部丢到榜尾」的分数倒挂：高产歌手的第 3 首
  // 有效分（如 26×0.1≈2.6）会与标签/外部候选（约 1~3 分）自然交错。
  const groupSeen = new Map<string, number>()
  const withEff = unique.map(item => {
    const idx = groupSeen.get(item.groupKey) ?? 0
    groupSeen.set(item.groupKey, idx + 1)
    const core = GROUP_CORE_LIMIT[item.groupType]
    const decay = item.groupType === 'artist' ? ARTIST_OVERFLOW_DECAY : OTHER_OVERFLOW_DECAY
    const effScore = idx < core ? item.rawScore : item.rawScore * decay
    return { ...item, effScore }
  })
  withEff.sort(
    (a, b) =>
      b.effScore - a.effScore ||
      b.rawScore - a.rawScore ||
      (a.uid < b.uid ? -1 : a.uid > b.uid ? 1 : 0),
  )

  const tagQuota = Math.floor(MAX_RANKED * TAG_QUOTA_RATIO)
  const extQuota = Math.floor(MAX_RANKED * EXT_QUOTA_RATIO)
  // 曲风多样性：标签路同一主曲风最多占标签配额的 TAG_GENRE_QUOTA_RATIO（软约束，见下方两轮回填）
  const tagGenreCap = Math.max(2, Math.floor(tagQuota * TAG_GENRE_QUOTA_RATIO))
  const groupCount = new Map<string, number>()
  const tagGenreCount = new Map<string, number>()
  let tagCount = 0
  let extCount = 0
  const ranked: Array<Song & { reason: string }> = []
  const quotaSkipped: typeof withEff = []
  const genreCapped = (item: (typeof withEff)[number]): boolean =>
    item.genre !== '' && (tagGenreCount.get(item.genre) ?? 0) >= tagGenreCap
  const push = (item: (typeof withEff)[number]): void => {
    groupCount.set(item.groupKey, (groupCount.get(item.groupKey) ?? 0) + 1)
    if (item.groupType === 'tag') {
      tagCount++
      if (item.genre !== '') tagGenreCount.set(item.genre, (tagGenreCount.get(item.genre) ?? 0) + 1)
    }
    if (item.groupType === 'external') extCount++
    ranked.push({ ...item.mi, uid: item.uid, reason: item.reason })
  }
  for (const item of withEff) {
    if (ranked.length >= MAX_RANKED) break
    if ((groupCount.get(item.groupKey) ?? 0) >= GROUP_HARD_LIMIT[item.groupType]) continue
    if (item.groupType === 'tag' && (tagCount >= tagQuota || genreCapped(item))) {
      quotaSkipped.push(item)
      continue
    }
    if (item.groupType === 'external' && extCount >= extQuota) {
      quotaSkipped.push(item)
      continue
    }
    push(item)
  }
  // 软配额回填第一轮：榜单未被其它路填满时（画像稀疏用户），把因全局配额/曲风配额跳过的标签/外部候选
  // 按有效分补回来——但优先补不触发曲风配额的候选，保持曲风多样性；硬上限（同理由 ≤15/8、同歌手 ≤6）仍生效。
  const backfilled = new Set<number>()
  if (ranked.length < MAX_RANKED && quotaSkipped.length > 0) {
    quotaSkipped.forEach((item, i) => {
      if (ranked.length >= MAX_RANKED) return
      if ((groupCount.get(item.groupKey) ?? 0) >= GROUP_HARD_LIMIT[item.groupType]) return
      if (genreCapped(item)) return
      push(item)
      backfilled.add(i)
    })
  }
  // 第二轮：候选不够时再放宽曲风配额，按有效分把剩余候选补满榜位（避免出现「为你随机推荐」占位）
  if (ranked.length < MAX_RANKED && quotaSkipped.length > 0) {
    quotaSkipped.forEach((item, i) => {
      if (ranked.length >= MAX_RANKED || backfilled.has(i)) return
      if ((groupCount.get(item.groupKey) ?? 0) >= GROUP_HARD_LIMIT[item.groupType]) return
      push(item)
    })
  }
  return ranked
}

// ============ IO（画像构建与召回） ============

/**
 * 构建用户画像：歌手/专辑亲和度 + 已知歌曲集合。
 * v2：播放/收藏/歌单三类信号先合并到歌曲级（同一首歌跨副本不再各自为战），
 * 最后统一聚合进歌手/专辑亲和度。
 */
export async function buildAffinityContext(username: string, userId: number): Promise<AffinityContext> {
  const artistAffinity = new Map<string, number>()
  const albumAffinity = new Map<string, number>()
  const knownUids = new Set<string>()
  const knownIdentities = new Set<string>()
  let personalized = false
  const now = new Date()

  // 歌曲级信号表（v2 核心）：合并键 → { 分数, 代表副本 }。
  // 播放分由 mergePlayRows 结果先写入；收藏/歌单等显式信号对同一首歌
  // （同一合并键）只加一次——v1 里同一首歌的两份副本会各加一次 5 分
  const songSignals = new Map<string, { score: number; mi: MusicInfo }>()
  const explicitSeen = { favorite: new Set<string>(), playlist: new Set<string>() }
  const signalKey = (mi: MusicInfo) => {
    const identity = songIdentity(mi)
    // 歌名歌手都缺失无法归并的行回退副本 uid，避免不同歌落进同一个空键
    return identity === '|' ? `${mi.source}-${getStorageSongmidForMusicInfo(mi)}` : identity
  }
  const addExplicitSignal = (mi: MusicInfo, weight: number, kind: 'favorite' | 'playlist') => {
    const key = signalKey(mi)
    const seen = explicitSeen[kind]
    if (seen.has(key)) return
    seen.add(key)
    const cur = songSignals.get(key)
    if (cur) cur.score += weight
    else songSignals.set(key, { score: weight, mi })
    knownIdentities.add(songIdentity(mi))
    personalized = true
  }

  // 1) 播放历史：副本计数合并 → ln(1+这首歌听的总次数) × 时间衰减
  const history = await prisma.playHistory.findMany({
    where: { username },
    select: { id: true, musicInfoId: true, songmid: true, playCount: true, playedAt: true },
  })
  // 已知歌曲先按行收齐：解析失败的行也不进推荐
  for (const h of history) {
    if (h.songmid) knownUids.add(h.songmid)
  }
  const infoById = await loadMusicInfoByIds(
    history.map(h => h.musicInfoId).filter((id): id is number => id !== null),
  )
  const infoByUid = await loadUnresolvedByUid(history, infoById)
  for (const s of mergePlayRows(history, infoById, infoByUid)) {
    songSignals.set(s.key, {
      score: Math.log(1 + s.totalPlays) * recencyDecay(s.lastPlayedAt, now),
      mi: s.mi,
    })
    knownIdentities.add(songIdentity(s.mi))
    personalized = true
  }

  // 2) 收藏：固定权重，不衰减；同一首歌多份副本只计一次显式权重
  const favorites = await prisma.favorite.findMany({
    where: { userId, itemType: 'song' },
    select: { itemId: true },
  })
  const favInfo = await loadMusicInfoByUids(favorites.map(f => f.itemId))
  for (const f of favorites) {
    knownUids.add(f.itemId)
    const mi = favInfo.get(f.itemId)
    if (mi) addExplicitSignal(mi, FAVORITE_WEIGHT, 'favorite')
  }

  // 3) 用户歌单：固定权重，不衰减
  const playlists = await prisma.playlist.findMany({
    where: { username },
    select: { id: true },
  })
  if (playlists.length > 0) {
    const entries = await prisma.playlistEntry.findMany({
      where: { playlistId: { in: playlists.map(p => p.id) } },
      select: { id: true, musicInfoId: true, songmid: true },
    })
    const entryInfo = await loadMusicInfoByIds(
      entries.map(e => e.musicInfoId).filter((id): id is number => id !== null),
    )
    for (const e of entries) {
      if (e.songmid) knownUids.add(e.songmid)
      const mi = e.musicInfoId !== null ? entryInfo.get(e.musicInfoId) : undefined
      if (mi) {
        knownUids.add(`${mi.source}-${getStorageSongmidForMusicInfo(mi)}`)
        addExplicitSignal(mi, PLAYLIST_WEIGHT, 'playlist')
      }
    }
  }

  // 4) 聚合：歌手亲和 = 歌手各歌分数之和；专辑加成 = ALBUM_BONUS × ln(1+专辑Σ)。
  //    入选专辑按"专辑内已知歌的分数总和"排序取 TOP_ALBUMS——重听越狠加成越大
  //    （v1 是与强度无关的固定加成）
  const albumScores = new Map<string, number>()
  for (const { score, mi } of songSignals.values()) {
    for (const artist of splitSinger(mi.singer)) {
      artistAffinity.set(artist, (artistAffinity.get(artist) ?? 0) + score)
    }
    if (mi.albumName) {
      albumScores.set(mi.albumName, (albumScores.get(mi.albumName) ?? 0) + score)
    }
  }
  const topAlbums = [...albumScores.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, TOP_ALBUMS)
  for (const [name, sum] of topAlbums) {
    albumAffinity.set(name, ALBUM_BONUS * Math.log(1 + sum))
  }

  // 5) 曲风画像（v3）：已知歌的 SongTag 标签按 信号分 × 置信度权重 聚合。
  //    无标签数据 / 读取失败时缺省，推荐退化回 v2 歌手 + 专辑画像
  let tagProfile: TagProfile | undefined
  const tagIdentities = [...songSignals.keys()].filter(k => k !== '|' && k.includes('|'))
  if (tagIdentities.length > 0) {
    try {
      const tagRows = await loadSongTags(tagIdentities)
      if (tagRows.size > 0) {
        const signals: TaggedSignal[] = []
        for (const [key, { score }] of songSignals) {
          const row = tagRows.get(key)
          if (row) signals.push({ identity: key, score, tag: row.tag, confidence: row.confidence })
        }
        const profile = buildTagProfile(signals)
        if (profile.genre.size > 0 || profile.language.size > 0 || profile.era.size > 0 || profile.mood.size > 0) {
          tagProfile = profile
        }
      }
    } catch (err) {
      logger.warn('[guess] 加载歌曲标签失败，退化为歌手/专辑画像:', err)
    }
  }

  // 6) 外部相似种子：画像信号最强的若干首（多取一些供按歌手去重挑选）
  const topSongs = [...songSignals.values()]
    .filter(s => s.mi.name && s.mi.singer)
    .sort(
      (a, b) =>
        b.score - a.score ||
        (songIdentity(a.mi) < songIdentity(b.mi) ? -1 : songIdentity(a.mi) > songIdentity(b.mi) ? 1 : 0),
    )
    .slice(0, 24)
    .map(s => ({ mi: s.mi, score: s.score }))

  return { artistAffinity, albumAffinity, knownUids, knownIdentities, personalized, tagProfile, topSongs }
}

/** 召回候选：Top 歌手的库内歌 + 亲和专辑的歌，去重后截断 */
export async function recallCandidates(ctx: AffinityContext, allowedSources: string[]): Promise<MusicInfo[]> {
  const artists = [...ctx.artistAffinity.entries()]
    .filter(([, a]) => a >= ARTIST_AFFINITY_THRESHOLD)
    .sort((a, b) => b[1] - a[1])
    .slice(0, TOP_ARTISTS)
    .map(([name]) => name)

  const albumNames = [...ctx.albumAffinity.keys()].slice(0, TOP_ALBUMS)

  // 单次 OR 查询拉全量候选（歌手 contains 是模糊匹配，同歌多歌手串会自然重叠，靠 uid 去重）。
  // orderBy 固定为 id 倒序：无排序的 take 截断结果是随机的（旧数据偏多且跨次不稳定）
  const artistClauses = artists.map(name => ({ singer: { contains: name } }))
  const albumClauses = albumNames.map(name => ({ albumName: name }))
  const rows = await prisma.musicInfo.findMany({
    where: {
      source: { in: allowedSources },
      OR: [...artistClauses, ...albumClauses],
    },
    orderBy: { id: 'desc' },
    take: MAX_CANDIDATES,
  })
  const parsed: MusicInfo[] = []
  const seen = new Set<string>()
  for (const row of rows) {
    try {
      const mi = JSON.parse(row.data) as MusicInfo
      const uid = `${row.source}-${row.songmid}`
      if (seen.has(uid)) continue
      seen.add(uid)
      parsed.push(mi)
    } catch {
      // data 列解析失败的行跳过
    }
  }
  return parsed
}

// ============ v3：标签画像召回 / 探索位 ============

/** 从数组无放回抽 k 个（部分 Fisher–Yates，随机源由调用方注入） */
function sampleIndices(n: number, k: number, rand: () => number): number[] {
  const arr = Array.from({ length: n }, (_, i) => i)
  const out: number[] = []
  const want = Math.min(n, k)
  for (let i = 0; i < want; i++) {
    const j = i + Math.floor(rand() * (n - i))
    ;[arr[i], arr[j]] = [arr[j], arr[i]]
    out.push(arr[i])
  }
  return out
}

/**
 * 标签候选理由：从候选命中的标签里按分加权、按 identity 确定性选一个。
 * 不这样做的话，命中「流行+国语」的候选会全部塌缩成「华语流行」一个理由，
 * 很快撞上「同一理由 ≤15 首」的硬上限，导致标签路只能进 15~30 首。
 * 组合文案（如「华语流行」）与各单标签文案（「流行歌」「2000年代的歌」「伤感的歌」）都真实成立，
 * 加权随机只是让榜内理由分布更均衡；同一首歌每天理由不变（种子只含 identity）。
 */
export function pickTagReason(identity: string, hits: TagHit[], profile: TagProfile): string {
  const options = new Map<string, number>()
  const add = (reason: string, weight: number): void => {
    if (!reason || weight <= 0) return
    options.set(reason, (options.get(reason) ?? 0) + weight)
  }
  const totalHit = hits.reduce((acc, h) => acc + h.score, 0)
  if (hits.length > 1) add(describeTagReason(hits, profile), totalHit)
  for (const h of hits) add(describeTagReason([h], profile), h.score)
  const list = [...options.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
  if (list.length === 0) return '因为你常听这类歌'
  const total = list.reduce((acc, [, w]) => acc + w, 0)
  let r = (hashSeed(`tag-reason:${identity}`) / 4294967296) * total
  for (const [reason, w] of list) {
    r -= w
    if (r < 0) return reason
  }
  return list[0][0]
}

/**
 * 标签画像召回（v3.1）：只取「曲风/年代/情绪」作为召回维度（语种覆盖太宽泛，不单独召回）：
 *   1. 画像标签两两组合（曲风×年代 / 曲风×情绪 / 年代×情绪），对倒排列表求交集后按当日种子抽样
 *   2. 稀有标签（倒排规模 ≤ TAG_RARE_MAX_LIST）额外允许单标签抽样，照顾小众口味
 *   3. 对抽样候选加载完整 SongTag，与画像逐类匹配打分（share × 类别权重 × 稀有度），
 *      要求至少命中两个维度（或单个稀有标签），避免「只因为听过流行歌」的随机宽泛召回
 * 返回候选列表与 identity → 标签分/理由 的提示表；无标签数据/画像为空时返回空。
 */
export async function recallTagCandidates(
  ctx: AffinityContext,
  allowedSources: string[],
  username: string,
  date: string,
): Promise<{ candidates: MusicInfo[]; hints: Map<string, TagHint> }> {
  const empty = { candidates: [] as MusicInfo[], hints: new Map<string, TagHint>() }
  const profile = ctx.tagProfile
  if (!profile) return empty
  const hasProfile = profile.genre.size > 0 || profile.language.size > 0 || profile.era.size > 0 || profile.mood.size > 0
  if (!hasProfile) return empty

  const index = await getTagIndex()
  if (index.byTag.size === 0) return empty

  // 1) 选画像标签（每类取 Top N 且 share 达阈值；语种不参与召回）
  const pickedByKind: Record<'genre' | 'era' | 'mood', Array<{ tag: string; share: number }>> = {
    genre: topTagShares(profile.genre, TAG_RECALL_TOP.genre, TAG_RECALL_MIN_SHARE.genre),
    era: topTagShares(profile.era, TAG_RECALL_TOP.era, TAG_RECALL_MIN_SHARE.era),
    mood: topTagShares(profile.mood, TAG_RECALL_TOP.mood, TAG_RECALL_MIN_SHARE.mood),
  }
  const picked: Array<{ kind: TagKind; tag: string; share: number }> = []
  for (const kind of ['genre', 'era', 'mood'] as const) {
    for (const x of pickedByKind[kind]) picked.push({ kind, tag: x.tag, share: x.share })
  }
  if (picked.length === 0) return empty

  // 2) 抽样：稀有标签单抽（先抽，保证次要曲风有预算）→ 次要曲风×首要年代/情绪交集 → 首要曲风交集 + 年代×情绪
  const sampled = new Set<string>()
  const addSample = (list: string[], take: number, seedKey: string): void => {
    if (list.length === 0 || sampled.size >= TAG_SAMPLED_MAX) return
    const rand = mulberry32(hashSeed(seedKey))
    const want = Math.min(list.length, take * 2)
    let added = 0
    for (const idx of sampleIndices(list.length, want, rand)) {
      if (sampled.size >= TAG_SAMPLED_MAX) break
      const identity = list[idx]
      if (ctx.knownIdentities.has(identity) || sampled.has(identity)) continue
      sampled.add(identity)
      if (++added >= take) break
    }
  }
  const g = pickedByKind.genre
  const e = pickedByKind.era
  const m = pickedByKind.mood
  for (const p of picked) {
    const list = index.byTag.get(`${p.kind}:${p.tag}`)
    if (!list || list.length === 0 || list.length > TAG_RARE_MAX_LIST) continue
    addSample(list, TAG_RARE_PER_TAG, `tag-rare:${username}:${date}:${p.kind}:${p.tag}`)
  }
  const pairs: Array<{ a: { kind: TagKind; tag: string }; b: { kind: TagKind; tag: string }; take: number }> = []
  // 次要曲风（画像里除首要曲风外的曲风）：只和首要年代/首要情绪求交集，每对少量抽样
  for (const sec of g.slice(1)) {
    if (e[0]) {
      pairs.push({ a: { kind: 'genre', tag: sec.tag }, b: { kind: 'era', tag: e[0].tag }, take: TAG_SECONDARY_PER_PAIR })
    }
    if (m[0]) {
      pairs.push({ a: { kind: 'genre', tag: sec.tag }, b: { kind: 'mood', tag: m[0].tag }, take: TAG_SECONDARY_PER_PAIR })
    }
  }
  if (g[0] && e[0]) pairs.push({ a: { kind: 'genre', tag: g[0].tag }, b: { kind: 'era', tag: e[0].tag }, take: TAG_PER_PAIR })
  if (g[0] && m[0]) pairs.push({ a: { kind: 'genre', tag: g[0].tag }, b: { kind: 'mood', tag: m[0].tag }, take: TAG_PER_PAIR })
  if (g[0] && m[1]) pairs.push({ a: { kind: 'genre', tag: g[0].tag }, b: { kind: 'mood', tag: m[1].tag }, take: TAG_PER_PAIR })
  if (e[0] && m[0]) pairs.push({ a: { kind: 'era', tag: e[0].tag }, b: { kind: 'mood', tag: m[0].tag }, take: TAG_PER_PAIR })
  for (const { a, b, take } of pairs) {
    const la = index.byTag.get(`${a.kind}:${a.tag}`)
    const lb = index.byTag.get(`${b.kind}:${b.tag}`)
    if (!la || !lb) continue
    const [small, large] = la.length <= lb.length ? [la, lb] : [lb, la]
    const largeSet = new Set(large)
    const inter: string[] = []
    for (const identity of small) {
      if (largeSet.has(identity)) inter.push(identity)
    }
    addSample(
      inter,
      take,
      `tag-pair:${username}:${date}:${a.kind}:${a.tag}:${b.kind}:${b.tag}`,
    )
  }
  if (sampled.size === 0) return empty

  // 3) 加载抽样候选的完整标签，按画像逐类打分
  const specCache = new Map<string, number>()
  const specificity = (kind: TagKind, tag: string): number => {
    const key = `${kind}:${tag}`
    let v = specCache.get(key)
    if (v === undefined) {
      const len = index.byTag.get(key)?.length ?? 0
      v = len > 0 ? Math.min(1, Math.pow(TAG_RARITY_REF / len, 0.35)) : 0
      specCache.set(key, v)
    }
    return v
  }
  const tagRows = await loadSongTags([...sampled])
  const scored: Array<{ identity: string; score: number; hits: TagHit[]; genre: string }> = []
  for (const [identity, row] of tagRows) {
    const tag = row.tag
    if (tag.unknown) continue
    const kindBest = new Map<TagKind, TagHit>()
    const consider = (kind: TagKind, name: string, weight: number): void => {
      if (!name || name === '其他' || name === '未知') return
      const share = profile[kind].get(name)
      if (!share || share <= 0) return
      const value = share * TAG_KIND_BOOST[kind] * specificity(kind, name) * weight
      const cur = kindBest.get(kind)
      if (!cur || value > cur.score) kindBest.set(kind, { kind, tag: name, score: value })
    }
    for (const gg of tag.genre) consider('genre', gg.tag, gg.weight)
    consider('language', tag.language, 1)
    consider('era', tag.era, 1)
    for (const mm of tag.mood) consider('mood', mm.tag, mm.weight)
    const hits = [...kindBest.values()]
    if (hits.length === 0) continue
    // 必须命中画像曲风：只靠年代/情绪/语种匹配的候选（如画像里没有的曲风）不算画像召回，
    // 避免次要曲风抽样把画像之外的曲风带进榜
    if (!kindBest.has('genre')) continue
    // 区分度门槛：至少命中两个维度；只命中一个维度时要求该标签本身足够稀有
    if (hits.length < 2 && specificity(hits[0].kind, hits[0].tag) < TAG_SINGLE_MIN_SPEC) continue
    const sum = hits.reduce((acc, h) => acc + h.score, 0)
    scored.push({ identity, score: TAG_WEIGHT_SCALE * sum, hits, genre: tag.genre[0]?.tag ?? '' })
  }
  if (scored.length === 0) return empty
  scored.sort((a, b) => b.score - a.score || (a.identity < b.identity ? -1 : a.identity > b.identity ? 1 : 0))
  // 截断候选时每个主曲风最多保留 TAG_CANDIDATES_PER_GENRE 首：避免 流行 高分候选把次要曲风挤光
  const top: typeof scored = []
  const perGenre = new Map<string, number>()
  for (const s of scored) {
    if (top.length >= TAG_CANDIDATES_MAX) break
    const cnt = perGenre.get(s.genre) ?? 0
    if (cnt >= TAG_CANDIDATES_PER_GENRE) continue
    perGenre.set(s.genre, cnt + 1)
    top.push(s)
  }

  // 4) 查库内歌曲（按 identity 批量查，限定允许音源）
  const rows = await prisma.musicInfo.findMany({
    where: { identity: { in: top.map(s => s.identity) }, source: { in: allowedSources } },
    take: TAG_CANDIDATES_MAX * 2,
  })
  const candidates: MusicInfo[] = []
  const seenUid = new Set<string>()
  for (const row of rows) {
    try {
      const mi = JSON.parse(row.data) as MusicInfo
      const uid = `${row.source}-${row.songmid}`
      if (seenUid.has(uid)) continue
      seenUid.add(uid)
      candidates.push(mi)
    } catch {
      // data 列解析失败的行跳过
    }
  }

  // 5) 提示表：identity → 标签分 + 理由文案（理由只用聚合后的宽泛类别）+ 主曲风（排序侧曲风配额用）
  const hints = new Map<string, TagHint>()
  for (const s of top) {
    hints.set(s.identity, {
      score: s.score,
      reason: pickTagReason(s.identity, s.hits, profile),
      source: 'tag',
      genre: s.genre || undefined,
    })
  }
  return { candidates, hints }
}

/**
 * 探索位候选：从全量有效标签 identity 里按当日种子抽若干首（排除已知歌），
 * 理由「为你探索新风格」。无标签索引时返回空（不插探索位）。
 */
export async function recallExploreCandidates(
  allowedSources: string[],
  username: string,
  date: string,
  knownIdentities: Set<string>,
): Promise<Array<Song & { reason: string }>> {
  const index = await getTagIndex()
  if (index.identities.length === 0) return []
  const rand = mulberry32(hashSeed(`explore:${username}:${date}`))
  const picked = sampleIndices(index.identities.length, EXPLORE_POOL_SIZE * 3, rand)
  const ids: string[] = []
  for (const i of picked) {
    const id = index.identities[i]
    if (knownIdentities.has(id)) continue
    ids.push(id)
    if (ids.length >= EXPLORE_POOL_SIZE * 2) break
  }
  if (ids.length === 0) return []

  const rows = await prisma.musicInfo.findMany({
    where: { identity: { in: ids }, source: { in: allowedSources } },
    take: EXPLORE_POOL_SIZE * 3,
  })
  const out: Array<Song & { reason: string }> = []
  const seen = new Set<string>()
  for (const row of rows) {
    try {
      const mi = JSON.parse(row.data) as MusicInfo
      const uid = `${row.source}-${row.songmid}`
      if (seen.has(uid)) continue
      seen.add(uid)
      out.push({ ...mi, uid, reason: EXPLORE_REASON })
      if (out.length >= EXPLORE_POOL_SIZE) break
    } catch {
      // data 列解析失败的行跳过
    }
  }
  return out
}

/**
 * 探索位插入：每 every 首在第 floor(every/2) 位后插 1 首探索歌（跳过榜内重复 uid / 同曲）。
 * 插入而非替换，保证原榜歌曲不丢、分页切片稳定；无探索歌或榜太短时不插。
 */
export function insertExplorations(
  ranked: Array<Song & { reason: string }>,
  explore: Array<Song & { reason: string }>,
  every = EXPLORE_EVERY,
): Array<Song & { reason: string }> {
  if (explore.length === 0 || ranked.length < every) return ranked
  const seenUid = new Set(ranked.map(s => s.uid))
  const seenIdentity = new Set(ranked.map(s => songIdentity(s)).filter(id => id !== '|'))
  const pending: Array<Song & { reason: string }> = []
  for (const s of explore) {
    if (seenUid.has(s.uid)) continue
    const id = songIdentity(s)
    if (id !== '|' && seenIdentity.has(id)) continue
    seenUid.add(s.uid)
    if (id !== '|') seenIdentity.add(id)
    pending.push(s)
  }
  if (pending.length === 0) return ranked
  const out: Array<Song & { reason: string }> = []
  let pi = 0
  const offset = Math.floor(every / 2)
  for (let i = 0; i < ranked.length; i++) {
    out.push(ranked[i])
    if ((i + 1) % every === offset && pi < pending.length) out.push(pending[pi++])
  }
  return out
}

/**
 * 冷启动兜底池：推荐白名单优先，不足 FALLBACK_POOL_TARGET 时按 id 倒序从全库补齐。
 * 两种取数都是确定性的（不做随机抽样），当日缓存失效或进程重启后重算仍得同一批歌，
 * 洗牌顺序由 (username, 当天) 种子决定——兜底路径因此与个性化路径一样按日稳定。
 */
async function loadFallbackPool(
  allowedSources: string[],
): Promise<Array<{ mi: MusicInfo; uid: string }>> {
  // 与 getRandomMusicInfoList 同语义：空数组视为不过滤音源
  const srcFilter = allowedSources.length > 0 ? { source: { in: allowedSources } } : {}
  const parseRows = (rows: Array<{ source: string; songmid: string; data: string | null }>) =>
    rows.flatMap(row => {
      try {
        return [{ mi: JSON.parse(row.data ?? '') as MusicInfo, uid: `${row.source}-${row.songmid}` }]
      } catch {
        // data 列解析失败的行跳过
        return []
      }
    })

  const wlRows = await prisma.musicInfo.findMany({ where: { isRecommended: true, ...srcFilter } })
  let pool = parseRows(wlRows)
  if (pool.length < FALLBACK_POOL_TARGET) {
    const restRows = await prisma.musicInfo.findMany({
      where: { id: { notIn: wlRows.map(r => r.id) }, ...srcFilter },
      orderBy: { id: 'desc' },
      take: FALLBACK_POOL_TARGET - pool.length,
    })
    pool = pool.concat(parseRows(restRows))
  }

  // 同一首歌多副本（跨音源 / 同音源多版本）只保留一份；没封面的副本让位给有封面的
  return dedupeByIdentity(pool, p => p.mi)
}

/**
 * 榜单补足：画像歌手/专辑太少时召回有限，再经已知歌剔除与跨源去重，
 * 榜单可能远短于请求的 size。复用冷启动确定性池补齐——跳过用户已知的歌
 * （knownUids/knownIdentities）与榜内已有的歌，补进来的都是没听过的；
 * 洗牌种子含 (username, 当天)，补足结果随当日缓存一起按日稳定。
 */
async function topUpRanked(
  ranked: Array<Song & { reason: string }>,
  size: number,
  ctx: AffinityContext,
  allowedSources: string[],
  username: string,
  date: string,
): Promise<Array<Song & { reason: string }>> {
  const seenUids = new Set(ranked.map(s => s.uid))
  const seenIdentities = new Set(
    ranked.map(s => songIdentity(s)).filter(id => id !== '|'),
  )
  const pool = shuffle(
    await loadFallbackPool(allowedSources),
    mulberry32(hashSeed(`guess-topup:${username}:${date}`)),
  )
  for (const { mi, uid } of pool) {
    if (ranked.length >= size) break
    if (ctx.knownUids.has(uid) || seenUids.has(uid)) continue
    const identity = songIdentity(mi)
    if (identity !== '|' && (ctx.knownIdentities.has(identity) || seenIdentities.has(identity))) continue
    seenUids.add(uid)
    if (identity !== '|') seenIdentities.add(identity)
    ranked.push({ ...mi, uid, reason: '为你随机推荐' })
  }
  return ranked
}

// ============ 当日缓存 ============

interface DailyCacheEntry {
  date: string
  ranked: Array<Song & { reason: string }>
  personalized: boolean
}
const dailyCache = new Map<string, DailyCacheEntry>()
const DAILY_CACHE_MAX = 50

function readDailyCache(username: string): DailyCacheEntry | null {
  const hit = dailyCache.get(username)
  if (hit && hit.date === dayKey()) return hit
  dailyCache.delete(username)
  return null
}

function writeDailyCache(
  username: string,
  ranked: Array<Song & { reason: string }>,
  personalized: boolean,
): void {
  if (dailyCache.size >= DAILY_CACHE_MAX && !dailyCache.has(username)) {
    // 淘汰最早的条目（Map 保持插入序）
    const oldest = dailyCache.keys().next().value
    if (oldest !== undefined) dailyCache.delete(oldest)
  }
  dailyCache.set(username, { date: dayKey(), ranked, personalized })
}

// ============ 对外入口 ============

export interface GuessResult {
  list: Array<Song & { reason: string }>
  page: number
  size: number
  /** 服务器本地日期键（结果按日稳定） */
  date: string
  /** true = 基于用户画像；false = 冷启动随机兜底 */
  personalized: boolean
}

/**
 * 猜我喜欢：画像 → 召回 → 排序 → 分页；画像为空回退随机。
 * 结果按 (username, 当天) 缓存，同一天内分页切片稳定。
 */
export async function guessYouLike(
  username: string,
  userId: number,
  opts?: { size?: number; page?: number; includePlayed?: boolean; externalSimilar?: boolean },
): Promise<GuessResult> {
  const size = Math.max(1, Math.min(Math.floor(opts?.size ?? 30), 100))
  const page = Math.max(1, Math.min(Math.floor(opts?.page ?? 1), 10))
  const date = dayKey()

  const cached = readDailyCache(username)
  let ranked = cached?.ranked
  // 缓存命中时沿用写入时的标记，否则兜底结果会被误报成画像推荐
  let personalized = cached?.personalized ?? true

  if (!ranked) {
    const allowedSources = getSearchSources()
    const ctx = await buildAffinityContext(username, userId)
    if (ctx.personalized) {
      // 多路召回：歌手/专辑路 + 标签画像路 + 外部相似路（无标签数据时标签/外部路为空）
      const baseCandidates = await recallCandidates(ctx, allowedSources)
      const tagRecall = await recallTagCandidates(ctx, allowedSources, username, date)
      const hints = new Map<string, TagHint>(tagRecall.hints)
      let extCandidates: MusicInfo[] = []
      if (opts?.externalSimilar !== false && ctx.tagProfile && (ctx.topSongs?.length ?? 0) > 0) {
        const seeds = selectExternalSeeds(ctx.topSongs!, EXT_SIM_MAX_SEEDS)
        const ext = await recallExternalSimilar(seeds, allowedSources, {
          knownIdentities: ctx.knownIdentities,
        })
        extCandidates = ext.candidates
        for (const [id, h] of ext.hints) {
          const cur = hints.get(id)
          if (!cur) {
            hints.set(id, { score: h.score, reason: h.reason, source: 'external' })
            continue
          }
          // 同一首歌同时被标签路与外部路召回：分数相加，理由取分高者
          const extWins = h.score >= cur.score
          hints.set(id, {
            score: cur.score + h.score,
            reason: extWins ? h.reason : cur.reason,
            source: extWins ? 'external' : (cur.source ?? 'tag'),
          })
        }
        logger.info(
          `[guess] ${username} 外部相似: 种子 ${ext.stats.seeds}（QQ ${ext.stats.qqSeeds} / 网易云 ${ext.stats.wySeeds}）→ 本地候选 ${ext.stats.candidates}`,
        )
      }
      const candidates = baseCandidates.concat(tagRecall.candidates, extCandidates)
      ranked = rankCandidates(candidates, ctx, username, date, {
        includePlayed: opts?.includePlayed,
        tagHints: hints,
      })
      logger.info(
        `[guess] ${username} 画像就绪: 候选 ${candidates.length}（标签 ${tagRecall.candidates.length} / 外部 ${extCandidates.length}）→ 榜单 ${ranked.length}`,
      )
      // 画像太窄时榜单可能远短于请求的 size（召回少 + 已知歌剔除 + 跨源去重），
      // 用兜底池补足到 size——补足发生在写当日缓存前，当日稳定与翻页语义不受影响
      if (ranked.length < size) {
        const before = ranked.length
        ranked = await topUpRanked(ranked, size, ctx, allowedSources, username, date)
        logger.info(`[guess] ${username} 榜单补足: ${before} → ${ranked.length}`)
      }
      // 探索位：每 EXPLORE_EVERY 首插 1 首画像标签之外的歌（有标签索引时才有探索池）
      if (!opts?.includePlayed) {
        const explore = await recallExploreCandidates(allowedSources, username, date, ctx.knownIdentities)
        if (explore.length > 0) {
          const before = ranked.length
          ranked = insertExplorations(ranked, explore)
          logger.info(`[guess] ${username} 探索位: ${before} → ${ranked.length}`)
        }
      }
    } else {
      personalized = false
      // 冷启动兜底：确定性池 + 洗牌，同样写当日缓存——不缓存的话每次请求
      // 独立抽样，同一天内刷新会变脸、翻页会重叠，违背"按日稳定"的对外承诺
      const pool = await loadFallbackPool(allowedSources)
      ranked = shuffle(pool, mulberry32(hashSeed(`guess-fallback:${username}:${date}`)))
        .slice(0, FALLBACK_POOL_TARGET)
        .map(({ mi, uid }) => ({ ...mi, uid, reason: '为你随机推荐' }))
      logger.info(`[guess] ${username} 冷启动兜底: 池 ${pool.length} → 榜单 ${ranked.length}`)
    }
    writeDailyCache(username, ranked, personalized)
  }

  return {
    list: ranked.slice((page - 1) * size, page * size),
    page,
    size,
    date,
    personalized,
  }
}
