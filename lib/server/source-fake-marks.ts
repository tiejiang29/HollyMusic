/**
 * 真实流量的假音频标记（持久化）。
 *
 * 为什么需要它：`sourceHealth` 账本是纯内存的，重启清零——真实播放里撞到过的
 * `byte:fake`（试听片段 / 占位载荷 / 假地址）随之丢失，重启后建议层又会把同一个
 * 假音频源×平台当成好成员提议加回（2026-12-25 实测：念心 kw / stellarwave kw）。
 * 而周测是固定两首样本的抽查，覆盖不到"同一源只对某首歌给假音频"的情况
 * （念心 kw 对 157580814 给 12.5 秒试听，周测抽到的两首却正常）。
 *
 * 设计：
 * - 存 `AppSetting`（key = source_fake_marks），不建表、不迁移；fake 是低频事件，
 *   量级几十条，读写都走已有设置工具。
 * - 只持久化 `fake`（字节级确定性证据）；`truncated` / `http-error` 仍只进内存账本，
 *   避免把一次网络抖动变成 14 天的长期标记。
 * - TTL 14 天（跨两个周测周期），按 `源×平台` 聚合，并记下触发过的歌曲 uid 供按歌跳过；
 *   每个 key 最多留 8 首，key 总数封顶 512。
 * - 写入串行化（Promise 链）+ 懒加载：首次访问读一次 DB，之后内存为准；写失败只告警，
 *   不影响播放主流程。
 */
import { logger } from '@/lib/logger'
import { readSetting, writeSetting } from '@/lib/services/app-setting'
import { sourceHealth } from '@/lib/server/source-health'

export const FAKE_MARKS_SETTING_KEY = 'source_fake_marks'
export const FAKE_MARK_TTL_MS = 14 * 24 * 60 * 60 * 1000
const MAX_MARK_KEYS = 512
const MAX_SONGS_PER_MARK = 8

export interface FakeSongMark {
  reason: string
  at: number
}

export interface FakeMarkEntry {
  reason: string
  at: number
  expiresAt: number
  songs: Record<string, FakeSongMark>
}

interface PersistedFakeMarks {
  marks: Record<string, FakeMarkEntry>
}

export interface FakeMarkView {
  source: string
  platform: string
  reason: string
  at: number
  expiresAt: number
  songs: string[]
}

let cache: Map<string, FakeMarkEntry> | null = null
let loadPromise: Promise<void> | null = null
let queue: Promise<void> = Promise.resolve()

const keyOf = (source: string, platform: string): string => `${source}\u0000${platform}`

/** 清理过期项（key 级 + 歌曲级），不写库——由写入或下次读取时顺手完成 */
function prune(now = Date.now()): void {
  if (!cache) return
  for (const [key, entry] of cache) {
    if (!entry || typeof entry.expiresAt !== 'number' || entry.expiresAt <= now) {
      cache.delete(key)
      continue
    }
    if (entry.songs && typeof entry.songs === 'object') {
      for (const [uid, song] of Object.entries(entry.songs)) {
        if (!song || typeof song.at !== 'number' || song.at + FAKE_MARK_TTL_MS <= now) {
          delete entry.songs[uid]
        }
      }
    }
  }
}

async function ensureLoaded(): Promise<Map<string, FakeMarkEntry>> {
  if (cache) return cache
  if (!loadPromise) {
    loadPromise = (async () => {
      try {
        const stored = await readSetting<PersistedFakeMarks>(FAKE_MARKS_SETTING_KEY, { marks: {} })
        const map = new Map<string, FakeMarkEntry>()
        for (const [key, entry] of Object.entries(stored?.marks ?? {})) {
          if (!entry || typeof entry.at !== 'number' || typeof entry.expiresAt !== 'number') continue
          map.set(key, {
            reason: String(entry.reason ?? ''),
            at: entry.at,
            expiresAt: entry.expiresAt,
            songs: { ...(entry.songs ?? {}) },
          })
        }
        cache = map
        prune()
      } catch (err) {
        logger.warn('[source-fake-marks] 读取持久假音频标记失败，按空处理:', err)
        cache = new Map()
      }
    })()
  }
  await loadPromise
  return cache!
}

async function persist(): Promise<void> {
  if (!cache) return
  prune()
  await writeSetting(FAKE_MARKS_SETTING_KEY, { marks: Object.fromEntries(cache) } satisfies PersistedFakeMarks)
}

/** 启动时预加载（之后同步的 isFakeMarkedForSong 才有数据可查） */
export async function ensureFakeMarksLoaded(): Promise<void> {
  const map = await ensureLoaded()
  prune()
  if (map.size === 0) return
}

/**
 * 记一条真实流量假音频。`songUid` 为原始歌曲 uid（`source-songmid`），用于按歌跳过。
 * 永远不抛错（播放主流程不该被持久化失败拖垮）。
 */
export function markFake(
  source: string,
  platform: string,
  reason: string,
  songUid?: string | null
): Promise<void> {
  if (!source || !platform) return Promise.resolve()
  queue = queue.then(async () => {
    try {
      const map = await ensureLoaded()
      const now = Date.now()
      prune(now)
      const key = keyOf(source, platform)
      const prev = map.get(key)
      const entry: FakeMarkEntry = prev ?? { reason: '', at: now, expiresAt: now + FAKE_MARK_TTL_MS, songs: {} }
      entry.reason = (reason || '假音频').slice(0, 200)
      entry.at = now
      entry.expiresAt = now + FAKE_MARK_TTL_MS
      if (songUid) {
        entry.songs[songUid] = { reason: entry.reason, at: now }
        const uids = Object.keys(entry.songs)
        if (uids.length > MAX_SONGS_PER_MARK) {
          uids.sort((a, b) => entry.songs[a].at - entry.songs[b].at)
          for (const uid of uids.slice(0, uids.length - MAX_SONGS_PER_MARK)) delete entry.songs[uid]
        }
      }
      map.set(key, entry)
      if (map.size > MAX_MARK_KEYS) {
        const entries = [...map.entries()].sort((a, b) => a[1].at - b[1].at)
        for (const [oldKey] of entries.slice(0, map.size - MAX_MARK_KEYS)) map.delete(oldKey)
      }
      await persist()
    } catch (err) {
      logger.warn('[source-fake-marks] 写入持久假音频标记失败:', err)
    }
  })
  return queue
}

/** 未过期的 `源\u0000平台` 键集合（建议层据此单次摘成员 / 禁止加成员） */
export async function activeFakeKeys(): Promise<Set<string>> {
  const map = await ensureLoaded()
  prune()
  return new Set(map.keys())
}

/** 全部未过期标记（面板/诊断/单测用） */
export async function listFakeMarks(): Promise<FakeMarkView[]> {
  const map = await ensureLoaded()
  prune()
  return [...map.entries()].map(([key, entry]) => {
    const [source, platform] = key.split('\u0000')
    return {
      source, platform, reason: entry.reason, at: entry.at, expiresAt: entry.expiresAt,
      songs: Object.keys(entry.songs),
    }
  })
}

/**
 * 这首歌在这个 `源×平台` 上是否记过假音频（同步，热路径用）。
 * 缓存未加载时返回 false 并在后台触发加载——启动时 `ensureFakeMarksLoaded` 已先跑过。
 */
export function isFakeMarkedForSong(
  source: string,
  platform: string,
  songUid: string | null | undefined
): boolean {
  if (!source || !platform || !songUid) return false
  if (!cache) {
    void ensureLoaded().catch(() => {})
    return false
  }
  const key = keyOf(source, platform)
  const entry = cache.get(key)
  if (!entry) return false
  const now = Date.now()
  if (entry.expiresAt <= now) {
    cache.delete(key)
    return false
  }
  const song = entry.songs?.[songUid]
  return !!song && song.at + FAKE_MARK_TTL_MS > now
}

/**
 * 启动时把持久假音频标记注入健康账本冷却先验（60s 档）。
 * 只走 `seedCooldown`：已有实测冷却不会被覆盖，冷却到期照常半开，一次真实成功即恢复。
 */
export async function seedCooldownFromFakeMarks(): Promise<number> {
  const map = await ensureLoaded()
  prune()
  let seeded = 0
  for (const [key, entry] of map) {
    const [source, platform] = key.split('\u0000')
    if (!source || !platform) continue
    sourceHealth.seedCooldown(source, platform, {
      hangLike: false,
      reason: `近期真实流量记到假音频：${entry.reason || '原因未记'}`.slice(0, 120),
    })
    seeded++
  }
  if (seeded > 0) {
    logger.info(`[source-fake-marks] 已按持久假音频标记给 ${seeded} 个 源×平台 注入冷却先验`)
  }
  return seeded
}

/** 仅供单测：清空内存缓存与写入队列（模拟进程重启） */
export function _resetFakeMarksForTest(): void {
  cache = null
  loadPromise = null
  queue = Promise.resolve()
}
