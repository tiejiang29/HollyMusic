/**
 * 按周测结果给「改 `pt` / 改 priority / 增删聚合成员」的建议 —— **只给建议，不自动改配置**。
 *
 * 为什么不是自动改写（用户 2026-10-07 定的形态，两条护栏都在档里）：
 * - `priority` 手工排序是他认定的基线，"让程序自动改写它"曾被摸底数据否决过一次，
 *   理由是马太效应：没数据的源被压到队尾之后就再也拿不到数据。这里的前提就是那条否决
 *   被修好之后才成立的（周测现在能覆盖全矩阵），但**决定权仍在人**：面板点一下才写。
 * - `music-sources.json` 只有一个原子写入者，任何"后台悄悄改配置"都等于开第二条写路径。
 *
 * 门槛是**不对称**的：「摘掉平台 / 摘掉聚合成员」与「调整顺位」要连续两批同向才提，
 * 「放回平台 / 加进聚合成员」最新一批出货就提。两边误判的代价不一样 —— 只按最新一批就摘，
 * 一首冷门歌没版权、或某次网络抖动，就足够把一个好好干着的平台的源摘掉，而且它再也拿不到
 * 翻案的数据；放错了只是那个平台多试一次不行，3c 会熔断、下一批还会再建议摘。
 * 同理，`no-address`（源里没这首歌）与 `unsupported`（脚本压根没这个平台）都不算坏证据
 * —— 与账本那边的口径一致。
 *
 * 聚合成员（`audioComposite.members`）的两条额外判据：
 * - **假音频单次即摘**：健康账本记到 `byte:fake`（试听片段 / 假音频）是字节级确定性证据，
 *   不用等第二批；它和"取址失败"不是一回事，留着只会白占一个并发名额。
 * - **死成员清理**：成员还在、但源已停用或 `pt` 白名单已不含该平台 —— 竞速时本来就会被
 *   `eligibleFor` 过滤掉，纯占名额，建议摘掉。
 * 加成员同样要过 `pt` 闸门与 64 成员上限（先算摘掉的，再加，按出货率排序，超出的不加）。
 *
 * **一个源的一个方向算一条建议**（面板一行一个勾）：一次常同时出三四个平台，逐平台成行会把
 * 卡片撑成一堵墙，而它们的证据强度是一样的。合并的只是点击次数 —— 每个平台的出货数字仍各自
 * 留在 evidence 里，不糊成一句笼话。
 */
import { logger } from '@/lib/logger'
import { readSetting, writeSetting } from '@/lib/services/app-setting'
import {
  readConfig, readConfigText, writeConfigText, updateSourcesBatch,
} from '@/lib/services/source-manager-service'
import {
  MAX_COMPOSITE_MEMBERS, getCompositeSettings, saveCompositeSettings, type CompositeSettings,
} from '@/lib/services/composite-source'
import { PLATFORMS, probeCellKey, recentProbeBatches, type ProbeBatch, type ProbeBatchCell } from '@/lib/services/source-probe'
import { sourceHealth } from '@/lib/server/source-health'
import { activeFakeKeys } from '@/lib/server/source-fake-marks'

/** 固化前拍的配置原文快照，只留最近一份（撤销是"退回上一步"，不是版本历史） */
export const UNDO_SETTING_KEY = 'source_advice_undo'

export type AdviceKind = 'add-pt' | 'drop-pt' | 'priority' | 'add-member' | 'drop-member'

export interface AdvicePatch {
  pt?: string[]
  priority?: number
  /** 聚合成员增删（`audioComposite.members`）：按源名定位，一次可带多个平台 */
  member?: { sourceName: string; add: string[]; remove: string[] }
}

export interface Advice {
  /** 稳定键，面板勾选与固化都靠它：`kind:路径`（一条 = 一个源的一个方向，里面带上所有平台） */
  id: string
  kind: AdviceKind
  path: string
  /** 周测与账本用的源名（`config.name || path`） */
  source: string
  /** 这一组涉及的平台（放回/摘除/成员增删）；顺位建议用不上平台，是空数组 */
  platforms: string[]
  /** 面板那行人话："把 酷我 / 腾讯 / 咪咕 加回支持平台" */
  action: string
  /** 依据：一个平台一段，"酷我 2/2 出货，中位 264ms（上一批 0/2 出货）；腾讯 …" */
  evidence: string
  /** 固化时真正写进配置的值。客户端只传 id，这份由服务端自己算 */
  patch: AdvicePatch
}

export interface AdviceRow {
  path: string
  name: string
  priority: number
  pt: string[]
}

export interface AdviceContext {
  /**
   * 当前聚合成员（源名 × 平台），顺序即竞速波次。**不传 = 不计算成员建议**
   * （聚合源关闭时成员不生效，不该给增删建议）。
   */
  members?: readonly { sourceName: string; platform: string }[]
  /** 健康账本里记到假音频的 `源\u0000平台` 键（`byte:fake` 等） */
  fakeKeys?: ReadonlySet<string>
  /** 聚合成员上限，默认 64 */
  maxMembers?: number
}

const PLATFORM_LABELS: Record<string, string> = { tx: '腾讯', wy: '网易', kw: '酷我', kg: '酷狗', mg: '咪咕' }
const platformLabel = (platform: string): string => PLATFORM_LABELS[platform] ?? platform

const median = (values: number[]): number | null => {
  if (!values.length) return null
  const sorted = [...values].sort((a, b) => a - b)
  return Math.round(sorted[Math.floor((sorted.length - 1) / 2)])
}

/** 一格的说法："2/2 出货，中位 340ms"；拿不到格就说"没测过" */
function cellSummary(cells: Array<ProbeBatchCell | undefined>): string {
  const got = cells.filter((c): c is ProbeBatchCell => !!c)
  if (!got.length) return '没测过'
  const samples = got.reduce((sum, c) => sum + c.samples, 0)
  const ok = got.reduce((sum, c) => sum + c.okCount, 0)
  const latency = median(got.flatMap(c => c.latencies))
  return `${ok}/${samples} 出货${latency !== null ? `，中位 ${latency}ms` : ''}`
}

/**
 * 一个源的一组同类改动合成一条建议（面板上一行一个勾）：`add-pt` 与 `drop-pt` 在同一条源上
 * 常常一次就出三四个平台，逐平台一行会把卡片撑成一堵墙，而这几个平台的证据强度是一样的。
 * 每条都带着自己的数字，勾选是整组，固化仍是服务端按 id 重算 —— 只是少了几次点击。
 */
function groupAdvice(
  kind: 'add-pt' | 'drop-pt',
  row: AdviceRow,
  items: { platform: string; latest: ProbeBatchCell; prev?: ProbeBatchCell }[],
  make: (platform: string, item: { latest: ProbeBatchCell; prev?: ProbeBatchCell }) => string,
  patch: string[],
): Advice {
  const platforms = items.map(i => i.platform)
  return {
    id: `${kind}:${row.path}`, kind, path: row.path, source: row.name, platforms,
    action: kind === 'add-pt'
      ? `把 ${platforms.map(platformLabel).join(' / ')} 加回支持平台`
      : `把 ${platforms.map(platformLabel).join(' / ')} 从支持平台里摘掉`,
    evidence: items.map(i => make(i.platform, i)).join('；'),
    patch: { pt: patch },
  }
}

/**
 * 纯函数：给一批源配置 + 最近几批周测 + 聚合成员上下文，算出建议。
 * 拆出来是为了能直测 —— 固化写的是生产配置，判据不能只靠端到端验。
 */
export function computeAdvice(rows: AdviceRow[], batches: ProbeBatch[], ctx: AdviceContext = {}): Advice[] {
  const [latest, prev] = batches
  // 一批都没有就什么都谈不上。只有一批时仍能提"放回"（不对称的理由见下面那段），
  // 但"摘除"与"顺位"要等第二批同向 —— 它们会动到用户实际会撞上的东西
  if (!latest) return []
  const out: Advice[] = []

  for (const row of rows) {
    const add: { platform: string; latest: ProbeBatchCell; prev?: ProbeBatchCell }[] = []
    const drop: { platform: string; latest: ProbeBatchCell; prev?: ProbeBatchCell }[] = []
    for (const platform of PLATFORMS) {
      const a = latest.cells.get(probeCellKey(row.name, platform))
      const b = prev?.cells.get(probeCellKey(row.name, platform))
      if (!a) continue
      const inPt = row.pt.length === 0 || row.pt.includes(platform)
      // 放回与摘除的门槛**故意不对称**：
      // - 放回只要最新一批出货。误放的代价是"那个平台又多试了一次不行"（3c 会熔断、下一批还会建议摘掉），
      //   而要求两批同向在这里几乎永远凑不齐 —— 绕过 pt 真测之前那些格全是 `unsupported`，
      //   上一批"没测到"不该成为不提放回的借口。
      // - 摘除必须两批同向：误摘的代价是一个好平台再没有上场机会，也没有数据能翻案。
      const bothBad = !!prev && !!b && a.okCount === 0 && a.badCount > 0 && b.okCount === 0 && b.badCount > 0
      if (!inPt && a.okCount > 0) add.push({ platform, latest: a, prev: b })
      else if (inPt && row.pt.length > 0 && bothBad) drop.push({ platform, latest: a, prev: b })
    }
    if (add.length) {
      out.push(groupAdvice('add-pt', row, add,
        (platform, { latest: a, prev: b }) => `${platformLabel(platform)} 最近一批 ${cellSummary([a])}`
          + (!prev ? '（只有这一批周测可比）'
            : !b ? '（上一批没测到这一格）'
              : `（上一批 ${cellSummary([b])}）`),
        // 按平台清单的顺序补回去，保持配置里 pt 的写法稳定（否则每次固化都换一遍顺序）
        [...PLATFORMS].filter(p => row.pt.includes(p) || add.some(i => i.platform === p))))
    }
    if (drop.length) {
      out.push(groupAdvice('drop-pt', row, drop,
        (platform, { latest: a, prev: b }) => `${platformLabel(platform)} 连续两批判坏：${b?.badReason ?? a.badReason ?? '原因未记'}`,
        row.pt.filter(p => !drop.some(i => i.platform === p))))
    }
  }

  // —— 聚合成员增删（只有传了 members 才算：聚合源关闭时成员不生效） ——
  if (ctx.members) {
    const members = ctx.members
    const fakeKeys = ctx.fakeKeys ?? new Set<string>()
    const maxMembers = ctx.maxMembers ?? MAX_COMPOSITE_MEMBERS
    const rowByName = new Map(rows.map(row => [row.name, row]))
    const memberKeys = new Set(members.map(m => `${m.sourceName}\u0000${m.platform}`))

    // 摘成员：假音频（单次即摘）/ 连续两批判坏 / 死成员（源已停用或 pt 已不含该平台）
    const dropBySource = new Map<string, { row?: AdviceRow; items: { platform: string; reason: string }[] }>()
    for (const member of members) {
      const row = rowByName.get(member.sourceName)
      const key = probeCellKey(member.sourceName, member.platform)
      const a = latest.cells.get(key)
      const b = prev?.cells.get(key)
      const bothBad = !!prev && !!a && !!b && a.okCount === 0 && a.badCount > 0 && b.okCount === 0 && b.badCount > 0
      const fake = fakeKeys.has(key)
      // 周测自己判到的假音频/试听片段：结果落库（SourceProbeResult），重启不丢，同样单次即摘
      const fakeProbe = (a?.fakeCount ?? 0) > 0
      const dead = !row || (row.pt.length > 0 && !row.pt.includes(member.platform))
      if (!fake && !fakeProbe && !bothBad && !dead) continue
      const reasons: string[] = []
      if (fake) reasons.push('健康账本记到假音频/试听片段（byte:fake）')
      if (fakeProbe) reasons.push(`最新一批周测判到假音频/试听片段：${a?.badReason ?? '原因未记'}`)
      if (bothBad) reasons.push(`连续两批判坏：${b?.badReason ?? a?.badReason ?? '原因未记'}`)
      if (dead) reasons.push(row ? '配置的 pt 已不含该平台（死成员）' : '音源已停用或已删除（死成员）')
      const entry = dropBySource.get(member.sourceName) ?? { row, items: [] }
      entry.items.push({ platform: member.platform, reason: reasons.join('；') })
      dropBySource.set(member.sourceName, entry)
    }
    let dropCount = 0
    for (const [sourceName, entry] of dropBySource) {
      dropCount += entry.items.length
      // 平台按统一清单顺序写，配置/面板不会因为成员原顺序不同而抖动
      const platforms = PLATFORMS.filter(p => entry.items.some(i => i.platform === p))
      const orderedItems = platforms.map(p => entry.items.find(i => i.platform === p)!)
      const path = entry.row?.path ?? sourceName
      out.push({
        id: `drop-member:${path}`, kind: 'drop-member', path, source: sourceName, platforms,
        action: `把 ${platforms.map(platformLabel).join(' / ')} 从聚合成员里摘掉`,
        evidence: orderedItems.map(i => `${platformLabel(i.platform)}：${i.reason}`).join('；'),
        patch: { member: { sourceName, add: [], remove: platforms } },
      })
    }

    // 加成员：先算摘掉后还剩多少名额，再按「两批出货率 → 绝对出货数 → 延迟 → 原顺位」排序
    const slots = Math.max(0, maxMembers - (members.length - dropCount))
    if (slots > 0) {
      const candidates = rows.map(row => {
        const platforms = PLATFORMS.filter(platform => {
          if (memberKeys.has(`${row.name}\u0000${platform}`)) return false
          if (row.pt.length > 0 && !row.pt.includes(platform)) return false
          // 真实流量（内存账本或持久标记）记过假音频的格不加：周测两首样本正常也不算数
          if (fakeKeys.has(probeCellKey(row.name, platform))) return false
          const cell = latest.cells.get(probeCellKey(row.name, platform))
          // 最近一批判到假音频的格不加（哪怕同一格另一首样本出货）：时长/字节证据比"能取到地址"更硬
          return !!cell && cell.okCount > 0 && (cell.fakeCount ?? 0) === 0
        })
        if (!platforms.length) return null
        let ok = 0
        let effective = 0
        const latencies: number[] = []
        for (const b of [latest, prev]) {
          if (!b) continue
          for (const p of PLATFORMS) {
            const c = b.cells.get(probeCellKey(row.name, p))
            if (!c) continue
            ok += c.okCount
            effective += c.okCount + c.badCount
            latencies.push(...c.latencies)
          }
        }
        return {
          row, platforms,
          rate: effective > 0 ? ok / effective : 0,
          ok,
          latency: median(latencies) ?? Number.MAX_SAFE_INTEGER,
        }
      }).filter((item): item is NonNullable<typeof item> => !!item)
      candidates.sort((x, y) => y.rate - x.rate || y.ok - x.ok || x.latency - y.latency
        || x.row.priority - y.row.priority || x.row.name.localeCompare(y.row.name))
      let left = slots
      for (const candidate of candidates) {
        if (left <= 0) break
        const picked = candidate.platforms.slice(0, left)
        left -= picked.length
        out.push({
          id: `add-member:${candidate.row.path}`, kind: 'add-member',
          path: candidate.row.path, source: candidate.row.name, platforms: picked,
          action: `把 ${picked.map(platformLabel).join(' / ')} 加进聚合成员`,
          evidence: picked.map(platform => {
            const a = latest.cells.get(probeCellKey(candidate.row.name, platform))
            const b = prev?.cells.get(probeCellKey(candidate.row.name, platform))
            return `${platformLabel(platform)} 最近一批 ${cellSummary([a])}`
              + (!prev ? '（只有这一批周测可比）'
                : !b ? '（上一批没测到这一格）'
                  : `（上一批 ${cellSummary([b])}）`)
          }).join('；'),
          patch: { member: { sourceName: candidate.row.name, add: picked, remove: [] } },
        })
      }
    }
  }

  // priority 是**全局顺位**（瀑布按它排一次，再按平台筛），所以只能有一套建议。
  // 真数据上踩过：按平台各算一份时，同一个源在酷我被提到 1、在腾讯被压到 6，勾两条就互相覆盖。
  if (!prev) return out
  const batchList = [latest, prev]
  const ranked = rows
    .map(row => {
      const cells = batchList.flatMap(b =>
        PLATFORMS.map(p => b.cells.get(probeCellKey(row.name, p))).filter((c): c is ProbeBatchCell => !!c))
      const perBatch = batchList.map(b =>
        PLATFORMS.some(p => (b.cells.get(probeCellKey(row.name, p))?.okCount ?? 0) > 0))
      const okPlatforms = new Set(batchList.flatMap(b => PLATFORMS.filter(p => (b.cells.get(probeCellKey(row.name, p))?.okCount ?? 0) > 0)))
      return {
        row,
        measured: cells.length > 0,
        okBatches: perBatch.filter(Boolean).length,
        okPlatforms: okPlatforms.size,
        latency: median(cells.flatMap(c => c.latencies)),
        samples: cells.reduce((sum, c) => sum + c.samples, 0),
        okSamples: cells.reduce((sum, c) => sum + c.okCount, 0),
      }
    })
    .filter(entry => entry.measured)
  if (ranked.length >= 2) {
    const slots = ranked.map(r => r.row.priority).sort((x, y) => x - y)
    // 有重复值说明这份配置的顺序本身就说不清，那就别重排
    if (new Set(slots).size === slots.length) {
      ranked.sort((x, y) => y.okBatches - x.okBatches
        || y.okPlatforms - x.okPlatforms
        || (x.latency ?? Number.MAX_SAFE_INTEGER) - (y.latency ?? Number.MAX_SAFE_INTEGER)
        || x.row.priority - y.row.priority
        || x.row.name.localeCompare(y.row.name))
      ranked.forEach((entry, index) => {
        if (entry.row.priority === slots[index]) return
        out.push({
          id: `priority:${entry.row.path}`, kind: 'priority', path: entry.row.path, source: entry.row.name, platforms: [],
          action: `全局顺位 ${entry.row.priority} → ${slots[index]}`,
          evidence: `两批合计 ${entry.okSamples}/${entry.samples} 出货、能出 ${entry.okPlatforms} 个平台`
            + `${entry.latency !== null ? `，中位 ${entry.latency}ms` : ''}（${ranked.length} 个有实测的源一起排；没实测过的源不参与也不动）`,
          patch: { priority: slots[index] },
        })
      })
    }
  }
  return out
}

export interface AdviceView {
  suggestions: Advice[]
  /** 参与判断的批数（<2 时建议恒为空） */
  batchesUsed: number
  lastRunAt: string | null
  canUndo: boolean
}

/** 读配置 + 最近四批周测 + 聚合成员 + 健康账本的假音频记录，算当前建议。纯读，不动任何文件 */
export async function buildAdvice(): Promise<AdviceView> {
  const [config, batches, undo, composite] = await Promise.all([
    readConfig(), recentProbeBatches(4), readSetting<{ savedAt?: string } | null>(UNDO_SETTING_KEY, null),
    getCompositeSettings(),
  ])
  const rows: AdviceRow[] = config.sources.filter(s => s.enabled).map(s => ({
    path: s.path, name: s.name || s.path, priority: s.priority, pt: s.pt ?? [],
  }))
  const fakeKeys = new Set<string>()
  for (const view of sourceHealth.snapshot()) {
    if (Object.keys(view.badKinds).some(kind => kind.includes('fake'))) {
      fakeKeys.add(`${view.source}\u0000${view.platform}`)
    }
  }
  // 真实流量的假音频证据会持久化（AppSetting，14 天 TTL）：内存账本重启清零后，
  // 这里仍能读到，避免把刚摘掉的假音频源又建议加回聚合
  for (const key of await activeFakeKeys()) fakeKeys.add(key)
  return {
    suggestions: computeAdvice(rows, batches, {
      // 聚合源关闭时成员不生效，也不该给增删建议
      members: composite.enabled ? composite.members : undefined,
      fakeKeys,
      maxMembers: MAX_COMPOSITE_MEMBERS,
    }),
    batchesUsed: batches.length,
    lastRunAt: batches[0]?.runAt.toISOString() ?? null,
    canUndo: !!undo?.savedAt,
  }
}

/**
 * 固化勾选的那几条建议。
 *
 * **只认 id**：客户端传上来的 patch 值一概不信 —— 建议是这一刻算出来的，写进配置的必须
 * 是同一刻服务端自己算的那份，否则面板上挂着旧页面点固化就会按旧值覆盖（跟导入只认
 * candidateId 是同一个理由）。
 */
export async function applyAdvice(ids: string[]): Promise<{ applied: number; changed: number }> {
  const picked = new Set(ids)
  const { suggestions } = await buildAdvice()
  const chosen = suggestions.filter(item => picked.has(item.id))
  if (!chosen.length) return { applied: 0, changed: 0 }

  // 同一条源可能被勾了好几条（"把酷我/腾讯加回来"、"把咪咕摘掉"、"顺位 5→2"各自一条），
  // 所以要按"当前配置 + 所有增删"重算一份 pt，不能把各自算好的数组互相覆盖
  const plan = new Map<string, { add: string[]; remove: string[]; priority?: number }>()
  const memberPlan = new Map<string, { add: string[]; remove: string[] }>()
  for (const item of chosen) {
    if (item.kind === 'add-member' || item.kind === 'drop-member') {
      const member = item.patch.member
      if (!member) continue
      const entry = memberPlan.get(member.sourceName) ?? { add: [], remove: [] }
      entry.add.push(...member.add)
      entry.remove.push(...member.remove)
      memberPlan.set(member.sourceName, entry)
      continue
    }
    const entry = plan.get(item.path) ?? { add: [], remove: [] }
    if (item.kind === 'add-pt') entry.add.push(...item.platforms)
    if (item.kind === 'drop-pt') entry.remove.push(...item.platforms)
    if (item.patch.priority !== undefined) entry.priority = item.patch.priority
    plan.set(item.path, entry)
  }
  const config = await readConfig()
  const patches: Array<{ path: string; pt?: string[]; priority?: number }> = []
  for (const [path, entry] of plan) {
    const source = config.sources.find(s => s.path === path)
    if (!source) continue
    const base = source.pt ?? []
    const patch: { pt?: string[]; priority?: number } = {}
    // 只在 pt 非空时改它：pt 空 = "全平台都支持"的隐式状态，勾出来的建议在这种配置下不存在
    if ((entry.add.length || entry.remove.length) && base.length) {
      patch.pt = PLATFORMS.filter(p => (base.includes(p) || entry.add.includes(p)) && !entry.remove.includes(p))
    }
    if (entry.priority !== undefined) patch.priority = entry.priority
    if (patch.pt !== undefined || entry.priority !== undefined) patches.push({ path, ...patch })
  }

  // 聚合成员：先摘后加，去重；建议层已按 64 上限算过，这里再兜一道，绝不写入超限清单
  const composite = await getCompositeSettings()
  let nextMembers: CompositeSettings['members'] | null = null
  let memberChangedSources = 0
  if (memberPlan.size > 0) {
    const removeKeys = new Set<string>()
    for (const [sourceName, entry] of memberPlan) {
      for (const p of entry.remove) removeKeys.add(`${sourceName}\u0000${p}`)
    }
    const kept = composite.members.filter(m => !removeKeys.has(`${m.sourceName}\u0000${m.platform}`))
    const seen = new Set(kept.map(m => `${m.sourceName}\u0000${m.platform}`))
    const added: CompositeSettings['members'] = []
    for (const [sourceName, entry] of memberPlan) {
      for (const platform of PLATFORMS) {
        if (!entry.add.includes(platform)) continue
        const key = `${sourceName}\u0000${platform}`
        if (seen.has(key) || removeKeys.has(key)) continue
        seen.add(key)
        added.push({ sourceName, platform })
      }
    }
    const next = [...kept, ...added]
    const same = next.length === composite.members.length
      && next.every((m, i) => m.sourceName === composite.members[i].sourceName && m.platform === composite.members[i].platform)
    if (!same && next.length <= MAX_COMPOSITE_MEMBERS) {
      nextMembers = next
      memberChangedSources = memberPlan.size
    }
  }

  if (!patches.length && !nextMembers) return { applied: 0, changed: 0 }

  const snapshot = await readConfigText()
  const undoRecord: { savedAt: string; text: string; composite?: CompositeSettings } = {
    savedAt: new Date().toISOString(), text: snapshot,
  }
  if (nextMembers) undoRecord.composite = composite
  await writeSetting(UNDO_SETTING_KEY, undoRecord)

  const changed = patches.length ? await updateSourcesBatch(patches) : 0
  if (nextMembers) await saveCompositeSettings({ members: nextMembers })
  logger.info('[source-advice] 固化建议', {
    条数: chosen.length, 改动源数: changed, 聚合成员: nextMembers ? nextMembers.length : '未改',
  })
  return { applied: chosen.length, changed: changed + memberChangedSources }
}

/** 撤销上次固化：按原文还原配置与聚合成员。没有快照就是无事可做，不报错 */
export async function undoAdvice(): Promise<{ restored: boolean; reason?: string }> {
  const undo = await readSetting<{ savedAt?: string; text?: string; composite?: CompositeSettings } | null>(UNDO_SETTING_KEY, null)
  if (!undo?.text) return { restored: false, reason: '没有可撤销的固化记录' }
  await writeConfigText(undo.text)
  if (undo.composite) await saveCompositeSettings({ ...undo.composite })
  await writeSetting(UNDO_SETTING_KEY, null)
  logger.info('[source-advice] 已撤销上次固化', { 快照时间: undo.savedAt ?? '未知' })
  return { restored: true }
}
