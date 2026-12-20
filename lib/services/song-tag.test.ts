import { beforeEach, describe, expect, it, vi } from 'vitest'

const { prisma } = vi.hoisted(() => ({
  prisma: {
    songTag: { findMany: vi.fn() },
  },
}))

vi.mock('@/lib/db', () => ({ prisma }))
vi.mock('@/lib/logger', () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))

const {
  parseTagsJson, confidenceWeight, buildTagProfile, topTagShares,
  describeTagReason, loadSongTags, getTagIndex, clearTagIndexCache,
} = await import('./song-tag')

const okJson = JSON.stringify({
  genre: [['流行', 0.7], ['R&B', 0.3]],
  language: '国语',
  era: '2000s',
  mood: [['伤感', 0.6], ['抒情', 0.4]],
})

describe('parseTagsJson', () => {
  it('解析规范格式：曲风/语种/年代/情绪', () => {
    const t = parseTagsJson(okJson)
    expect(t).not.toBeNull()
    expect(t!.genre).toEqual([{ tag: '流行', weight: 0.7 }, { tag: 'R&B', weight: 0.3 }])
    expect(t!.language).toBe('国语')
    expect(t!.era).toBe('2000s')
    expect(t!.mood).toEqual([{ tag: '伤感', weight: 0.6 }, { tag: '抒情', weight: 0.4 }])
    expect(t!.unknown).toBe(false)
  })

  it('坏 JSON / 非对象返回 null', () => {
    expect(parseTagsJson('')).toBeNull()
    expect(parseTagsJson('{bad')).toBeNull()
    expect(parseTagsJson('[]')).toBeNull()
    expect(parseTagsJson('"x"')).toBeNull()
  })

  it('枚举外标签丢弃、超数量截断、权重钳制到 0~1', () => {
    const t = parseTagsJson(JSON.stringify({
      genre: [['不存在的曲风', 1], ['流行', 2], ['摇滚', -1], ['民谣', 0.3], ['电子', 0.2]],
      language: '火星语',
      era: '1990s',
      mood: [['平静', 0.5], ['忧郁', 0.3], ['欢快', 0.2]],
    }))
    expect(t!.genre).toEqual([
      { tag: '流行', weight: 1 },
      { tag: '摇滚', weight: 0 },
      { tag: '民谣', weight: 0.3 },
    ])
    expect(t!.language).toBe('其他')
    expect(t!.era).toBe('1990s')
    expect(t!.mood).toEqual([{ tag: '平静', weight: 0.5 }, { tag: '忧郁', weight: 0.3 }])
  })

  it('兼容 {tag,weight} 对象写法；缺字段回退默认值', () => {
    const t = parseTagsJson(JSON.stringify({
      genre: [{ tag: '古风', weight: 0.8 }],
      language: '国语',
      mood: [{ tag: '怀旧', weight: 0.7 }],
    }))
    expect(t!.genre).toEqual([{ tag: '古风', weight: 0.8 }])
    expect(t!.era).toBe('未知')
    expect(t!.mood).toEqual([{ tag: '怀旧', weight: 0.7 }])
  })

  it('识别「模型不认识」兜底占位', () => {
    const t = parseTagsJson(JSON.stringify({
      genre: [['其他', 1]], language: '其他', era: '未知', mood: [['平静', 0.5]],
    }))
    expect(t!.unknown).toBe(true)
    // 只有部分兜底不算 unknown
    const partial = parseTagsJson(JSON.stringify({
      genre: [['其他', 1]], language: '其他', era: '2020s', mood: [['平静', 0.5]],
    }))
    expect(partial!.unknown).toBe(false)
  })
})

describe('confidenceWeight', () => {
  it('<0.3 不计、0.3~0.7 线性、≥0.7 满权重', () => {
    expect(confidenceWeight(0.1)).toBe(0)
    expect(confidenceWeight(0.29)).toBe(0)
    expect(confidenceWeight(0.3)).toBe(0)
    expect(confidenceWeight(0.5)).toBeCloseTo(0.5)
    expect(confidenceWeight(0.7)).toBe(1)
    expect(confidenceWeight(0.95)).toBe(1)
    expect(confidenceWeight(Number.NaN)).toBe(0)
  })
})

describe('buildTagProfile', () => {
  const tagA = parseTagsJson(okJson)!
  const tagB = parseTagsJson(JSON.stringify({
    genre: [['流行', 1]],
    language: '国语',
    era: '2010s',
    mood: [['欢快', 1]],
  }))!

  it('按 信号分 × 置信度权重 × 标签权重 聚合，各类别 share 归一化', () => {
    const profile = buildTagProfile([
      { identity: 'a', score: 5, tag: tagA, confidence: 0.9 },
      // 置信 0.5 → 权重 0.5：等效信号 5 × 0.5 = 2.5
      { identity: 'b', score: 5, tag: tagB, confidence: 0.5 },
    ])
    // genre：流行 5×0.7 + 2.5 = 6.0，R&B 1.5 → 0.8 / 0.2
    expect(profile.genre.get('流行')).toBeCloseTo(0.8)
    expect(profile.genre.get('R&B')).toBeCloseTo(0.2)
    // language：全部国语 → 1
    expect(profile.language.get('国语')).toBeCloseTo(1)
    // era：2000s 5 / 2010s 2.5 → 2/3 与 1/3
    expect(profile.era.get('2000s')).toBeCloseTo(2 / 3)
    expect(profile.era.get('2010s')).toBeCloseTo(1 / 3)
    // mood：伤感 3.0、抒情 2.0、欢快 2.5 → 0.4 / 0.2667 / 0.3333
    expect(profile.mood.get('伤感')).toBeCloseTo(0.4)
    expect(profile.mood.get('抒情')).toBeCloseTo(2 / 7.5)
    expect(profile.mood.get('欢快')).toBeCloseTo(2.5 / 7.5)
  })

  it('低置信、兜底占位、其他/未知不计入画像', () => {
    const unknownTag = parseTagsJson(JSON.stringify({
      genre: [['其他', 1]], language: '其他', era: '未知', mood: [['平静', 0.5]],
    }))!
    const otherTag = parseTagsJson(JSON.stringify({
      genre: [['其他', 0.6], ['流行', 0.4]], language: '其他', era: '未知', mood: [['平静', 1]],
    }))!
    const profile = buildTagProfile([
      { identity: 'low', score: 5, tag: tagA, confidence: 0.2 },
      { identity: 'unk', score: 5, tag: unknownTag, confidence: 0.9 },
      { identity: 'other', score: 5, tag: otherTag, confidence: 0.9 },
    ])
    // otherTag 里的有效部分（流行 0.4、平静 1）照常计入；其他/未知跳过
    expect([...profile.genre.keys()]).toEqual(['流行'])
    expect(profile.language.size).toBe(0)
    expect(profile.era.size).toBe(0)
    expect([...profile.mood.keys()]).toEqual(['平静'])
  })

  it('无有效信号返回空画像', () => {
    const profile = buildTagProfile([])
    expect(profile.genre.size).toBe(0)
    expect(profile.language.size).toBe(0)
  })
})

describe('topTagShares', () => {
  const map = new Map([['流行', 0.5], ['摇滚', 0.3], ['其他', 0.15], ['未知', 0.1], ['爵士', 0.05]])

  it('过滤 其他/未知 与低于阈值的标签，按 share 降序取前 N', () => {
    expect(topTagShares(map, 2, 0.1)).toEqual([
      { tag: '流行', share: 0.5 },
      { tag: '摇滚', share: 0.3 },
    ])
    expect(topTagShares(map, 10, 0.1)).toEqual([
      { tag: '流行', share: 0.5 },
      { tag: '摇滚', share: 0.3 },
    ])
  })

  it('同 share 按字典序保证确定性', () => {
    const tie = new Map([['摇滚', 0.4], ['民谣', 0.4]])
    expect(topTagShares(tie, 2, 0.1).map(x => x.tag)).toEqual(['摇滚', '民谣'])
  })
})

describe('describeTagReason', () => {
  const profileOf = (genre: Record<string, number>, language: Record<string, number>) => ({
    genre: new Map(Object.entries(genre)),
    language: new Map(Object.entries(language)),
    era: new Map<string, number>(),
    mood: new Map<string, number>(),
  })

  it('语种与曲风都是 Top1 且 share ≥ 0.3 时给组合文案', () => {
    const profile = profileOf({ 流行: 0.6, 摇滚: 0.4 }, { 国语: 0.7, 英语: 0.3 })
    expect(describeTagReason([
      { kind: 'genre', tag: '流行', score: 0.6 },
      { kind: 'language', tag: '国语', score: 0.63 },
    ], profile)).toBe('因为你常听华语流行')
  })

  it('组合不满足时按最强单一标签给文案', () => {
    // 语种 share < 0.3 → 不给组合
    const weakLang = profileOf({ 流行: 0.8, 摇滚: 0.2 }, { 国语: 0.25, 英语: 0.75 })
    expect(describeTagReason([
      { kind: 'genre', tag: '流行', score: 0.8 },
      { kind: 'language', tag: '国语', score: 0.225 },
    ], weakLang)).toBe('因为你常听流行歌')
    // 纯音乐特判
    expect(describeTagReason([{ kind: 'genre', tag: '纯音乐', score: 0.9 }], profileOf({ 纯音乐: 1 }, {})))
      .toBe('因为你常听纯音乐')
    // 语种：英语 → 欧美歌
    expect(describeTagReason([{ kind: 'language', tag: '英语', score: 0.8 }], profileOf({}, { 英语: 1 })))
      .toBe('因为你常听欧美歌')
    // 年代
    expect(describeTagReason([{ kind: 'era', tag: '1980s', score: 0.7 }], profileOf({}, {})))
      .toBe('因为你常听1980年代的歌')
    // 情绪
    expect(describeTagReason([{ kind: 'mood', tag: '伤感', score: 0.5 }], profileOf({}, {})))
      .toBe('因为你常听伤感的歌')
    expect(describeTagReason([], profileOf({}, {}))).toBe('因为你常听这类歌')
  })
})

describe('loadSongTags', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('按 identity 批量查并解析；空数组不查库', async () => {
    prisma.songTag.findMany.mockResolvedValue([
      { identity: 'a', tagsJson: okJson, confidence: 0.9 },
      { identity: 'bad', tagsJson: '{broken', confidence: 0.9 },
    ])
    expect((await loadSongTags([])).size).toBe(0)
    expect(prisma.songTag.findMany).not.toHaveBeenCalled()

    const map = await loadSongTags(['a', 'bad', 'a'])
    expect(map.size).toBe(1)
    expect(map.get('a')!.tag.language).toBe('国语')
    expect(map.get('a')!.confidence).toBe(0.9)
    const call = prisma.songTag.findMany.mock.calls[0][0]
    expect(call.where.status).toBe('ok')
    expect(call.where.identity.in).toEqual(['a', 'bad'])
  })

  it('超过 500 个 identity 时分批查询', async () => {
    prisma.songTag.findMany.mockResolvedValue([])
    const ids = Array.from({ length: 1200 }, (_, i) => `id${i}`)
    await loadSongTags(ids)
    expect(prisma.songTag.findMany).toHaveBeenCalledTimes(3)
  })
})

describe('getTagIndex', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    clearTagIndexCache()
  })

  it('构建倒排索引：跳过低置信与兜底占位，TTL 内命中缓存', async () => {
    const unknownJson = JSON.stringify({
      genre: [['其他', 1]], language: '其他', era: '未知', mood: [['平静', 0.5]],
    })
    prisma.songTag.findMany.mockResolvedValue([
      { identity: 'a', tagsJson: okJson, confidence: 0.9 },
      { identity: 'b', tagsJson: okJson, confidence: 0.5 },
      { identity: 'low', tagsJson: okJson, confidence: 0.2 },
      { identity: 'unk', tagsJson: unknownJson, confidence: 0.9 },
    ])
    const idx = await getTagIndex()
    expect(idx.byTag.get('genre:流行')).toEqual(['a', 'b'])
    expect(idx.byTag.get('genre:R&B')).toEqual(['a', 'b'])
    expect(idx.byTag.get('language:国语')).toEqual(['a', 'b'])
    expect(idx.byTag.get('era:2000s')).toEqual(['a', 'b'])
    expect(idx.byTag.get('mood:伤感')).toEqual(['a', 'b'])
    expect(idx.identities).toEqual(['a', 'b'])
    expect(idx.byTag.has('genre:其他')).toBe(false)

    // TTL 内不再查库
    await getTagIndex()
    expect(prisma.songTag.findMany).toHaveBeenCalledTimes(1)

    // 清缓存后重建
    clearTagIndexCache()
    await getTagIndex()
    expect(prisma.songTag.findMany).toHaveBeenCalledTimes(2)
  })

  it('读库失败返回空索引不抛错', async () => {
    prisma.songTag.findMany.mockRejectedValue(new Error('db down'))
    const idx = await getTagIndex()
    expect(idx.byTag.size).toBe(0)
    expect(idx.identities).toEqual([])
  })
})
