import { beforeEach, describe, expect, it, vi } from 'vitest'

const { getStorageSongmidForMusicInfo, prisma } = vi.hoisted(() => ({
  getStorageSongmidForMusicInfo: vi.fn((mi: { songmid: string }) => mi.songmid),
  prisma: {
    musicInfo: { findMany: vi.fn() },
    playHistory: { findMany: vi.fn() },
    favorite: { findMany: vi.fn() },
    playlist: { findMany: vi.fn() },
    playlistEntry: { findMany: vi.fn() },
    songTag: { findMany: vi.fn() },
  },
}))

vi.mock('@/lib/db', () => ({ getStorageSongmidForMusicInfo, prisma }))
vi.mock('@/lib/search-config', () => ({ getSearchSources: vi.fn(() => ['tx', 'wy']) }))
vi.mock('@/lib/logger', () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))

const {
  splitSinger, hashSeed, mulberry32, dayKey, recencyDecay, songIdentity,
  rankCandidates, buildAffinityContext, guessYouLike, shuffle,
  insertExplorations,
} = await import('./guess-service')
const { clearTagIndexCache } = await import('./song-tag')

import type { MusicInfo } from '@/lib/types/music'

/** 构造最小合法 MusicInfo */
function mi(over: Partial<MusicInfo> & { name: string; singer: string; songmid: string }): MusicInfo {
  return {
    source: 'wy',
    interval: '200',
    types: [],
    _types: {} as MusicInfo['_types'],
    typeUrl: {},
    ...over,
  } as MusicInfo
}

describe('splitSinger', () => {
  it('按顿号/逗号/分号/feat 拆分并去空格去重', () => {
    expect(splitSinger('周杰伦、费玉清')).toEqual(['周杰伦', '费玉清'])
    expect(splitSinger('A, B；C;D')).toEqual(['A', 'B', 'C', 'D'])
    expect(splitSinger('A feat. B')).toEqual(['A', 'B'])
    expect(splitSinger('A feat B')).toEqual(['A', 'B'])
    expect(splitSinger('A、A')).toEqual(['A'])
    expect(splitSinger('  A  、  B ')).toEqual(['A', 'B'])
  })

  it('不按斜杠拆分（保护 AC/DC 这类乐队名），空值返回空数组', () => {
    expect(splitSinger('AC/DC')).toEqual(['AC/DC'])
    expect(splitSinger(null)).toEqual([])
    expect(splitSinger('')).toEqual([])
    expect(splitSinger('、、')).toEqual([])
  })
})

describe('songIdentity', () => {
  it('忽略大小写/空格/分隔标点，跨音源副本得到同标识', () => {
    expect(songIdentity({ name: '恼人的秋风 (Live)', singer: '那英、肖战' }))
      .toBe(songIdentity({ name: '恼人的秋风(Live)', singer: '那英，肖战' }))
    expect(songIdentity({ name: 'A', singer: 'X' })).not.toBe(songIdentity({ name: 'A', singer: 'Y' }))
    expect(songIdentity({ name: 'A', singer: 'X' })).not.toBe(songIdentity({ name: 'B', singer: 'X' }))
  })
})

describe('mulberry32 / hashSeed / dayKey / recencyDecay', () => {
  it('同种子序列一致，不同种子序列不同', () => {
    const a1 = mulberry32(hashSeed('user:2026-09-08'))
    const a2 = mulberry32(hashSeed('user:2026-09-08'))
    const b = mulberry32(hashSeed('user:2026-09-09'))
    const s1 = [a1(), a1(), a1()]
    const s2 = [a2(), a2(), a2()]
    const s3 = [b(), b(), b()]
    expect(s1).toEqual(s2)
    expect(s1).not.toEqual(s3)
  })

  it('dayKey 用服务器本地时区', () => {
    expect(dayKey(new Date(2026, 8, 8, 23, 59, 59))).toBe('2026-09-08')
    expect(dayKey(new Date(2026, 0, 1, 0, 0, 0))).toBe('2026-01-01')
  })

  it('recencyDecay：当天为 1，半衰期 14 天后约 0.5，未来时间按 0 天算', () => {
    const now = new Date(2026, 8, 8, 12, 0, 0)
    expect(recencyDecay(now, now)).toBeCloseTo(1)
    expect(recencyDecay(new Date(now.getTime() - 14 * 86_400_000), now)).toBeCloseTo(0.5, 5)
    expect(recencyDecay(new Date(now.getTime() + 86_400_000), now)).toBe(1)
  })
})

describe('shuffle', () => {
  it('同种子同序，不修改原数组', () => {
    const src = [1, 2, 3, 4, 5]
    const a = shuffle(src, mulberry32(42))
    const b = shuffle(src, mulberry32(42))
    expect(a).toEqual(b)
    expect(src).toEqual([1, 2, 3, 4, 5])
  })

  it('不同种子产生不同排列，但元素集合不变', () => {
    const src = Array.from({ length: 50 }, (_, i) => i)
    const a = shuffle(src, mulberry32(1))
    const b = shuffle(src, mulberry32(2))
    expect(a).not.toEqual(b)
    expect([...a].sort((x, y) => x - y)).toEqual(src)
    expect([...b].sort((x, y) => x - y)).toEqual(src)
  })
})

describe('rankCandidates', () => {
  const ctx = {
    artistAffinity: new Map([['周杰伦', 5], ['费玉清', 2], ['那英', 3], ['薛之谦', 4]]),
    albumAffinity: new Map([['范特西', 2]]),
    knownUids: new Set(['wy-known']),
    knownIdentities: new Set<string>(),
    personalized: true,
  }

  it('按亲和度排序，理由取亲和度最高的匹配歌手，无匹配的歌被丢弃', () => {
    const cands = [
      mi({ name: '双截棍', singer: '周杰伦', songmid: 'a' }),
      mi({ name: '千里之外', singer: '周杰伦、费玉清', songmid: 'b' }),
      mi({ name: '无关的歌', singer: '陌生人', songmid: 'c' }),
    ]
    const ranked = rankCandidates(cands, ctx, 'u1')
    // 千里之外匹配到 5+2=7 高于双截棍的 5（jitter 幅度 2 不足以逆转）
    expect(ranked[0].name).toBe('千里之外')
    expect(ranked[0].reason).toBe('因为你常听 周杰伦')
    expect(ranked[0].uid).toBe('wy-b')
    expect(ranked.map(s => s.name)).not.toContain('无关的歌')
  })

  it('剔除已知的歌；includePlayed 时不剔除', () => {
    const cands = [
      mi({ name: '历史里听过', singer: '周杰伦', songmid: 'known' }),
      mi({ name: '新歌', singer: '周杰伦', songmid: 'fresh' }),
    ]
    // 两首同亲和度，jitter 会打乱二者相对顺序，按集合断言
    expect(rankCandidates(cands, ctx, 'u1').map(s => s.name).sort()).toEqual(['新歌'])
    expect(rankCandidates(cands, ctx, 'u1', undefined, { includePlayed: true }).map(s => s.name).sort()).toEqual([
      '历史里听过', '新歌',
    ])
  })

  it('同一首歌多副本只保留一份，优先保留有封面的副本', () => {
    const cands = [
      mi({ name: '恼人的秋风', singer: '那英', songmid: 'kg-a' }),
      mi({ name: '恼人的秋风', singer: '那英', songmid: 'kg-b' }),
      mi({ name: '恼人的秋风', singer: '那英', songmid: 'c', source: 'wy', img: 'http://x/1.jpg' }),
    ]
    const ranked = rankCandidates(cands, ctx, 'u1')
    expect(ranked).toHaveLength(1)
    expect(ranked[0].uid).toBe('wy-c') // 有封面的副本胜出
  })

  it('听过某首歌后，其它音源的同一首也被剔除；includePlayed 时放开', () => {
    const played = mi({ name: '演员', singer: '薛之谦', songmid: 'wy-1' })
    const ctxWithKnown = {
      ...ctx,
      knownUids: new Set(['wy-1', 'kg-2']),
      knownIdentities: new Set([songIdentity(played)]),
    }
    const cands = [
      mi({ name: '演员', singer: '薛之谦', songmid: 'kg-2' }), // 另一音源的同一首
      mi({ name: '别的歌', singer: '薛之谦', songmid: 'kg-3' }),
    ]
    expect(rankCandidates(cands, ctxWithKnown, 'u1').map(s => s.name)).toEqual(['别的歌'])
    const incl = rankCandidates(cands, ctxWithKnown, 'u1', undefined, { includePlayed: true })
    expect(incl.map(s => s.name).sort()).toEqual(['别的歌', '演员'])
  })

  it('歌手多样性：高亲和歌手在前排最多 2 首，被卡的歌补在榜尾而不是丢弃', () => {
    // 甲(亲和5) 3 首 + 乙(亲和1) 1 首：分数差远超 jitter 幅度，
    // 顺序可预期 = [甲, 甲, 乙, 甲(被上限延后的那首)]
    const cands = [
      mi({ name: '甲一', singer: '甲', songmid: 'j1' }),
      mi({ name: '甲二', singer: '甲', songmid: 'j2' }),
      mi({ name: '甲三', singer: '甲', songmid: 'j3' }),
      mi({ name: '乙一', singer: '乙', songmid: 'y1' }),
    ]
    const artistCtx = {
      ...ctx,
      artistAffinity: new Map([['甲', 5], ['乙', 1]]),
    }
    const ranked = rankCandidates(cands, artistCtx, 'u1')
    expect(ranked).toHaveLength(4)
    expect(ranked.slice(0, 2).every(s => s.singer === '甲')).toBe(true)
    expect(ranked[2].singer).toBe('乙')
    expect(ranked[3].singer).toBe('甲')
    // 单歌手画像不再被截断到 2 首
    const onlyA = rankCandidates(['1', '2', '3'].map(n => mi({ name: `歌${n}`, singer: '甲', songmid: n })), artistCtx, 'u1')
    expect(onlyA).toHaveLength(3)
  })

  it('专辑加成参与排序', () => {
    const cands = [
      mi({ name: '别的专辑', singer: '周杰伦', songmid: 'x' }),
      mi({ name: '范特西同专', singer: '周杰伦', songmid: 'y', albumName: '范特西' }),
    ]
    // 专辑 +2，同样来自周杰伦，加成后应排前面
    const ranked = rankCandidates(cands, ctx, 'u1')
    expect(ranked[0].name).toBe('范特西同专')
  })

  it('同用户同日期结果可复现', () => {
    const cands = ['a', 'b', 'c', 'd', 'e'].map(n =>
      mi({ name: `歌-${n}`, singer: '周杰伦', songmid: n }),
    )
    const r1 = rankCandidates(cands, ctx, 'u1', '2026-09-08')
    const r2 = rankCandidates(cands, ctx, 'u1', '2026-09-08')
    expect(r1.map(s => s.uid)).toEqual(r2.map(s => s.uid))
  })
})

describe('buildAffinityContext', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    prisma.musicInfo.findMany.mockResolvedValue([])
    prisma.playHistory.findMany.mockResolvedValue([])
    prisma.favorite.findMany.mockResolvedValue([])
    prisma.playlist.findMany.mockResolvedValue([])
    prisma.songTag.findMany.mockResolvedValue([])
    clearTagIndexCache()
  })

  it('播放/收藏/歌单三类信号加权，并收集 knownUids', async () => {
    const played = mi({ name: '常听的', singer: 'A、B', songmid: 'p1' })
    const fav = mi({ name: '收藏的', singer: 'C', songmid: 'f1', albumName: '专辑X' })
    const pl = mi({ name: '歌单里的', singer: 'D', songmid: 'pl1' })
    prisma.playHistory.findMany.mockResolvedValue([
      { id: 1, musicInfoId: 11, songmid: 'wy-p1', playCount: 3, playedAt: new Date() },
    ])
    prisma.musicInfo.findMany
      .mockResolvedValueOnce([{ id: 11, source: 'wy', songmid: 'p1', data: JSON.stringify(played) }])
      .mockResolvedValueOnce([{ source: 'wy', songmid: 'f1', data: JSON.stringify(fav) }])
      .mockResolvedValueOnce([{ id: 31, source: 'wy', songmid: 'pl1', data: JSON.stringify(pl) }])
    prisma.favorite.findMany.mockResolvedValue([{ itemId: 'wy-f1' }])
    prisma.playlist.findMany.mockResolvedValue([{ id: 100 }])
    prisma.playlistEntry.findMany.mockResolvedValue([{ id: 1, musicInfoId: 31, songmid: 'wy-pl1' }])

    const ctx = await buildAffinityContext('u1', 1)
    expect(ctx.personalized).toBe(true)
    // 播放 3 次、刚发生：ln(4) ≈ 1.386
    expect(ctx.artistAffinity.get('A')).toBeCloseTo(Math.log(4), 3)
    expect(ctx.artistAffinity.get('B')).toBeCloseTo(Math.log(4), 3)
    expect(ctx.artistAffinity.get('C')).toBe(5)
    expect(ctx.artistAffinity.get('D')).toBe(3)
    // knownUids：历史 songmid + 收藏 itemId + 歌单曲目（songmid 与推导 uid 两份）
    expect(ctx.knownUids).toEqual(new Set(['wy-p1', 'wy-f1', 'wy-pl1']))
    // 专辑加成随歌曲分缩放：收藏分 5 → 2 × ln(1+5)（v1 是固定 2）
    expect(ctx.albumAffinity.get('专辑X')).toBeCloseTo(2 * Math.log(6), 3)
    // 跨副本已知歌标识同步收集
    expect(ctx.knownIdentities).toEqual(new Set([songIdentity(played), songIdentity(fav), songIdentity(pl)]))
  })

  it('无任何信号时 personalized=false', async () => {
    const ctx = await buildAffinityContext('nobody', 2)
    expect(ctx.personalized).toBe(false)
    expect(ctx.artistAffinity.size).toBe(0)
  })

  it('v2 跨副本合并：同一首歌两个音源的播放合并为一条歌曲信号', async () => {
    const kwCopy = mi({ name: '晴天', singer: '周杰伦', songmid: 'kw1', source: 'kw', img: 'http://x/kw.jpg' })
    const wyCopy = mi({ name: '晴天', singer: '周杰伦', songmid: 'w1', source: 'wy' })
    const t1 = new Date('2026-09-01T10:00:00Z')
    const t2 = new Date('2026-09-05T10:00:00Z')
    prisma.playHistory.findMany.mockResolvedValue([
      { id: 1, musicInfoId: 11, songmid: 'kw-kw1', playCount: 5, playedAt: t1 },
      { id: 2, musicInfoId: 12, songmid: 'wy-w1', playCount: 3, playedAt: t2 },
    ])
    prisma.musicInfo.findMany.mockResolvedValueOnce([
      { id: 11, source: 'kw', songmid: 'kw1', data: JSON.stringify(kwCopy) },
      { id: 12, source: 'wy', songmid: 'w1', data: JSON.stringify(wyCopy) },
    ])

    const ctx = await buildAffinityContext('merge-user', 8)
    // 合并后 totalPlays=8：ln(9)，而不是逐行累加的 ln(6)+ln(4)（副本不再分散计权）
    expect(ctx.artistAffinity.get('周杰伦')).toBeCloseTo(Math.log(9) * recencyDecay(t2), 3)
    // 已知歌曲先按行收齐：解析失败/另一音源的副本也照常排除
    expect(ctx.knownUids).toEqual(new Set(['kw-kw1', 'wy-w1']))
  })

  it('v2 收藏同一首歌的多份副本只计一次显式权重', async () => {
    const f1 = mi({ name: '收藏歌', singer: 'C', songmid: 'f1', source: 'wy' })
    const f2 = mi({ name: '收藏歌', singer: 'C', songmid: 'f2', source: 'kg' })
    prisma.favorite.findMany.mockResolvedValue([{ itemId: 'wy-f1' }, { itemId: 'kg-f2' }])
    // 空历史不触发查询，第一次 findMany 是收藏的 uid 批量解析
    prisma.musicInfo.findMany.mockResolvedValueOnce([
      { source: 'wy', songmid: 'f1', data: JSON.stringify(f1) },
      { source: 'kg', songmid: 'f2', data: JSON.stringify(f2) },
    ])

    const ctx = await buildAffinityContext('fav-dup-user', 9)
    expect(ctx.artistAffinity.get('C')).toBe(5) // v1 会是 10
    // 两份副本都进 knownUids，跨副本排除不受去重计权影响
    expect(ctx.knownUids).toEqual(new Set(['wy-f1', 'kg-f2']))
  })

  it('v2 播放行缺失 musicInfoId 时按 songmid 兜底解析', async () => {
    const orphan = mi({ name: '孤儿歌', singer: 'O', songmid: 'orphan', source: 'wy' })
    prisma.playHistory.findMany.mockResolvedValue([
      { id: 1, musicInfoId: null, songmid: 'wy-orphan', playCount: 4, playedAt: new Date() },
    ])
    // 没有 id 可查，第一次 findMany 就是 uid 兜底
    prisma.musicInfo.findMany.mockResolvedValueOnce([
      { source: 'wy', songmid: 'orphan', data: JSON.stringify(orphan) },
    ])

    const ctx = await buildAffinityContext('orphan-user', 10)
    expect(ctx.personalized).toBe(true)
    expect(ctx.artistAffinity.get('O')).toBeCloseTo(Math.log(5), 3)
  })
})

describe('guessYouLike', () => {
  // 注意：服务模块内的每日缓存按 username 记忆，每个用例须用不同用户名避免串扰
  beforeEach(() => {
    vi.clearAllMocks()
    prisma.musicInfo.findMany.mockResolvedValue([])
    prisma.playHistory.findMany.mockResolvedValue([])
    prisma.favorite.findMany.mockResolvedValue([])
    prisma.playlist.findMany.mockResolvedValue([])
    prisma.songTag.findMany.mockResolvedValue([])
    clearTagIndexCache()
  })

  /** 兜底池查询路由：白名单查询 vs 全库补足查询（其余调用一律视为测试错误） */
  function mockFallbackPool(wlRows: unknown[], libRows: unknown[]) {
    prisma.musicInfo.findMany.mockImplementation(async (args?: {
      where?: { isRecommended?: boolean; id?: { notIn?: number[] } }
    }) => {
      if (args?.where?.isRecommended === true) return wlRows
      if (args?.where?.id?.notIn) return libRows
      throw new Error('意外的 musicInfo.findMany 调用')
    })
  }

  function rowOf(id: number, source: string, songmid: string, name: string) {
    return {
      id, source, songmid,
      data: JSON.stringify(mi({ source, name, singer: `歌手-${name}`, songmid })),
    }
  }

  it('冷启动兜底：白名单优先、全库补齐，当日刷新不变、翻页不重叠', async () => {
    // 模拟生产现状：白名单 20 首（全 wy 源），全库另有 90 首 tx
    const wlRows = Array.from({ length: 20 }, (_, i) => rowOf(i + 1, 'wy', `w${i}`, `白${i}`))
    const libRows = Array.from({ length: 90 }, (_, i) => rowOf(1000 + i, 'tx', `t${i}`, `库${i}`))
    mockFallbackPool(wlRows, libRows)

    const p1a = await guessYouLike('cold-user', 3, { size: 15, page: 1 })
    const p1b = await guessYouLike('cold-user', 3, { size: 15, page: 1 })
    const p2 = await guessYouLike('cold-user', 3, { size: 15, page: 2 })

    expect(p1a.personalized).toBe(false)
    expect(p1a.list).toHaveLength(15)
    expect(p1a.list[0].reason).toBe('为你随机推荐')
    expect(p1b.list).toEqual(p1a.list) // 同日刷新不变
    expect(p1b.personalized).toBe(false) // 缓存命中不丢失兜底标记
    expect(p2.list).toHaveLength(15)
    const uids1 = new Set(p1a.list.map(s => s.uid))
    expect(p2.list.every(s => !uids1.has(s.uid))).toBe(true) // 翻页不重叠
    // 白名单查询 + 全库补足查询各一次，之后全部走当日缓存
    expect(prisma.musicInfo.findMany).toHaveBeenCalledTimes(2)
    const topUp = prisma.musicInfo.findMany.mock.calls[1][0]
    expect(topUp.where.id.notIn).toEqual(wlRows.map(r => r.id))
    expect(topUp.take).toBe(80)
  })

  it('兜底池内同曲多副本只保留一份（优先有封面）', async () => {
    const wlRows = [
      rowOf(1, 'kg', 'k1', '重复歌'), // 无封面副本
      {
        id: 2, source: 'wy', songmid: 'w1',
        data: JSON.stringify(mi({ name: '重复歌', singer: '歌手-重复歌', songmid: 'w1', img: 'http://x/2.jpg' })),
      },
      rowOf(3, 'tx', 't1', '独立歌'),
    ]
    mockFallbackPool(wlRows, [])
    const r = await guessYouLike('dup-pool', 7, { size: 15 })
    expect(r.list.filter(s => s.name === '重复歌')).toHaveLength(1)
    expect(r.list.find(s => s.name === '重复歌')?.uid).toBe('wy-w1')
    expect(r.list.some(s => s.name === '独立歌')).toBe(true)
  })

  it('白名单已达池目标时不再查全库', async () => {
    const wlRows = Array.from({ length: 100 }, (_, i) => rowOf(i + 1, 'wy', `w${i}`, `白${i}`))
    mockFallbackPool(wlRows, [])
    const r = await guessYouLike('rich-wl', 5, { size: 15, page: 2 })
    expect(r.personalized).toBe(false)
    expect(r.list).toHaveLength(15)
    expect(prisma.musicInfo.findMany).toHaveBeenCalledTimes(1)
    expect(r.date).toBe(dayKey())
  })

  it('兜底池为空时返回空列表不抛错', async () => {
    mockFallbackPool([], [])
    const r = await guessYouLike('empty-lib', 6, { size: 15 })
    expect(r.personalized).toBe(false)
    expect(r.list).toEqual([])
  })

  it('有画像时召回排序并分页；同日第二次调用走缓存不再查库', async () => {
    const rows = ['1', '2', '3', '4', '5'].map(n => ({
      source: 'wy', songmid: n, data: JSON.stringify(mi({ name: `歌${n}`, singer: '歌手甲', songmid: n })),
    }))
    prisma.playHistory.findMany.mockResolvedValue([
      { id: 1, musicInfoId: 11, songmid: 'wy-h1', playCount: 2, playedAt: new Date() },
    ])
    // 第一次 findMany 是画像取历史歌曲详情，第二次是召回候选
    prisma.musicInfo.findMany
      .mockResolvedValueOnce([{ id: 11, source: 'wy', songmid: 'h1', data: JSON.stringify(mi({ name: '历史歌', singer: '歌手甲', songmid: 'h1' })) }])
      .mockResolvedValue(rows)

    const first = await guessYouLike('cached-user', 4, { size: 2, page: 1 })
    expect(first.personalized).toBe(true)
    expect(first.list).toHaveLength(2)
    expect(first.list[0].reason).toBe('因为你常听 歌手甲')

    const second = await guessYouLike('cached-user', 4, { size: 2, page: 2 })
    // 第二页取到剩下的歌，且未再触发 prisma 查询（走每日缓存）
    expect(second.list).toHaveLength(2)
    expect(second.list.map(s => s.name)).not.toEqual(first.list.map(s => s.name))
    expect(prisma.playHistory.findMany).toHaveBeenCalledTimes(1)
  })

  it('画像稀疏时榜单枯竭，用兜底池补足到 size 且不混入已知歌/重复歌', async () => {
    // 画像：仅 1 条收藏（碎碎念-队长），召回只回来 3 首候选
    const fav = mi({ name: '碎碎念', singer: '队长', songmid: 's1', source: 'tx' })
    prisma.favorite.findMany.mockResolvedValue([{ itemId: 'tx-s1' }])
    const recallRows = ['a', 'b', 'c'].map(n => ({
      source: 'wy', songmid: n,
      data: JSON.stringify(mi({ name: `召回歌${n}`, singer: '队长', songmid: n })),
    }))
    // 兜底池：含收藏歌的跨源副本（knownIdentities 剔除）、与召回歌 c 同曲的副本
    //（榜内已有同曲剔除），其余 12 首可补；3 + 12 = size(15)
    const wlRows = [
      { id: 1, source: 'tx', songmid: 's9', data: JSON.stringify(mi({ name: '碎碎念', singer: '队长', songmid: 's9', source: 'tx' })) },
      { id: 2, source: 'wy', songmid: 'c', data: JSON.stringify(mi({ name: '召回歌c', singer: '队长', songmid: 'c' })) },
      ...Array.from({ length: 12 }, (_, i) => ({
        id: 10 + i, source: 'wy', songmid: `p${i}`,
        data: JSON.stringify(mi({ name: `补${i}`, singer: `路人${i}`, songmid: `p${i}` })),
      })),
    ]
    prisma.musicInfo.findMany.mockImplementation(async (args?: {
      where?: { OR?: Array<Record<string, unknown>>; isRecommended?: boolean; id?: { notIn?: number[] } }
    }) => {
      // 收藏 uid 解析（source+songmid 复合键）与召回（singer contains）都是 OR 查询，按键形区分
      const or = args?.where?.OR
      if (or) {
        return or.some(cl => 'singer' in cl)
          ? recallRows
          : [{ source: 'tx', songmid: 's1', data: JSON.stringify(fav) }]
      }
      if (args?.where?.isRecommended === true) return wlRows
      if (args?.where?.id?.notIn) return []
      throw new Error('意外的 musicInfo.findMany 调用')
    })

    const r = await guessYouLike('sparse-user', 8, { size: 15 })
    expect(r.personalized).toBe(true)
    expect(r.list).toHaveLength(15)
    // 前 3 首来自画像召回，后 12 首为随机补足
    expect(r.list.slice(0, 3).every(s => s.reason === '因为你常听 队长')).toBe(true)
    const tail = r.list.slice(3)
    expect(tail).toHaveLength(12)
    expect(tail.every(s => s.reason === '为你随机推荐')).toBe(true)
    expect(tail.map(s => s.name).sort()).toEqual(Array.from({ length: 12 }, (_, i) => `补${i}`).sort())
    // 收藏歌的跨源副本不因补足混入；全榜 uid 不重复
    expect(r.list.filter(s => s.name === '碎碎念')).toHaveLength(0)
    expect(new Set(r.list.map(s => s.uid)).size).toBe(15)

    // 同日缓存生效：第二次调用不再查库
    const calls = prisma.musicInfo.findMany.mock.calls.length
    await guessYouLike('sparse-user', 8, { size: 15 })
    expect(prisma.musicInfo.findMany.mock.calls.length).toBe(calls)
  })
})

describe('rankCandidates v3：专辑路与标签路', () => {
  const emptyCtx = {
    artistAffinity: new Map<string, number>(),
    albumAffinity: new Map<string, number>(),
    knownUids: new Set<string>(),
    knownIdentities: new Set<string>(),
    personalized: true,
  }

  it('只命中专辑的歌不再被 reason 过滤误杀，理由为专辑文案', () => {
    const ctx = { ...emptyCtx, artistAffinity: new Map([['周杰伦', 5]]), albumAffinity: new Map([['范特西', 2]]) }
    const cands = [
      mi({ name: '专辑里的歌', singer: '陌生人', songmid: 'a', albumName: '范特西' }),
      mi({ name: '无关的歌', singer: '陌生人', songmid: 'b' }),
    ]
    const ranked = rankCandidates(cands, ctx, 'u1')
    expect(ranked.map(s => s.name)).toEqual(['专辑里的歌'])
    expect(ranked[0].reason).toBe('因为你常听专辑《范特西》')
  })

  it('标签命中：无歌手/专辑匹配时按标签分排序并显示标签理由', () => {
    const cands = [
      mi({ name: '流行歌', singer: '甲', songmid: 'a' }),
      mi({ name: '摇滚歌', singer: '乙', songmid: 'b' }),
      mi({ name: '没命中', singer: '丙', songmid: 'c' }),
    ]
    const hints = new Map([
      [songIdentity(cands[0]), { score: 6, reason: '因为你常听华语流行' }],
      [songIdentity(cands[1]), { score: 1, reason: '因为你常听摇滚歌' }],
    ])
    const ranked = rankCandidates(cands, emptyCtx, 'u1', '2026-09-08', { tagHints: hints })
    expect(ranked.map(s => s.name)).toEqual(['流行歌', '摇滚歌'])
    expect(ranked[0].reason).toBe('因为你常听华语流行')
    expect(ranked[1].reason).toBe('因为你常听摇滚歌')
  })

  it('同一标签理由在榜内最多 15 首，超出硬上限的部分丢弃', () => {
    const cands = Array.from({ length: 20 }, (_, i) =>
      mi({ name: `流行${i}`, singer: `歌手${i}`, songmid: `t${i}` }),
    )
    const hints = new Map(
      cands.map(c => [songIdentity(c), { score: 5, reason: '因为你常听流行歌' }] as const),
    )
    const ranked = rankCandidates(cands, emptyCtx, 'u1', '2026-09-08', { tagHints: hints })
    expect(ranked).toHaveLength(15)
    expect(ranked.every(s => s.reason === '因为你常听流行歌')).toBe(true)
  })

  it('v3.1 统一排序：歌手溢出按衰减分与标签候选交错，不再倒挂；歌手整榜上限 6', () => {
    const artistSongs = Array.from({ length: 8 }, (_, i) =>
      mi({ name: `甲${i}`, singer: '甲', songmid: `a${i}` }),
    )
    const tagSongs = Array.from({ length: 18 }, (_, i) =>
      mi({ name: `标签${i}`, singer: `乙${i}`, songmid: `t${i}` }),
    )
    const ctx = { ...emptyCtx, artistAffinity: new Map([['甲', 20]]) }
    const hints = new Map(
      tagSongs.map(c => [songIdentity(c), { score: 2, reason: '因为你常听华语流行' }] as const),
    )
    const ranked = rankCandidates([...artistSongs, ...tagSongs], ctx, 'u1', '2026-09-08', { tagHints: hints })
    // 歌手硬上限 6 首 + 标签理由硬上限 15 首 = 21 首
    expect(ranked).toHaveLength(21)
    expect(ranked.filter(s => s.singer === '甲')).toHaveLength(6)
    expect(ranked.filter(s => s.reason === '因为你常听华语流行')).toHaveLength(15)
    // 前 2 首是歌手核心区
    expect(ranked.slice(0, 2).every(s => s.singer === '甲')).toBe(true)
    // 歌手溢出（有效分 ≈ raw×0.1）与标签候选（2~4 分）交错，而不是全部堆在榜尾
    const overflowIdx = ranked
      .map((s, i) => (s.singer === '甲' ? i : -1))
      .filter(i => i >= 2)
    expect(overflowIdx[0]).toBeLessThan(ranked.length - 1)
    expect(ranked[ranked.length - 1].reason).toBe('因为你常听华语流行')
  })

  it('全局软配额：有其它候选时标签 ≤ 15% 榜位（30 首）、外部相似 ≤ 20%（40 首）；榜单未满时允许回填', () => {
    // 260 首歌手候选（每人 1 首，避免歌手上限干扰）作填充，让榜能填满 200
    const artistCands = Array.from({ length: 260 }, (_, i) =>
      mi({ name: `歌手歌${i}`, singer: `歌手${i}`, songmid: `ar${i}` }),
    )
    const ctx = {
      ...emptyCtx,
      artistAffinity: new Map(artistCands.map((_, i) => [`歌手${i}`, 1] as const)),
    }

    // 60 首各自不同标签理由 + 260 歌手 → 榜 200 中标签配额 30 生效
    const tagCands = Array.from({ length: 60 }, (_, i) =>
      mi({ name: `标${i}`, singer: `手${i}`, songmid: `tg${i}` }),
    )
    const tagHints = new Map(
      tagCands.map((c, i) => [songIdentity(c), { score: 3, reason: `因为你常听曲风${i}`, source: 'tag' as const }] as const),
    )
    const rankedTag = rankCandidates([...artistCands, ...tagCands], ctx, 'u1', '2026-09-08', { tagHints })
    expect(rankedTag).toHaveLength(200)
    expect(rankedTag.filter(s => s.reason.startsWith('因为你常听曲风'))).toHaveLength(30)

    // 60 首各自不同外部理由 + 260 歌手 → 外部配额 40 生效
    const extCands = Array.from({ length: 60 }, (_, i) =>
      mi({ name: `外${i}`, singer: `手${i}`, songmid: `ex${i}` }),
    )
    const extHints = new Map(
      extCands.map((c, i) => [
        songIdentity(c),
        { score: 3, reason: `因为你常听《种子${i}》`, source: 'external' as const },
      ] as const),
    )
    const rankedExt = rankCandidates([...artistCands, ...extCands], ctx, 'u1', '2026-09-08', { tagHints: extHints })
    expect(rankedExt).toHaveLength(200)
    expect(rankedExt.filter(s => s.reason.startsWith('因为你常听《种子'))).toHaveLength(40)

    // 没有其它候选时，配额外的标签候选回填，不浪费榜位（60 首全部保留）
    expect(rankCandidates(tagCands, emptyCtx, 'u1', '2026-09-08', { tagHints })).toHaveLength(60)
  })

  it('曲风多样性：标签候选按主曲风限流（同一曲风 ≤ 标签配额的 50%），次要曲风补位', () => {
    // 260 首歌手候选把榜填满，避免软回填干扰配额断言
    const artistCands = Array.from({ length: 260 }, (_, i) =>
      mi({ name: `歌手歌${i}`, singer: `歌手${i}`, songmid: `ar${i}` }),
    )
    const ctx = {
      ...emptyCtx,
      artistAffinity: new Map(artistCands.map((_, i) => [`歌手${i}`, 1] as const)),
    }
    const popCands = Array.from({ length: 20 }, (_, i) =>
      mi({ name: `流行${i}`, singer: `甲${i}`, songmid: `pg${i}` }),
    )
    const rockCands = Array.from({ length: 20 }, (_, i) =>
      mi({ name: `摇滚${i}`, singer: `乙${i}`, songmid: `rg${i}` }),
    )
    const hints = new Map([
      ...popCands.map((c, i) => [songIdentity(c), { score: 3, reason: `因为你常听流行歌${i}`, source: 'tag' as const, genre: '流行' }] as const),
      ...rockCands.map((c, i) => [songIdentity(c), { score: 2, reason: `因为你常听摇滚歌${i}`, source: 'tag' as const, genre: '摇滚' }] as const),
    ])
    const ranked = rankCandidates([...artistCands, ...popCands, ...rockCands], ctx, 'u1', '2026-09-08', { tagHints: hints })
    expect(ranked).toHaveLength(200)
    // 标签配额 30，单曲风上限 15：流行只进 15 首，剩下 15 首由摇滚补位
    expect(ranked.filter(s => s.reason.startsWith('因为你常听流行歌'))).toHaveLength(15)
    expect(ranked.filter(s => s.reason.startsWith('因为你常听摇滚歌'))).toHaveLength(15)
  })

  it('外部相似理由：同一理由最多 8 首，理由文案按外部提示保留', () => {
    const cands = Array.from({ length: 12 }, (_, i) =>
      mi({ name: `相似${i}`, singer: `歌手${i}`, songmid: `s${i}` }),
    )
    const hints = new Map(
      cands.map(c => [
        songIdentity(c),
        { score: 2.5, reason: '因为你常听《晴天》', source: 'external' as const },
      ] as const),
    )
    const ranked = rankCandidates(cands, emptyCtx, 'u1', '2026-09-08', { tagHints: hints })
    expect(ranked).toHaveLength(8)
    expect(ranked.every(s => s.reason === '因为你常听《晴天》')).toBe(true)
  })
})

describe('insertExplorations', () => {
  const s = (n: string, over?: Partial<MusicInfo>) => ({
    ...mi({ name: `歌${n}`, singer: `手${n}`, songmid: n, ...over }),
    uid: `wy-${n}`,
    reason: `因为你常听 手${n}`,
  })
  const exploreSong = (n: string, over?: Partial<MusicInfo>) => ({ ...s(n, over), reason: '为你探索新风格' })

  it('每 10 首在第 5 位后插 1 首探索歌；重复 uid / 同曲跳过，原榜不丢', () => {
    const ranked = Array.from({ length: 20 }, (_, i) => s(`r${i}`))
    const explore = [
      exploreSong('e1'),
      exploreSong('e1'), // 重复 uid
      exploreSong('r3copy', { name: '歌r3', singer: '手r3' }), // 与榜内 r3 同曲不同副本
      exploreSong('e2'),
    ]
    const out = insertExplorations(ranked, explore)
    expect(out).toHaveLength(22)
    expect(out[5].uid).toBe('wy-e1')
    expect(out[5].reason).toBe('为你探索新风格')
    expect(out[16].uid).toBe('wy-e2')
    // 原榜 20 首一首不少且相对顺序不变
    expect(out.filter(x => x.reason !== '为你探索新风格').map(x => x.uid)).toEqual(ranked.map(x => x.uid))
  })

  it('探索池为空或榜短于 every 时不插', () => {
    const ranked = Array.from({ length: 20 }, (_, i) => s(`r${i}`))
    expect(insertExplorations(ranked, [])).toBe(ranked)
    const short = ranked.slice(0, 9)
    expect(insertExplorations(short, [s('e1')])).toBe(short)
  })
})

describe('v3 曲风画像与标签召回', () => {
  const tagJson = JSON.stringify({
    genre: [['流行', 0.8], ['民谣', 0.2]],
    language: '国语',
    era: '2000s',
    mood: [['抒情', 0.6]],
  })

  beforeEach(() => {
    vi.clearAllMocks()
    prisma.musicInfo.findMany.mockResolvedValue([])
    prisma.playHistory.findMany.mockResolvedValue([])
    prisma.favorite.findMany.mockResolvedValue([])
    prisma.playlist.findMany.mockResolvedValue([])
    prisma.songTag.findMany.mockResolvedValue([])
    clearTagIndexCache()
  })

  it('buildAffinityContext：已知歌的 SongTag 按信号分 × 置信度权重聚合出曲风画像', async () => {
    const played = mi({ name: '晴天', singer: '周杰伦', songmid: 'h1' })
    const playedIdentity = songIdentity(played)
    prisma.playHistory.findMany.mockResolvedValue([
      { id: 1, musicInfoId: 11, songmid: 'wy-h1', playCount: 3, playedAt: new Date() },
    ])
    prisma.musicInfo.findMany.mockResolvedValueOnce([
      { id: 11, source: 'wy', songmid: 'h1', data: JSON.stringify(played) },
    ])
    prisma.songTag.findMany.mockResolvedValue([
      { identity: playedIdentity, tagsJson: tagJson, confidence: 0.9 },
    ])
    const ctx = await buildAffinityContext('tag-profile-user', 11)
    expect(ctx.tagProfile).toBeDefined()
    expect(ctx.tagProfile!.genre.get('流行')).toBeCloseTo(0.8)
    expect(ctx.tagProfile!.genre.get('民谣')).toBeCloseTo(0.2)
    expect(ctx.tagProfile!.language.get('国语')).toBeCloseTo(1)
    expect(ctx.tagProfile!.era.get('2000s')).toBeCloseTo(1)
    expect(ctx.tagProfile!.mood.get('抒情')).toBeCloseTo(1)
  })

  it('标签低置信 / 兜底占位时不生成曲风画像', async () => {
    const played = mi({ name: '冷门歌', singer: '某人', songmid: 'h1' })
    const playedIdentity = songIdentity(played)
    const unknownJson = JSON.stringify({
      genre: [['其他', 1]], language: '其他', era: '未知', mood: [['平静', 0.5]],
    })
    prisma.playHistory.findMany.mockResolvedValue([
      { id: 1, musicInfoId: 11, songmid: 'wy-h1', playCount: 3, playedAt: new Date() },
    ])
    prisma.musicInfo.findMany.mockResolvedValueOnce([
      { id: 11, source: 'wy', songmid: 'h1', data: JSON.stringify(played) },
    ])
    prisma.songTag.findMany.mockResolvedValue([
      { identity: playedIdentity, tagsJson: tagJson, confidence: 0.2 },
    ])
    const low = await buildAffinityContext('tag-low-user', 12)
    expect(low.tagProfile).toBeUndefined()

    prisma.songTag.findMany.mockResolvedValue([
      { identity: playedIdentity, tagsJson: unknownJson, confidence: 0.9 },
    ])
    const unk = await buildAffinityContext('tag-unk-user', 13)
    expect(unk.tagProfile).toBeUndefined()
  })

  it('guessYouLike：画像 + 标签召回端到端，给出组合理由「华语流行」', async () => {
    const played = mi({ name: '晴天', singer: '周杰伦', songmid: 'h1' })
    const cand = mi({ name: '新歌', singer: '某歌手', songmid: 't1' })
    const playedIdentity = songIdentity(played)
    const candIdentity = songIdentity(cand)
    const tagRows = [
      { identity: playedIdentity, tagsJson: tagJson, confidence: 0.9 },
      { identity: candIdentity, tagsJson: tagJson, confidence: 0.9 },
    ]

    prisma.playHistory.findMany.mockResolvedValue([
      { id: 1, musicInfoId: 11, songmid: 'wy-h1', playCount: 1, playedAt: new Date() },
    ])
    prisma.songTag.findMany.mockImplementation(async (args?: {
      where?: { identity?: { in?: string[] }; status?: string }
    }) => {
      const ids = args?.where?.identity?.in
      if (ids) return tagRows.filter(r => ids.includes(r.identity))
      return tagRows
    })
    prisma.musicInfo.findMany.mockImplementation(async (args?: {
      where?: {
        id?: { in?: number[]; notIn?: number[] }
        OR?: unknown[]
        identity?: { in?: string[] }
      }
    }) => {
      const w = args?.where
      if (w?.id?.in) {
        return [{ id: 11, source: 'wy', songmid: 'h1', data: JSON.stringify(played) }]
      }
      if (w?.OR) return [] // 歌手/专辑召回无候选，只靠标签路
      if (w?.identity?.in) {
        return w.identity.in.includes(candIdentity)
          ? [{ source: 'wy', songmid: 't1', data: JSON.stringify(cand) }]
          : []
      }
      return []
    })

    const r = await guessYouLike('tag-recall-user', 21, { size: 10, externalSimilar: false })
    expect(r.personalized).toBe(true)
    const hit = r.list.find(s => s.name === '新歌')
    expect(hit).toBeDefined()
    // 命中 流行+国语+2000s+抒情：理由从真实命中的标签里加权确定性选一个
    expect([
      '因为你常听华语流行',
      '因为你常听流行歌',
      '因为你常听华语歌',
      '因为你常听2000年代的歌',
      '因为你常听抒情的歌',
    ]).toContain(hit!.reason)
  })
})
