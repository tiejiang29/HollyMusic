/**
 * 「按周测结果给建议」的判据测试。
 *
 * 钉的是五件事，每件都对应一次会写进生产配置的改动：
 * 1. **门槛不对称** —— 放回平台最新一批出货就提，摘除与顺位要连续两批同向（单批抖动不该摘掉一个平台）；
 * 2. `no-address`（源里没这首歌）与 `unsupported`（脚本没这平台）**不算坏证据**，与账本同口径；
 * 3. `pt` 为空是"隐式全平台"，不能拿一条建议去把它变成显式清单；
 * 4. priority 重排**只在有实测数据的源之间进行**，没数据的源一个位置都不动
 *    （马太效应是这套东西最初被否决的理由，这条就是它的反面保证）。
 * 5. **一个源的一个方向合成一条**（一行一个勾），但每个平台的数字都得各自留在证据里 ——
 *    合并的是点击次数，不是证据。
 * 另有一条流程性的：固化只认 id，值由服务端重算（客户端拿着旧页面也写不进旧值）。
 */

import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'

const mocks = vi.hoisted(() => ({
  prisma: {
    sourceProbeRun: { findMany: vi.fn() },
    sourceProbeResult: { findMany: vi.fn() },
  },
  config: { sources: [] as Array<Record<string, unknown>> },
  configText: '{"sources":[]}',
  updates: vi.fn(async () => 0),
  settings: new Map<string, unknown>(),
}))

vi.mock('@/lib/logger', () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock('@/lib/db', () => ({ prisma: mocks.prisma }))
vi.mock('@/lib/services/source-manager-service', () => ({
  readConfig: async () => ({ sources: mocks.config.sources }),
  readConfigText: async () => mocks.configText,
  writeConfigText: vi.fn(async () => {}),
  updateSourcesBatch: mocks.updates,
}))
vi.mock('@/lib/services/app-setting', () => ({
  readSetting: async (key: string) => (mocks.settings.has(key) ? mocks.settings.get(key) : null),
  writeSetting: async (key: string, value: unknown) => { mocks.settings.set(key, value) },
}))

const { computeAdvice, applyAdvice, buildAdvice, undoAdvice, wilsonLowerBound, sortAdvice, UNDO_SETTING_KEY } = await import('@/lib/services/source-advice')
const { probeCellKey } = await import('@/lib/services/source-probe')
const { COMPOSITE_SETTING_KEY, _clearCompositeSettingsCacheForTest } = await import('@/lib/services/composite-source')
const { sourceHealth } = await import('@/lib/server/source-health')
const { markFake, _resetFakeMarksForTest } = await import('@/lib/server/source-fake-marks')

type CellSeed = { ok?: number; bad?: number; fake?: number; samples?: number; latencies?: number[]; badReason?: string | null }

const cell = (seed: CellSeed) => ({
  samples: seed.samples ?? (seed.ok ?? 0) + (seed.bad ?? 0),
  okCount: seed.ok ?? 0,
  badCount: seed.bad ?? 0,
  latencies: seed.latencies ?? [],
  badReason: seed.badReason ?? null,
  fakeCount: seed.fake ?? 0,
})

/** batches[0] 是最新一批；cells 用 { '源名': { 平台: 格 } } 写，读起来像人话 */
const batch = (rows: Record<string, Record<string, CellSeed>>, runAt = new Date(Date.UTC(2026, 9, 1))) => ({
  runAt,
  cells: new Map(Object.entries(rows).flatMap(([source, platforms]) =>
    Object.entries(platforms).map(([platform, seed]) => [probeCellKey(source, platform), cell(seed)] as const))),
})

const source = (name: string, priority: number, pt: string[]) => ({ path: `custom-sources/${name}.js`, name, priority, pt })

describe('computeAdvice', () => {
  it('门槛不对称：单批也能提「放回」，但「摘除」与「顺位」要等第二批', () => {
    const rows = [source('甲', 1, ['kw']), source('乙', 2, ['kw'])]
    const out = computeAdvice(rows, [batch({ 甲: { tx: { ok: 2 } }, 乙: { kw: { bad: 2 } } })])
    expect(out.map(a => a.kind)).toEqual(['add-pt'])
    expect(out[0].evidence).toContain('只有这一批周测可比')
    expect(computeAdvice(rows, [])).toEqual([])
  })

  it('一个源的几个平台合成一条（一行一个勾），证据逐平台都留着、patch 一次给全', () => {
    const rows = [source('墨澜', 3, ['wy', 'kg'])]
    const out = computeAdvice(rows, [
      batch({ 墨澜: { kw: { ok: 2, latencies: [200, 300] }, tx: { ok: 1, latencies: [880] }, mg: { ok: 2, latencies: [260] } } },
        new Date(Date.UTC(2026, 9, 8))),
      batch({ 墨澜: { wy: { ok: 2 } } }, new Date(Date.UTC(2026, 9, 1))),
    ])
    expect(out).toHaveLength(1)
    expect(out[0].id).toBe('add-pt:custom-sources/墨澜.js')
    expect(out[0].platforms).toEqual(['kw', 'tx', 'mg'])
    expect(out[0].action).toBe('把 酷我 / 腾讯 / 咪咕 加回支持平台')
    // 三个平台各自的数字都在，不会被合并成一句笼话
    expect(out[0].evidence).toContain('酷我 最近一批 2/2 出货，中位 200ms')
    expect(out[0].evidence).toContain('腾讯 最近一批 1/1 出货，中位 880ms')
    expect(out[0].evidence).toContain('咪咕 最近一批 2/2 出货，中位 260ms')
    // 上一批整格没测到（kw/tx/mg 在上一批都没有行）要说清，不能写成 0/0
    expect(out[0].evidence).toContain('上一批没测到这一格')
    expect(out[0].patch.pt).toEqual(['kw', 'tx', 'wy', 'kg', 'mg'])
  })

  it('上一批被 pt 挡着没测到、这一批出货 ⇒ 照样提放回（真数据上就是这么卡住的）', () => {
    const rows = [source('玉宁熙', 1, ['kw', 'wy'])]
    const out = computeAdvice(rows, [
      batch({ 玉宁熙: { kg: { ok: 2, latencies: [180, 220] } } }, new Date(Date.UTC(2026, 9, 8))),
      batch({ 玉宁熙: { kg: { samples: 2, badCount: 0 } } }, new Date(Date.UTC(2026, 9, 1))),
    ])
    expect(out.map(a => `${a.kind}:${a.platforms.join('+')}`)).toEqual(['add-pt:kg'])
    expect(out[0].evidence).toContain('最近一批 2/2 出货')
    expect(out[0].evidence).toContain('上一批 0/2 出货')
  })

  it('被 pt 摘着但连续两批都出货 ⇒ 建议放回，pt 按平台清单顺序补', () => {
    const rows = [source('甲', 1, ['kw', 'tx'])]
    const out = computeAdvice(rows, [
      batch({ 甲: { kg: { ok: 2, latencies: [300, 400] } } }, new Date(Date.UTC(2026, 9, 8))),
      batch({ 甲: { kg: { ok: 2, latencies: [500] } } }, new Date(Date.UTC(2026, 9, 1))),
    ])
    expect(out).toHaveLength(1)
    expect(out[0]).toMatchObject({ kind: 'add-pt', source: '甲', platforms: ['kg'] })
    expect(out[0].patch.pt).toEqual(['kw', 'tx', 'kg'])
    expect(out[0].evidence).toContain('最近一批 2/2 出货')
    expect(out[0].evidence).toContain('上一批 2/2 出货')
  })

  it('只有一批判坏、另一批其实是被摘着没测 ⇒ 不提摘掉', () => {
    const rows = [source('甲', 1, ['kw', 'tx'])]
    expect(computeAdvice(rows, [
      batch({ 甲: { tx: { bad: 2, badReason: 'fake 地址' } } }, new Date(Date.UTC(2026, 9, 8))),
      batch({}, new Date(Date.UTC(2026, 9, 1))),
    ])).toEqual([])
  })

  it('两批都没出货但原因是「没这首歌」/「不适用」⇒ 不算坏证据，不摘平台', () => {
    const rows = [source('甲', 1, ['kw', 'tx'])]
    const out = computeAdvice(rows, [
      // ok/bad 都为 0：全是 no-address 与 unsupported 那类
      batch({ 甲: { tx: { samples: 2 } } }, new Date(Date.UTC(2026, 9, 8))),
      batch({ 甲: { tx: { samples: 2 } } }, new Date(Date.UTC(2026, 9, 1))),
    ])
    expect(out).toEqual([])
  })

  it('两批都真判坏 ⇒ 建议摘掉这个平台，依据带上坏原因', () => {
    const rows = [source('甲', 1, ['kw', 'tx'])]
    const out = computeAdvice(rows, [
      batch({ 甲: { tx: { bad: 2, badReason: 'Fake Content-Type' } } }, new Date(Date.UTC(2026, 9, 8))),
      batch({ 甲: { tx: { bad: 2 } } }, new Date(Date.UTC(2026, 9, 1))),
    ])
    expect(out.map(a => a.kind)).toEqual(['drop-pt'])
    expect(out[0].patch.pt).toEqual(['kw'])
    expect(out[0].evidence).toContain('Fake Content-Type')
  })

  it('pt 为空是"隐式全平台"：不给它提摘除，免得把隐式变成显式清单', () => {
    const rows = [source('甲', 1, [])]
    const out = computeAdvice(rows, [
      batch({ 甲: { tx: { bad: 2 } } }, new Date(Date.UTC(2026, 9, 8))),
      batch({ 甲: { tx: { bad: 2 } }, kw: { ok: 2 } }, new Date(Date.UTC(2026, 9, 1))),
    ])
    expect(out.filter(a => a.kind === 'drop-pt')).toEqual([])
  })

  it('顺位是全局的：一次只出一套建议，稳定平台多/出货率高的排前面', () => {
    // 甲两个平台两批全出货、乙只覆盖酷我且第二批少一首 ⇒ 甲该提到前面
    const rows = [source('甲', 2, ['kw', 'tx']), source('乙', 1, ['kw'])]
    const b1 = batch({ 甲: { kw: { ok: 2, latencies: [200] }, tx: { ok: 2, latencies: [260] } }, 乙: { kw: { ok: 2, latencies: [90] } } }, new Date(Date.UTC(2026, 9, 8)))
    const b2 = batch({ 甲: { kw: { ok: 2, latencies: [210] }, tx: { ok: 2, latencies: [250] } }, 乙: { kw: { ok: 2, latencies: [80] } } }, new Date(Date.UTC(2026, 9, 1)))
    const out = computeAdvice(rows, [b1, b2]).filter(a => a.kind === 'priority')
    expect(out.map(a => `${a.source}→${a.patch.priority}`)).toEqual(['甲→1', '乙→2'])
    // priority 是全局顺位：不带平台，且同一个源不会有两套互相矛盾的说法
    expect(out.every(a => a.platforms.length === 0)).toBe(true)
    expect(new Set(out.map(a => a.path)).size).toBe(out.length)
    // 依据写清算法口径：两批出货/有效样本、稳定平台数、Wilson 下界 score、延迟
    expect(out[0].evidence).toContain('两批 8/8 出货（有效 8）')
    expect(out[0].evidence).toContain('稳定平台 2 个')
    expect(out[0].evidence).toMatch(/score 0\.\d\d/)
    expect(out[0].evidence).toContain('中位 210ms')
  })

  it('快但只能覆盖一个平台的源，不该压过慢但两个平台都能干的源', () => {
    // 当前顺序恰好是反的：快而窄排在前面，可它只能干一个平台
    const rows = [source('快而窄', 1, ['kw']), source('慢而宽', 2, ['kw', 'tx'])]
    const b1 = batch({ 快而窄: { kw: { ok: 2, latencies: [50] } }, 慢而宽: { kw: { ok: 2, latencies: [800] }, tx: { ok: 2, latencies: [900] } } }, new Date(Date.UTC(2026, 9, 8)))
    const out = computeAdvice(rows, [b1, b1]).filter(a => a.kind === 'priority')
    expect(out.map(a => `${a.source}→${a.patch.priority}`)).toEqual(['慢而宽→1', '快而窄→2'])
  })

  it('小样本不压过大样本：4/4 的源排在 10/10 前面时，用 Wilson 下界把它拨回去', () => {
    const rows = [source('小样本', 1, ['kw']), source('大样本', 2, ['kw', 'tx', 'wy', 'kg', 'mg'])]
    const full = { ok: 1 }
    const b1 = batch({ 小样本: { kw: { ok: 2 } }, 大样本: { kw: full, tx: full, wy: full, kg: full, mg: full } }, new Date(Date.UTC(2026, 9, 8)))
    const b2 = batch({ 小样本: { kw: { ok: 2 } }, 大样本: { kw: full, tx: full, wy: full, kg: full, mg: full } }, new Date(Date.UTC(2026, 9, 1)))
    const out = computeAdvice(rows, [b1, b2]).filter(a => a.kind === 'priority')
    expect(out.map(a => `${a.source}→${a.patch.priority}`)).toEqual(['大样本→1', '小样本→2'])
    // Wilson 下界：1/1 不该压过 10/10，0 出货是 0
    expect(wilsonLowerBound(1, 1)).toBeLessThan(wilsonLowerBound(10, 10))
    expect(wilsonLowerBound(4, 4)).toBeLessThan(wilsonLowerBound(10, 10))
    expect(wilsonLowerBound(0, 4)).toBe(0)
    expect(wilsonLowerBound(0, 0)).toBe(0)
  })

  it('出货率打平（差 <0.1）时不因延迟差异抖动：保持原相对顺序', () => {
    const rows = [source('慢的', 1, ['kw']), source('快的', 2, ['kw'])]
    const b1 = batch({ 慢的: { kw: { ok: 2, latencies: [900] } }, 快的: { kw: { ok: 2, latencies: [50] } } }, new Date(Date.UTC(2026, 9, 8)))
    const b2 = batch({ 慢的: { kw: { ok: 2, latencies: [900] } }, 快的: { kw: { ok: 2, latencies: [50] } } }, new Date(Date.UTC(2026, 9, 1)))
    expect(computeAdvice(rows, [b1, b2]).filter(a => a.kind === 'priority')).toEqual([])
  })

  it('没有实测数据的源一个位置都不动（"没测过"不该被排到队尾锁死）', () => {
    const rows = [source('甲', 3, ['kw']), source('乙', 1, ['kw']), source('没测过的丙', 2, ['kw'])]
    const out = computeAdvice(rows, [
      // 甲 4/4，乙 2/4：出货率差出 0.1 以上，甲该上、乙该下；丙没数据原位不动
      batch({ 甲: { kw: { ok: 2, latencies: [150] } }, 乙: { kw: { ok: 1, bad: 1, latencies: [900] } } }, new Date(Date.UTC(2026, 9, 8))),
      batch({ 甲: { kw: { ok: 2, latencies: [160] } }, 乙: { kw: { ok: 1, bad: 1, latencies: [910] } } }, new Date(Date.UTC(2026, 9, 1))),
    ])
    expect(out.map(a => a.source)).toEqual(['甲', '乙'])
    expect(out.find(a => a.source === '甲')?.patch.priority).toBe(1)
    expect(out.find(a => a.source === '乙')?.patch.priority).toBe(3)
    expect(out.some(a => a.source === '没测过的丙')).toBe(false)
  })

  it('有效样本不足 4 的源不参与排序（原位不动）', () => {
    const rows = [source('样本少的', 1, ['kw']), source('样本足的', 2, ['kw'])]
    // 样本少的：两批合计只有 2 个有效样本（2/2），达不到参与门槛
    const out = computeAdvice(rows, [
      batch({ 样本少的: { kw: { ok: 1 } }, 样本足的: { kw: { ok: 2, latencies: [100] } } }, new Date(Date.UTC(2026, 9, 8))),
      batch({ 样本少的: { kw: { ok: 1 } }, 样本足的: { kw: { ok: 2, latencies: [100] } } }, new Date(Date.UTC(2026, 9, 1))),
    ])
    expect(out.filter(a => a.kind === 'priority')).toEqual([])
  })

  it('只有一批有数据的源可以参与，但依据里要标注「仅一批有数据」', () => {
    const rows = [source('甲', 2, ['kw']), source('乙', 1, ['kw'])]
    const out = computeAdvice(rows, [
      batch({ 甲: { kw: { ok: 4, latencies: [100] } }, 乙: { kw: { ok: 1, bad: 1, latencies: [200] } } }, new Date(Date.UTC(2026, 9, 8))),
      batch({ 乙: { kw: { ok: 1, bad: 1, latencies: [200] } } }, new Date(Date.UTC(2026, 9, 1))),
    ]).filter(a => a.kind === 'priority')
    expect(out.map(a => `${a.source}→${a.patch.priority}`)).toEqual(['甲→1', '乙→2'])
    expect(out.find(a => a.source === '甲')?.evidence).toContain('仅一批有数据')
    expect(out.find(a => a.source === '乙')?.evidence).not.toContain('仅一批有数据')
  })

  it('单次最多调 4 个源、单个位移不超过 4：超限的置换环整环跳过，改完顺位仍唯一', () => {
    // 6 个源当前顺位 1..6 恰好是"越差越靠前"：1↔6 那个环位移 5 超限整环跳过；
    // 其余 4 个源在同一个环里（最大位移 3）→ 整环接受，正好用满 4 个源的名额
    const rows = [1, 2, 3, 4, 5, 6].map(n => source(`S${n}`, n, ['kw']))
    const cellOf = (n: number) => {
      const total = [0, 1, 2, 3, 4, 6][n - 1]
      const latestOk = Math.min(3, Math.floor(total / 2))
      const prevOk = total - latestOk
      return {
        latest: { kw: { ok: latestOk, bad: 3 - latestOk, latencies: [100] } },
        prev: { kw: { ok: prevOk, bad: 3 - prevOk, latencies: [100] } },
      }
    }
    const b1 = batch(Object.fromEntries([1, 2, 3, 4, 5, 6].map(n => [`S${n}`, cellOf(n).latest])), new Date(Date.UTC(2026, 9, 8)))
    const b2 = batch(Object.fromEntries([1, 2, 3, 4, 5, 6].map(n => [`S${n}`, cellOf(n).prev])), new Date(Date.UTC(2026, 9, 1)))
    const out = computeAdvice(rows, [b1, b2]).filter(a => a.kind === 'priority')
    // 4 个源在同一个置换环里：按调整后的顺位排 S5→2、S4→3、S2→4、S3→5
    expect(out.map(a => `${a.source}→${a.patch.priority}`)).toEqual(['S5→2', 'S4→3', 'S2→4', 'S3→5'])
    // 1↔6 那个环位移 5 超限，两个都没动
    expect(out.some(a => a.source === 'S1' || a.source === 'S6')).toBe(false)
    // 改完顺位仍然唯一
    const next = rows.map(r => out.find(a => a.path === r.path)?.patch.priority ?? r.priority)
    expect(new Set(next).size).toBe(rows.length)
  })

  it('分组排序：平台/成员建议在前（按类型），顺位建议单独成组排最后（按调整后顺位）', () => {
    const rows = [source('甲', 2, ['kw']), source('乙', 1, ['kw'])]
    const out = computeAdvice(rows, [
      batch({ 甲: { kw: { ok: 2, latencies: [100] }, tx: { ok: 2, latencies: [120] } }, 乙: { kw: { ok: 1, bad: 1, latencies: [300] } } }, new Date(Date.UTC(2026, 9, 8))),
      batch({ 甲: { kw: { ok: 2, latencies: [100] } }, 乙: { kw: { ok: 1, bad: 1, latencies: [300] } } }, new Date(Date.UTC(2026, 9, 1))),
    ])
    expect(out.map(a => a.kind)).toEqual(['add-pt', 'priority', 'priority'])
    expect(out.filter(a => a.kind === 'priority').map(a => `${a.source}→${a.patch.priority}`)).toEqual(['甲→1', '乙→2'])
  })

  it('sortAdvice：平台/成员建议按类型稳定排序在前，顺位建议按调整后顺位排最后', () => {
    type Advice = ReturnType<typeof computeAdvice>[number]
    const mk = (kind: Advice['kind'], id: string, priority?: number): Advice => ({
      id, kind, path: `${id}.js`, source: id, platforms: [], action: id, evidence: '',
      patch: priority !== undefined ? { priority } : {},
    })
    const list = [
      mk('priority', 'p2', 5),
      mk('add-member', 'm1'),
      mk('priority', 'p1', 2),
      mk('drop-pt', 'd1'),
      mk('add-pt', 'a1'),
    ]
    expect(sortAdvice(list).map(i => i.id)).toEqual(['a1', 'd1', 'm1', 'p1', 'p2'])
  })

  it('有实测的源不足 2 个就不动顺位；priority 有重复（顺序本身说不清）时整套跳过', () => {
    const solo = computeAdvice([source('甲', 3, ['kw'])], [
      batch({ 甲: { kw: { ok: 2 } } }, new Date(Date.UTC(2026, 9, 8))),
      batch({ 甲: { kw: { ok: 2 } } }, new Date(Date.UTC(2026, 9, 1))),
    ])
    expect(solo.filter(a => a.kind === 'priority')).toEqual([])
    const dup = computeAdvice([source('甲', 1, ['kw']), source('乙', 1, ['kw'])], [
      batch({ 甲: { kw: { ok: 2 } }, 乙: { kw: { ok: 1 } } }, new Date(Date.UTC(2026, 9, 8))),
      batch({ 甲: { kw: { ok: 2 } }, 乙: { kw: { ok: 1 } } }, new Date(Date.UTC(2026, 9, 1))),
    ])
    expect(dup.filter(a => a.kind === 'priority')).toEqual([])
  })

  it('顺序本来就对 ⇒ 一条顺位建议都不提', () => {
    const rows = [source('甲', 1, ['kw']), source('乙', 2, ['kw'])]
    const out = computeAdvice(rows, [
      batch({ 甲: { kw: { ok: 2, latencies: [100] } }, 乙: { kw: { ok: 2, latencies: [900] } } }, new Date(Date.UTC(2026, 9, 8))),
      batch({ 甲: { kw: { ok: 2, latencies: [100] } }, 乙: { kw: { ok: 2, latencies: [900] } } }, new Date(Date.UTC(2026, 9, 1))),
    ])
    expect(out).toEqual([])
  })
})

describe('固化：只认 id', () => {
  beforeEach(() => {
    mocks.updates.mockClear()
    mocks.settings.clear()
    mocks.configText = '{"sources":[]}'
  })

  it('客户端传上来的值一概不信：按 id 从"这一刻重算的建议"里取补丁', async () => {
    mocks.config.sources = [
      { path: 'custom-sources/甲.js', name: '甲', priority: 1, enabled: true, pt: ['kw', 'tx'] },
    ]
    mocks.prisma.sourceProbeRun.findMany.mockResolvedValue([
      { startedAt: new Date(Date.UTC(2026, 9, 8)) }, { startedAt: new Date(Date.UTC(2026, 9, 1)) },
    ] as never)
    const rowsFor = (runAt: Date, platform: string, outcome: string) =>
      ({ runAt, source: '甲', platform, outcome, latencyMs: 120, reason: null })
    mocks.prisma.sourceProbeResult.findMany.mockResolvedValue([
      rowsFor(new Date(Date.UTC(2026, 9, 8)), 'kg', 'ok'),
      rowsFor(new Date(Date.UTC(2026, 9, 1)), 'kg', 'ok'),
    ] as never)

    const view = await buildAdvice()
    expect(view.suggestions.map(a => a.id)).toEqual(['add-pt:custom-sources/甲.js'])

    await applyAdvice(['add-pt:custom-sources/甲.js'])
    expect(mocks.updates).toHaveBeenCalledWith([{ path: 'custom-sources/甲.js', pt: ['kw', 'tx', 'kg'] }])
    // 快照先落库，撤销才有东西可还原
    expect(mocks.settings.get(UNDO_SETTING_KEY)).toMatchObject({ text: '{"sources":[]}' })
  })

  it('一个勾 = 一组：这条源放回的两个平台一次写全，不会只写第一个', async () => {
    mocks.config.sources = [
      { path: 'custom-sources/甲.js', name: '甲', priority: 1, enabled: true, pt: ['kw'] },
    ]
    mocks.prisma.sourceProbeRun.findMany.mockResolvedValue([
      { startedAt: new Date(Date.UTC(2026, 9, 8)) }, { startedAt: new Date(Date.UTC(2026, 9, 1)) },
    ] as never)
    const rowsFor = (runAt: Date, platform: string) =>
      ({ runAt, source: '甲', platform, outcome: 'ok', latencyMs: 120, reason: null })
    mocks.prisma.sourceProbeResult.findMany.mockResolvedValue([
      rowsFor(new Date(Date.UTC(2026, 9, 8)), 'kg'), rowsFor(new Date(Date.UTC(2026, 9, 1)), 'kg'),
      rowsFor(new Date(Date.UTC(2026, 9, 8)), 'mg'), rowsFor(new Date(Date.UTC(2026, 9, 1)), 'mg'),
    ] as never)

    const view = await buildAdvice()
    expect(view.suggestions).toHaveLength(1)
    expect(view.suggestions[0].platforms).toEqual(['kg', 'mg'])
    await applyAdvice([view.suggestions[0].id])
    expect(mocks.updates).toHaveBeenCalledWith([{ path: 'custom-sources/甲.js', pt: ['kw', 'kg', 'mg'] }])
  })

  it('同一源同时勾「放回」和「摘除」⇒ 合成一份 pt，不按各自算好的数组互相覆盖', async () => {
    mocks.config.sources = [
      { path: 'custom-sources/甲.js', name: '甲', priority: 1, enabled: true, pt: ['kw', 'tx'] },
    ]
    mocks.prisma.sourceProbeRun.findMany.mockResolvedValue([
      { startedAt: new Date(Date.UTC(2026, 9, 8)) }, { startedAt: new Date(Date.UTC(2026, 9, 1)) },
    ] as never)
    const row = (runAt: Date, platform: string, outcome: string, reason: string | null = null) =>
      ({ runAt, source: '甲', platform, outcome, latencyMs: outcome === 'ok' ? 120 : 0, reason })
    mocks.prisma.sourceProbeResult.findMany.mockResolvedValue([
      row(new Date(Date.UTC(2026, 9, 8)), 'kg', 'ok'), row(new Date(Date.UTC(2026, 9, 1)), 'kg', 'ok'),
      row(new Date(Date.UTC(2026, 9, 8)), 'tx', 'fake', '假地址'), row(new Date(Date.UTC(2026, 9, 1)), 'tx', 'fake', '假地址'),
    ] as never)

    const view = await buildAdvice()
    expect(view.suggestions.map(s => `${s.kind}:${s.platforms.join('+')}`)).toEqual(['add-pt:kg', 'drop-pt:tx'])
    await applyAdvice(view.suggestions.map(s => s.id))
    expect(mocks.updates).toHaveBeenCalledWith([{ path: 'custom-sources/甲.js', pt: ['kw', 'kg'] }])
  })

  it('id 不在当前建议里（页面挂着旧建议）⇒ 一条都不写', async () => {
    mocks.config.sources = [{ path: 'custom-sources/甲.js', name: '甲', priority: 1, enabled: true, pt: ['kw'] }]
    mocks.prisma.sourceProbeRun.findMany.mockResolvedValue([] as never)
    expect(await applyAdvice(['drop-pt:custom-sources/甲.js'])).toEqual({ applied: 0, changed: 0 })
    expect(mocks.updates).not.toHaveBeenCalled()
    expect(mocks.settings.size).toBe(0)
  })
})

describe('computeAdvice：聚合成员增删', () => {
  it('两批全坏才摘成员；单批坏不摘；假音频单次即摘（即使两批都出货）', () => {
    const rows = [source('甲', 1, ['kw', 'tx']), source('乙', 2, ['kw'])]
    const b1 = batch({ 甲: { tx: { bad: 2, badReason: '取址超时' }, kw: { ok: 2 } }, 乙: { kw: { ok: 2 } } }, new Date(Date.UTC(2026, 9, 8)))
    const b2 = batch({ 甲: { tx: { bad: 2 }, kw: { ok: 2 } }, 乙: { kw: { ok: 2 } } }, new Date(Date.UTC(2026, 9, 1)))
    const members = [
      { sourceName: '甲', platform: 'tx' },
      { sourceName: '甲', platform: 'kw' },
      { sourceName: '乙', platform: 'kw' },
    ]
    const out = computeAdvice(rows, [b1, b2], {
      members,
      fakeKeys: new Set([probeCellKey('甲', 'kw')]),
    })
    const drops = out.filter(a => a.kind === 'drop-member')
    expect(drops.map(a => `${a.source}:${a.platforms.join('+')}`)).toEqual(['甲:kw+tx'])
    const evidence = drops[0].evidence
    expect(evidence).toContain('假音频')
    expect(evidence).toContain('连续两批判坏')
    expect(drops[0].patch.member).toEqual({ sourceName: '甲', add: [], remove: ['kw', 'tx'] })
  })

  it('最新一批周测判到假音频（fake）⇒ 单次即摘成员，哪怕上一批出货', () => {
    const rows = [source('试听源', 1, ['kw'])]
    const out = computeAdvice(rows, [
      batch({ 试听源: { kw: { bad: 2, fake: 2, badReason: '疑似试听片段（adts-aac）：时长=12.8s 期望=350s' } } }, new Date(Date.UTC(2026, 9, 8))),
      batch({ 试听源: { kw: { ok: 2 } } }, new Date(Date.UTC(2026, 9, 1))),
    ], { members: [{ sourceName: '试听源', platform: 'kw' }] })
    const drops = out.filter(a => a.kind === 'drop-member')
    expect(drops).toHaveLength(1)
    expect(drops[0].platforms).toEqual(['kw'])
    expect(drops[0].evidence).toContain('最新一批周测判到假音频')
    expect(drops[0].evidence).toContain('adts-aac')
  })

  it('最近一批判到假音频的格不建议加成员（哪怕同格另一首样本出货）', () => {
    const rows = [source('试听源', 1, ['kw'])]
    const out = computeAdvice(rows, [
      batch({ 试听源: { kw: { ok: 1, bad: 1, fake: 1, badReason: '疑似试听片段（adts-aac）' } } }, new Date(Date.UTC(2026, 9, 8))),
    ], { members: [] })
    expect(out.filter(a => a.kind === 'add-member')).toEqual([])
  })

  it('单批坏的另一批没测到 ⇒ 不摘成员（与 pt 同一套不对称门槛）', () => {
    const rows = [source('甲', 1, ['kw'])]
    const out = computeAdvice(rows, [
      batch({ 甲: { kw: { bad: 2 } } }, new Date(Date.UTC(2026, 9, 8))),
      batch({}, new Date(Date.UTC(2026, 9, 1))),
    ], { members: [{ sourceName: '甲', platform: 'kw' }] })
    expect(out.filter(a => a.kind === 'drop-member')).toEqual([])
  })

  it('死成员：pt 已不含该平台、源已停用/删除 ⇒ 建议摘掉，哪怕周测出货', () => {
    const rows = [source('甲', 1, ['kw'])]
    const b1 = batch({ 甲: { tx: { ok: 2 }, kw: { ok: 2 } } }, new Date(Date.UTC(2026, 9, 8)))
    const b2 = batch({ 甲: { tx: { ok: 2 }, kw: { ok: 2 } } }, new Date(Date.UTC(2026, 9, 1)))
    const out = computeAdvice(rows, [b1, b2], {
      members: [
        { sourceName: '甲', platform: 'tx' },
        { sourceName: '已停用的乙', platform: 'kw' },
      ],
    })
    const drops = out.filter(a => a.kind === 'drop-member')
    expect(drops.map(a => `${a.source}:${a.platforms.join('+')}`)).toEqual(['甲:tx', '已停用的乙:kw'])
    expect(drops[0].evidence).toContain('死成员')
    expect(drops[1].evidence).toContain('死成员')
  })

  it('最新一批出货且 pt 允许才加成员；pt 不允许的不加；证据区分「上一批没测到」', () => {
    const rows = [source('甲', 1, ['kw']), source('乙', 2, ['kw', 'tx'])]
    const out = computeAdvice(rows, [
      batch({ 甲: { kw: { ok: 2 }, tx: { ok: 2 } }, 乙: { kw: { ok: 2, latencies: [120, 160] } } }, new Date(Date.UTC(2026, 9, 8))),
      batch({ 甲: { kw: { ok: 2 } } }, new Date(Date.UTC(2026, 9, 1))),
    ], { members: [{ sourceName: '甲', platform: 'kw' }] })
    const adds = out.filter(a => a.kind === 'add-member')
    // 甲 tx 虽然出货但 pt 不含 tx，不加；甲 kw 已在成员里，不加
    expect(adds.map(a => `${a.source}:${a.platforms.join('+')}`)).toEqual(['乙:kw'])
    expect(adds[0].action).toBe('把 酷我 加进聚合成员')
    expect(adds[0].evidence).toContain('最近一批 2/2 出货，中位 120ms')
    expect(adds[0].evidence).toContain('上一批没测到这一格')
    expect(adds[0].patch.member).toEqual({ sourceName: '乙', add: ['kw'], remove: [] })
  })

  it('只有一批周测时加成员照样提，证据写「只有这一批周测可比」', () => {
    const rows = [source('甲', 1, ['kw'])]
    const out = computeAdvice(rows, [
      batch({ 甲: { kw: { ok: 2 } } }, new Date(Date.UTC(2026, 9, 8))),
    ], { members: [] })
    const adds = out.filter(a => a.kind === 'add-member')
    expect(adds).toHaveLength(1)
    expect(adds[0].evidence).toContain('只有这一批周测可比')
  })

  it('先算摘掉的名额再按出货率排序加，加到上限为止（64 上限不越界）', () => {
    const rows = [source('稳的', 1, ['kw', 'tx']), source('弱的', 2, ['kw', 'tx'])]
    const b1 = batch({
      稳的: { kw: { ok: 2 }, tx: { ok: 2 } },
      弱的: { kw: { ok: 1, bad: 1 }, tx: { ok: 1, bad: 1 } },
    }, new Date(Date.UTC(2026, 9, 8)))
    const out = computeAdvice(rows, [b1], {
      // 3 个成员里 2 个是死成员，摘掉后剩 1，上限 2 ⇒ 只剩 1 个名额
      members: [
        { sourceName: '稳的', platform: 'kw' },
        { sourceName: '占位', platform: 'kw' },
        { sourceName: '已停用的丙', platform: 'kw' },
      ],
      maxMembers: 2,
    })
    const drops = out.filter(a => a.kind === 'drop-member')
    const adds = out.filter(a => a.kind === 'add-member')
    expect(drops.map(a => a.source)).toEqual(['占位', '已停用的丙'])
    // 只剩 1 格：稳的出货率 100% 先拿，弱的拿不到
    expect(adds.map(a => `${a.source}:${a.platforms.join('+')}`)).toEqual(['稳的:tx'])
    const totalMembers = 3 - drops.reduce((n, a) => n + a.platforms.length, 0)
      + adds.reduce((n, a) => n + a.platforms.length, 0)
    expect(totalMembers).toBeLessThanOrEqual(2)
  })
})

describe('聚合成员固化与撤销', () => {
  const baseComposite = {
    enabled: true,
    members: [{ sourceName: '甲', platform: 'tx' }],
    crossPlatformMode: 'fallback',
    width: 6,
    holdMs: 2_000,
    resolveMs: 8_000,
    headerMs: 3_000,
    chainMs: 12_000,
  }

  beforeEach(() => {
    mocks.updates.mockClear()
    mocks.settings.clear()
    mocks.configText = '{"sources":[]}'
    _clearCompositeSettingsCacheForTest()
    _resetFakeMarksForTest()
    sourceHealth.reset()
  })

  afterEach(() => {
    _clearCompositeSettingsCacheForTest()
    _resetFakeMarksForTest()
    mocks.settings.delete(COMPOSITE_SETTING_KEY)
  })

  const twoRuns = () => mocks.prisma.sourceProbeRun.findMany.mockResolvedValue([
    { startedAt: new Date(Date.UTC(2026, 9, 8)) }, { startedAt: new Date(Date.UTC(2026, 9, 1)) },
  ] as never)

  it('勾 drop-member + add-member ⇒ 先摘后加写回 composite 配置，快照带 composite，可撤销', async () => {
    mocks.config.sources = [
      { path: 'custom-sources/甲.js', name: '甲', priority: 1, enabled: true, pt: ['kw', 'tx'] },
      { path: 'custom-sources/乙.js', name: '乙', priority: 2, enabled: true, pt: ['kw'] },
    ]
    mocks.settings.set(COMPOSITE_SETTING_KEY, baseComposite)
    twoRuns()
    const row = (runAt: Date, source: string, platform: string, outcome: string) =>
      ({ runAt, source, platform, outcome, latencyMs: outcome === 'ok' ? 120 : 0, reason: outcome === 'ok' ? null : '取址超时' })
    mocks.prisma.sourceProbeResult.findMany.mockResolvedValue([
      row(new Date(Date.UTC(2026, 9, 8)), '甲', 'tx', 'timeout'), row(new Date(Date.UTC(2026, 9, 1)), '甲', 'tx', 'timeout'),
      row(new Date(Date.UTC(2026, 9, 8)), '乙', 'kw', 'ok'), row(new Date(Date.UTC(2026, 9, 1)), '乙', 'kw', 'ok'),
    ] as never)

    const view = await buildAdvice()
    const ids = view.suggestions.filter(a => a.kind === 'drop-member' || a.kind === 'add-member').map(a => a.id)
    expect(ids).toEqual(['drop-member:custom-sources/甲.js', 'add-member:custom-sources/乙.js'])

    await applyAdvice(ids)
    const saved = mocks.settings.get(COMPOSITE_SETTING_KEY) as typeof baseComposite
    expect(saved.members).toEqual([{ sourceName: '乙', platform: 'kw' }])
    expect(mocks.settings.get(UNDO_SETTING_KEY)).toMatchObject({ composite: { members: [{ sourceName: '甲', platform: 'tx' }] } })

    await undoAdvice()
    const restored = mocks.settings.get(COMPOSITE_SETTING_KEY) as typeof baseComposite
    expect(restored.members).toEqual([{ sourceName: '甲', platform: 'tx' }])
    expect(mocks.settings.get(UNDO_SETTING_KEY)).toBeNull()
  })

  it('健康账本记到假音频 ⇒ buildAdvice 提出 drop-member（周测两批都出货也一样）', async () => {
    mocks.config.sources = [
      { path: 'custom-sources/假音频源.js', name: '假音频源', priority: 1, enabled: true, pt: ['kw'] },
    ]
    mocks.settings.set(COMPOSITE_SETTING_KEY, {
      ...baseComposite,
      members: [{ sourceName: '假音频源', platform: 'kw' }],
    })
    twoRuns()
    const row = (runAt: Date) => ({ runAt, source: '假音频源', platform: 'kw', outcome: 'ok', latencyMs: 100, reason: null })
    mocks.prisma.sourceProbeResult.findMany.mockResolvedValue([
      row(new Date(Date.UTC(2026, 9, 8))), row(new Date(Date.UTC(2026, 9, 1))),
    ] as never)
    sourceHealth.recordByte('假音频源', 'kw', 'fake', '疑似试听片段（adts-aac）：时长=12.5s 期望=251s')

    const view = await buildAdvice()
    const drop = view.suggestions.find(a => a.kind === 'drop-member')
    expect(drop).toBeDefined()
    expect(drop?.source).toBe('假音频源')
    expect(drop?.platforms).toEqual(['kw'])
    expect(drop?.evidence).toContain('假音频')
  })

  it('持久化的真实流量假音频标记（重启后内存账本已空）仍能触发 drop-member 并阻止加回', async () => {
    mocks.config.sources = [
      { path: 'custom-sources/甲.js', name: '甲', priority: 1, enabled: true, pt: ['kw'] },
      { path: 'custom-sources/乙.js', name: '乙', priority: 2, enabled: true, pt: ['kw'] },
    ]
    mocks.settings.set(COMPOSITE_SETTING_KEY, {
      ...baseComposite,
      members: [{ sourceName: '甲', platform: 'kw' }],
    })
    twoRuns()
    const row = (runAt: Date, source: string) => ({ runAt, source, platform: 'kw', outcome: 'ok', latencyMs: 100, reason: null })
    mocks.prisma.sourceProbeResult.findMany.mockResolvedValue([
      row(new Date(Date.UTC(2026, 9, 8)), '甲'), row(new Date(Date.UTC(2026, 9, 1)), '甲'),
      row(new Date(Date.UTC(2026, 9, 8)), '乙'), row(new Date(Date.UTC(2026, 9, 1)), '乙'),
    ] as never)
    await markFake('甲', 'kw', '疑似试听片段（adts-aac）：时长=12.5s 期望=251s', 'kw-157580814')

    const view = await buildAdvice()
    const drop = view.suggestions.find(a => a.kind === 'drop-member')
    expect(drop?.source).toBe('甲')
    expect(drop?.platforms).toEqual(['kw'])
    expect(drop?.evidence).toContain('假音频')
    // 乙周测两批都出货且没有 fake 证据，仍应建议加成员
    expect(view.suggestions.some(a => a.kind === 'add-member' && a.source === '乙')).toBe(true)

    // 乙也出现真实流量假音频 → 不再建议加成员
    await markFake('乙', 'kw', '疑似试听片段', 'kw-2')
    const view2 = await buildAdvice()
    expect(view2.suggestions.some(a => a.kind === 'add-member' && a.source === '乙')).toBe(false)
  })
})
