/**
 * lib/services/source-toggle.ts 换源服务测试
 *
 * 重点验证 identity 分组带来的本地优先路径：
 * - 库内已有同款歌副本 → 直接返回（origin=local），不发起上游搜索
 * - 库内无副本 → 回退上游搜索（origin=upstream）
 * - forceUpstream → 跳过库内查询，强制上游搜索
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const findManyMock = vi.fn()
const searchMock = vi.fn(async () => ({ list: [] }))

vi.mock('@/lib/db', () => ({
  prisma: {
    musicInfo: {
      findMany: (...args: unknown[]) => findManyMock(...args),
    },
  },
}))
vi.mock('@/lib/music-core/music-search', () => ({
  search: (...args: unknown[]) => searchMock(...args),
}))
vi.mock('@/lib/search-config', () => ({
  getSearchSources: vi.fn(async () => []),
}))

const { findAlternatives, findBestAlternative, findAlternativesForPlatforms, clearToggleCache } = await import('./source-toggle')

function mi(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    name: '晴天',
    singer: '周杰伦',
    source: 'kw',
    songmid: 'kw-1',
    interval: '04:29',
    types: [],
    _types: {},
    typeUrl: {},
    ...overrides,
  } as Parameters<typeof findAlternatives>[0]
}

function row(overrides: Record<string, unknown> = {}) {
  return {
    source: 'wy',
    songmid: 'wy-1',
    data: JSON.stringify(mi({ source: 'wy', songmid: 'wy-1' })),
    ...overrides,
  }
}

describe('findAlternatives 本地优先', () => {
  beforeEach(() => {
    findManyMock.mockReset()
    searchMock.mockClear()
  })

  it('库内有同 identity 的其它平台副本时直接返回，不发起上游搜索', async () => {
    findManyMock.mockResolvedValue([
      row(),
      row({ source: 'tx', songmid: 'tx-1', data: JSON.stringify(mi({ source: 'tx', songmid: 'tx-1' })) }),
    ])
    const { candidates, origin } = await findAlternatives(mi())
    expect(findManyMock).toHaveBeenCalledTimes(1)
    expect(searchMock).not.toHaveBeenCalled()
    expect(origin).toBe('local')
    expect(candidates.map(c => c.source)).toEqual(['tx', 'wy'])
    expect(candidates[0].musicInfo.name).toBe('晴天')
  })

  it('同时长候选按腾讯→酷我→酷狗→咪咕→网易排序，网易排最后', async () => {
    findManyMock.mockResolvedValue([
      row({ source: 'wy', songmid: 'wy-1', data: JSON.stringify(mi({ source: 'wy', songmid: 'wy-1' })) }),
      row({ source: 'mg', songmid: 'mg-1', data: JSON.stringify(mi({ source: 'mg', songmid: 'mg-1' })) }),
      row({ source: 'kg', songmid: 'kg-1', data: JSON.stringify(mi({ source: 'kg', songmid: 'kg-1' })) }),
      row({ source: 'kw', songmid: 'kw-1', data: JSON.stringify(mi({ source: 'kw', songmid: 'kw-1' })) }),
    ])
    const { candidates } = await findAlternatives(mi({ source: 'tx', songmid: 'tx-1' }))
    expect(candidates.map(c => c.source)).toEqual(['kw', 'kg', 'mg', 'wy'])
  })

  it('库内无副本时回退上游搜索', async () => {
    findManyMock.mockResolvedValue([])
    const { candidates, origin } = await findAlternatives(mi())
    expect(findManyMock).toHaveBeenCalledTimes(1)
    expect(searchMock).toHaveBeenCalled()
    expect(origin).toBe('upstream')
    expect(candidates).toEqual([])
  })

  it('forceUpstream 时跳过库内查询，强制走上游搜索', async () => {
    findManyMock.mockResolvedValue([row()]) // 库里其实有副本，也应被跳过
    const { candidates, origin } = await findAlternatives(mi(), { forceUpstream: true })
    expect(findManyMock).not.toHaveBeenCalled()
    expect(searchMock).toHaveBeenCalled()
    expect(origin).toBe('upstream')
    expect(candidates).toEqual([])
  })

  it('上游搜索到候选时 origin 为 upstream', async () => {
    findManyMock.mockResolvedValue([])
    searchMock.mockImplementation(async (platform: string) => ({
      list: [mi({ source: platform, songmid: `${platform}-9` })],
    }))
    const { candidates, origin } = await findAlternatives(mi())
    expect(origin).toBe('upstream')
    expect(candidates.map(c => c.source)).toEqual(['tx', 'kg', 'mg', 'wy'])
    expect(candidates[0].intervalMatched).toBe(true)
  })

  it('限定启用音源：当前源不在启用列表时查询对应子集', async () => {
    const { getSearchSources } = await import('@/lib/search-config')
    ;(getSearchSources as ReturnType<typeof vi.fn>).mockResolvedValue(['wy', 'kw'])
    findManyMock.mockResolvedValue([row()])
    await findAlternatives(mi()) // 当前源 kw，启用 wy/kw → 查询限定 wy
    expect(findManyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ source: { in: ['wy'] } }),
      })
    )
    ;(getSearchSources as ReturnType<typeof vi.fn>).mockResolvedValue([])
  })

  it('无歌名的请求直接返回空，不查库不搜上游', async () => {
    const { candidates } = await findAlternatives(mi({ name: '' }))
    expect(candidates).toEqual([])
    expect(findManyMock).not.toHaveBeenCalled()
    expect(searchMock).not.toHaveBeenCalled()
  })
})

describe('findAlternativesForPlatforms 复合源成员解析', () => {
  beforeEach(() => {
    findManyMock.mockReset()
    searchMock.mockReset()
    clearToggleCache()
  })

  it('本地有点名平台就直接用，只给缺失平台搜上游', async () => {
    findManyMock.mockResolvedValue([row()])
    searchMock.mockImplementation(async (platform: string) => ({
      list: platform === 'kg' ? [mi({ source: 'kg', songmid: 'kg-9' })] : [],
    }))

    const candidates = await findAlternativesForPlatforms(mi(), ['wy', 'kg'])
    expect(candidates.map(item => item.source)).toEqual(['kg', 'wy'])
    expect(searchMock).toHaveBeenCalledTimes(1)
    expect(searchMock.mock.calls[0][0]).toBe('kg')
  })

  it('同一首歌同一平台集合重复解析命中缓存，不再打上游', async () => {
    findManyMock.mockResolvedValue([])
    searchMock.mockImplementation(async (platform: string) => ({
      list: [mi({ source: platform, songmid: `${platform}-9` })],
    }))

    await findAlternativesForPlatforms(mi(), ['wy', 'kg'])
    const calls = searchMock.mock.calls.length
    await findAlternativesForPlatforms(mi(), ['kg', 'wy'])
    expect(searchMock.mock.calls.length).toBe(calls)
  })
})

describe('findBestAlternative 换源结果缓存', () => {
  beforeEach(() => {
    findManyMock.mockReset()
    searchMock.mockReset()
    searchMock.mockResolvedValue({ list: [] })
    clearToggleCache()
  })
  afterEach(() => { vi.useRealTimers() })

  it('命中结果被缓存，重复播放同一首不再搜上游', async () => {
    findManyMock.mockResolvedValue([])
    searchMock.mockResolvedValue({ list: [mi({ source: 'wy', songmid: 'wy-9' })] })

    const first = await findBestAlternative(mi())
    expect(first?.source).toBe('wy')
    const callsAfterFirst = searchMock.mock.calls.length

    const second = await findBestAlternative(mi())
    expect(second?.source).toBe('wy')
    expect(searchMock.mock.calls.length).toBe(callsAfterFirst)
  })

  it('未命中只短暂缓存：过期后重新搜上游（回归守卫：旧实现把 null 永久缓存，一首歌会被钉死到进程结束）', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-09-16T00:00:00Z'))
    findManyMock.mockResolvedValue([])
    searchMock.mockResolvedValue({ list: [] })

    // 第一次：上游抖动/无候选 → 未命中
    expect(await findBestAlternative(mi())).toBeNull()
    const callsAfterMiss = searchMock.mock.calls.length

    // 未过期：仍在去抖窗口内，直接用缓存
    searchMock.mockResolvedValue({ list: [mi({ source: 'wy', songmid: 'wy-9' })] })
    expect(await findBestAlternative(mi())).toBeNull()
    expect(searchMock.mock.calls.length).toBe(callsAfterMiss)

    // 过期后：重新搜索并命中
    vi.setSystemTime(new Date('2026-09-16T00:02:00Z'))
    const recovered = await findBestAlternative(mi())
    expect(recovered?.source).toBe('wy')
    expect(searchMock.mock.calls.length).toBeGreaterThan(callsAfterMiss)
  })
})
