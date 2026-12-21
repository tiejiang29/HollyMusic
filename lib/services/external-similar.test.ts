import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { prisma } = vi.hoisted(() => ({
  prisma: {
    musicInfo: { findMany: vi.fn() },
  },
}))

vi.mock('@/lib/db', () => ({ prisma }))
vi.mock('@/lib/logger', () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))

const {
  parseQqSimilar,
  parseQqSearchItems,
  parseWySearchSongs,
  parseWySimilar,
  selectExternalSeeds,
  recallExternalSimilar,
  clearExternalSimilarCache,
} = await import('./external-similar')
const { songIdentity } = await import('@/lib/song-identity')
import type { MusicInfo } from '@/lib/types/music'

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

function jsonResponse(payload: unknown) {
  return { ok: true, json: async () => payload } as unknown as Response
}

describe('external-similar 响应解析', () => {
  it('parseQqSimilar：解析 vecSong 的歌名与多歌手', () => {
    const items = parseQqSimilar({
      req: {
        code: 0,
        data: {
          vecSong: [
            { track: { name: '开始懂了', singer: [{ name: '孙燕姿' }] } },
            { track: { name: '千里之外', singer: [{ name: '周杰伦' }, { name: '费玉清' }] } },
            { track: { name: '', singer: [{ name: '无效' }] } },
          ],
        },
      },
    })
    expect(items).toEqual([
      { name: '开始懂了', singer: '孙燕姿' },
      { name: '千里之外', singer: '周杰伦、费玉清' },
    ])
  })

  it('parseQqSimilar：非 0 code 或坏结构返回空', () => {
    expect(parseQqSimilar({ req: { code: 10000, data: { vecSong: [{ track: { name: 'x', singer: [{ name: 'y' }] } }] } } })).toEqual([])
    expect(parseQqSimilar(null)).toEqual([])
  })

  it('parseQqSearchItems / parseWySearchSongs / parseWySimilar 提取 id 与歌手', () => {
    const qq = parseQqSearchItems({
      a: {
        data: {
          body: {
            item_song: {
              items: [{ id: 97773, name: '晴天', singer: [{ name: '周杰伦' }] }],
            },
          },
        },
      },
    })
    expect(qq).toEqual([{ id: 97773, name: '晴天', singer: '周杰伦' }])

    const wySearch = parseWySearchSongs({
      result: { songs: [{ id: 6452, name: '晴天', ar: [{ name: '周杰伦' }] }] },
    })
    expect(wySearch).toEqual([{ id: 6452, name: '晴天', singer: '周杰伦' }])

    const wySimi = parseWySimilar({
      songs: [{ name: '江南', artists: [{ name: '林俊杰' }] }, { name: '无歌手' }],
    })
    expect(wySimi).toEqual([{ name: '江南', singer: '林俊杰' }])
  })
})

describe('selectExternalSeeds', () => {
  it('先按主歌手去重，不足时再按最多 2 首/歌手补齐', () => {
    const songs = [
      { mi: mi({ name: 'a1', singer: '甲', songmid: '1' }), score: 10 },
      { mi: mi({ name: 'a2', singer: '甲', songmid: '2' }), score: 9 },
      { mi: mi({ name: 'a3', singer: '甲', songmid: '3' }), score: 8 },
      { mi: mi({ name: 'b1', singer: '乙', songmid: '4' }), score: 7 },
      { mi: mi({ name: 'c1', singer: '丙、丁', songmid: '5' }), score: 6 },
    ]
    const seeds = selectExternalSeeds(songs, 3)
    expect(seeds.map(s => s.mi.name)).toEqual(['a1', 'b1', 'c1'])
    // maxSeeds 放宽后第二轮补第 2 首甲，但不会超过 2 首/歌手
    const all = selectExternalSeeds(songs, 10)
    expect(all.map(s => s.mi.name)).toEqual(['a1', 'b1', 'c1', 'a2'])
  })
})

describe('recallExternalSimilar', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    clearExternalSimilarCache()
    prisma.musicInfo.findMany.mockResolvedValue([])
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('QQ 为主：tx 种子直接用 songId 调 GetSimilarSongs，映射回本地曲库并生成理由', async () => {
    const seedMi = mi({ source: 'tx', songmid: '0039MnYb0qxYhV', songId: 97773, name: '晴天', singer: '周杰伦' })
    const localA = mi({ source: 'wy', songmid: 'l1', name: '开始懂了', singer: '孙燕姿' })
    const localB = mi({ source: 'tx', songmid: 'l2', name: '怎样', singer: '戴佩妮' })
    const localRows = [
      { source: 'wy', songmid: 'l1', data: JSON.stringify(localA) },
      { source: 'tx', songmid: 'l2', data: JSON.stringify(localB) },
    ]
    prisma.musicInfo.findMany.mockImplementation(async (args?: { where?: { identity?: { in?: string[] } } }) => {
      const ids = args?.where?.identity?.in ?? []
      return localRows.filter(r => ids.includes(songIdentity(JSON.parse(r.data) as MusicInfo)))
    })

    const calls: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      calls.push(url)
      expect(url.startsWith('https://u.y.qq.com/cgi-bin/musicu.fcg')).toBe(true)
      return jsonResponse({
        req: {
          code: 0,
          data: {
            vecSong: [
              { track: { name: '开始懂了', singer: [{ name: '孙燕姿' }] } },
              { track: { name: '怎样', singer: [{ name: '戴佩妮' }] } },
              { track: { name: '不在本地库', singer: [{ name: '某人' }] } },
            ],
          },
        },
      })
    }))

    const res = await recallExternalSimilar([{ mi: seedMi, score: 4 }], ['tx', 'wy'])
    expect(calls).toHaveLength(1)
    expect(calls[0]).toContain('GetSimilarSongs')
    expect(res.candidates.map(c => c.name).sort()).toEqual(['开始懂了', '怎样'])
    expect(res.stats).toMatchObject({ seeds: 1, qqSeeds: 1, wySeeds: 0, identities: 3, candidates: 2 })
    const hint = res.hints.get(songIdentity(localA))
    expect(hint).toBeDefined()
    expect(hint!.reason).toBe('因为你常听《晴天》')
    expect(hint!.source).toBe('external')
    expect(hint!.score).toBeCloseTo(0.7 * 4 * 0.8)
  })

  it('网易云为补：QQ 搜索/相似为空时走 cloudsearch + simiSong', async () => {
    const seedMi = mi({ source: 'kg', songmid: 'kg1', name: '泡沫', singer: '邓紫棋' })
    const localA = mi({ source: 'wy', songmid: 'l1', name: '句号', singer: '邓紫棋' })
    prisma.musicInfo.findMany.mockResolvedValue([
      { source: 'wy', songmid: 'l1', data: JSON.stringify(localA) },
    ])

    const urls: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      urls.push(url)
      if (url.startsWith('https://u.y.qq.com/cgi-bin/musicu.fcg')) {
        const data = decodeURIComponent(new URL(url).searchParams.get('data') ?? '')
        if (data.includes('do_search_v2')) {
          return jsonResponse({
            a: { data: { body: { item_song: { items: [{ id: 1530858, name: '泡沫', singer: [{ name: '邓紫棋' }] }] } } } },
          })
        }
        // GetSimilarSongs 返回空 → 触发网易云兜底
        return jsonResponse({ req: { code: 0, data: { vecSong: [] } } })
      }
      if (url.startsWith('https://music.163.com/api/cloudsearch/pc')) {
        return jsonResponse({ result: { songs: [{ id: 1001, name: '泡沫', ar: [{ name: '邓紫棋' }] }] } })
      }
      if (url.startsWith('https://music.163.com/api/v1/discovery/simiSong')) {
        return jsonResponse({ songs: [{ name: '句号', artists: [{ name: '邓紫棋' }] }] })
      }
      throw new Error('unexpected url ' + url)
    }))

    const res = await recallExternalSimilar([{ mi: seedMi, score: 3 }], ['tx', 'wy'])
    expect(urls.some(u => u.includes('cloudsearch'))).toBe(true)
    expect(urls.some(u => u.includes('simiSong'))).toBe(true)
    expect(res.stats).toMatchObject({ qqSeeds: 0, wySeeds: 1, candidates: 1 })
    expect(res.hints.get(songIdentity(localA))!.reason).toBe('因为你常听《泡沫》')
  })

  it('网络失败/超时静默降级，返回空结果不抛错', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new Error('network down')
    }))
    const seedMi = mi({ source: 'tx', songmid: 'm1', songId: 1, name: 'x', singer: 'y' })
    const res = await recallExternalSimilar([{ mi: seedMi, score: 1 }], ['tx', 'wy'])
    expect(res.candidates).toEqual([])
    expect(res.hints.size).toBe(0)
    expect(res.stats.seeds).toBe(1)
  })
})
