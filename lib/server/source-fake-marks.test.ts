/**
 * 真实流量假音频标记（持久化）单测。
 *
 * 钉住四件事：
 * 1. 写入即落 AppSetting，重启（清空内存）后能读回；
 * 2. TTL 14 天过期后不再生效；
 * 3. 同一源×平台合并，歌曲最多留最新 8 首；
 * 4. 启动注入冷却先验，且不覆盖已有实测冷却。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const mocks = vi.hoisted(() => ({ settings: new Map<string, unknown>() }))

vi.mock('@/lib/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}))
vi.mock('@/lib/services/app-setting', () => ({
  readSetting: async (key: string, fallback: unknown) =>
    (mocks.settings.has(key) ? mocks.settings.get(key) : fallback),
  writeSetting: async (key: string, value: unknown) => { mocks.settings.set(key, value) },
}))

const mod = await import('@/lib/server/source-fake-marks')
const { sourceHealth } = await import('@/lib/server/source-health')

const T0 = new Date('2026-12-26T00:00:00Z').getTime()

beforeEach(() => {
  vi.useFakeTimers({ now: T0 })
  mocks.settings.clear()
  mod._resetFakeMarksForTest()
  sourceHealth.reset()
})
afterEach(() => {
  vi.useRealTimers()
})

describe('source-fake-marks 持久化', () => {
  it('markFake 写入即持久化；activeFakeKeys / isFakeMarkedForSong 可读', async () => {
    await mod.markFake('念心音源 v1.0.2', 'kw', '疑似试听片段（adts-aac）：时长=12.5s 期望=251s', 'kw-157580814')

    expect([...await mod.activeFakeKeys()]).toEqual(['念心音源 v1.0.2\u0000kw'])
    expect(mod.isFakeMarkedForSong('念心音源 v1.0.2', 'kw', 'kw-157580814')).toBe(true)
    expect(mod.isFakeMarkedForSong('念心音源 v1.0.2', 'kw', 'kw-other')).toBe(false)
    expect(mod.isFakeMarkedForSong('别的源', 'kw', 'kw-157580814')).toBe(false)

    const saved = mocks.settings.get(mod.FAKE_MARKS_SETTING_KEY) as {
      marks: Record<string, { reason: string; songs: Record<string, unknown> }>
    }
    const entry = saved.marks['念心音源 v1.0.2\u0000kw']
    expect(entry.reason).toContain('疑似试听片段')
    expect(Object.keys(entry.songs)).toEqual(['kw-157580814'])
  })

  it('模拟重启（清空内存）后从 AppSetting 读回，按歌跳过与建议层照常生效', async () => {
    await mod.markFake('念心音源 v1.0.2', 'kw', '疑似试听片段', 'kw-157580814')
    mod._resetFakeMarksForTest()

    await mod.ensureFakeMarksLoaded()
    expect(mod.isFakeMarkedForSong('念心音源 v1.0.2', 'kw', 'kw-157580814')).toBe(true)
    expect([...await mod.activeFakeKeys()]).toEqual(['念心音源 v1.0.2\u0000kw'])
  })

  it('TTL 14 天：到期后键与按歌跳过同时失效', async () => {
    await mod.markFake('源A', 'kw', '疑似试听片段', 'kw-1')
    vi.advanceTimersByTime(mod.FAKE_MARK_TTL_MS - 1000)
    expect(mod.isFakeMarkedForSong('源A', 'kw', 'kw-1')).toBe(true)
    expect((await mod.activeFakeKeys()).size).toBe(1)

    vi.advanceTimersByTime(2000)
    expect(mod.isFakeMarkedForSong('源A', 'kw', 'kw-1')).toBe(false)
    expect((await mod.activeFakeKeys()).size).toBe(0)
  })

  it('同一源×平台多次标记合并；歌曲只保留最新 8 首', async () => {
    for (let i = 1; i <= 10; i++) {
      vi.advanceTimersByTime(1)
      await mod.markFake('源B', 'kg', `假音频第 ${i} 次`, `kg-${i}`)
    }
    const marks = await mod.listFakeMarks()
    expect(marks).toHaveLength(1)
    expect(marks[0].source).toBe('源B')
    expect(marks[0].reason).toBe('假音频第 10 次')
    expect(marks[0].songs).toHaveLength(8)
    expect(marks[0].songs).toContain('kg-10')
    expect(marks[0].songs).not.toContain('kg-1')
    expect(mod.isFakeMarkedForSong('源B', 'kg', 'kg-10')).toBe(true)
    expect(mod.isFakeMarkedForSong('源B', 'kg', 'kg-1')).toBe(false)
  })

  it('空源名/平台不写入；无 songUid 时仍记源×平台级标记', async () => {
    await mod.markFake('', 'kw', 'x', 'kw-1')
    await mod.markFake('源C', '', 'x', 'kw-1')
    expect((await mod.activeFakeKeys()).size).toBe(0)

    await mod.markFake('源C', 'kw', '占位载荷')
    expect([...await mod.activeFakeKeys()]).toEqual(['源C\u0000kw'])
    expect(mod.isFakeMarkedForSong('源C', 'kw', 'kw-1')).toBe(false)
  })
})

describe('seedCooldownFromFakeMarks 启动注入', () => {
  it('未过期标记注入冷却先验（60s 档）', async () => {
    await mod.markFake('念心音源 v1.0.2', 'kw', '疑似试听片段（adts-aac）', 'kw-157580814')
    mod._resetFakeMarksForTest()

    const seeded = await mod.seedCooldownFromFakeMarks()
    expect(seeded).toBe(1)
    const view = sourceHealth.view('念心音源 v1.0.2', 'kw')
    expect(view?.badKinds['probe-inherited']).toBe(1)
    expect(view?.retryAfterMs).toBe(60_000)
    expect(sourceHealth.coolStatus('念心音源 v1.0.2', 'kw').skip).toBe(true)
  })

  it('已有实测冷却时不覆盖（先验不该比实测更悲观）', async () => {
    sourceHealth.recordResolve('源D', 'kw', 'timeout', 8000, '取址超时')
    sourceHealth.recordResolve('源D', 'kw', 'timeout', 8000, '取址超时')
    expect(sourceHealth.view('源D', 'kw')?.retryAfterMs).toBe(300_000)

    await mod.markFake('源D', 'kw', '疑似试听片段', 'kw-9')
    await mod.seedCooldownFromFakeMarks()
    const view = sourceHealth.view('源D', 'kw')
    expect(view?.retryAfterMs).toBe(300_000)
    expect(view?.badKinds['probe-inherited']).toBeUndefined()
  })

  it('过期标记不注入', async () => {
    await mod.markFake('源E', 'kw', '疑似试听片段', 'kw-1')
    mod._resetFakeMarksForTest()
    vi.advanceTimersByTime(mod.FAKE_MARK_TTL_MS + 1)

    const seeded = await mod.seedCooldownFromFakeMarks()
    expect(seeded).toBe(0)
    expect(sourceHealth.view('源E', 'kw')).toBeNull()
  })
})
