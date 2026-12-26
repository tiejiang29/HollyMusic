/**
 * 音源管理面板里「周测建议」那两个纯函数。
 * 只钉两件事：标签表是一份（别在确认框与卡片里各写一套中文），
 * 以及一行文本的拼法 —— 固化摘要弹框靠它，写错了管理员看不清自己要改什么。
 */
import { describe, expect, it } from 'vitest'
import type { SourceAdvice } from '@/lib/api/admin-sources'

const {
  adviceKindLabel, adviceRowText, adviceSelectionAfterToggleAll,
  splitAdviceGroups, adviceSelectionAfterToggleGroup,
} = await import('@/components/admin/SourcesPanel')

describe('adviceKindLabel', () => {
  it('三种建议各有短标签，认不出的类型原样回（不崩）', () => {
    expect(adviceKindLabel('add-pt')).toBe('放回平台')
    expect(adviceKindLabel('drop-pt')).toBe('摘掉平台')
    expect(adviceKindLabel('priority')).toBe('调整顺位')
    expect(adviceKindLabel('unknown' as SourceAdvice['kind'])).toBe('unknown')
  })
})

describe('adviceRowText', () => {
  it('源名 · 动作｜依据 一行摆全', () => {
    expect(adviceRowText({ source: '甲', action: '把 酷狗 加回支持平台', evidence: '4/4 出货，中位 320ms' }))
      .toBe('甲 · 把 酷狗 加回支持平台｜4/4 出货，中位 320ms')
  })
})

describe('adviceSelectionAfterToggleAll', () => {
  const suggestions = [
    { id: 'a', path: 'a.js', source: '甲', platforms: ['kg'], action: '放回酷狗', evidence: '4/4', kind: 'add-pt' },
    { id: 'b', path: 'b.js', source: '乙', platforms: ['wy'], action: '摘掉网易', evidence: '0/4', kind: 'drop-pt' },
  ] as SourceAdvice[]

  it('没全选时一次选中全部', () => {
    expect(adviceSelectionAfterToggleAll(['a'], suggestions)).toEqual(['a', 'b'])
  })

  it('已经全选时再点一次清空勾选', () => {
    expect(adviceSelectionAfterToggleAll(['a', 'b'], suggestions)).toEqual([])
  })

  it('没有建议时保持空勾选', () => {
    expect(adviceSelectionAfterToggleAll([], [])).toEqual([])
  })
})

describe('splitAdviceGroups', () => {
  const suggestions = [
    { id: 'add-pt:a', path: 'a.js', source: '甲', platforms: ['kg'], action: '放回酷狗', evidence: '4/4', kind: 'add-pt' },
    { id: 'priority:a', path: 'a.js', source: '甲', platforms: [], action: '全局顺位 2 → 1', evidence: 'score 0.83', kind: 'priority' },
    { id: 'drop-member:b', path: 'b.js', source: '乙', platforms: ['wy'], action: '摘掉网易', evidence: '0/4', kind: 'drop-member' },
    { id: 'priority:b', path: 'b.js', source: '乙', platforms: [], action: '全局顺位 1 → 2', evidence: 'score 0.23', kind: 'priority' },
  ] as SourceAdvice[]

  it('平台/成员建议一组在前，顺位建议单独一组在后，各自保持原顺序', () => {
    const groups = splitAdviceGroups(suggestions)
    expect(groups.map(g => g.key)).toEqual(['other', 'priority'])
    expect(groups[0].items.map(i => i.id)).toEqual(['add-pt:a', 'drop-member:b'])
    expect(groups[1].items.map(i => i.id)).toEqual(['priority:a', 'priority:b'])
  })

  it('只有一类建议时只出那一组；没有建议时返回空数组', () => {
    expect(splitAdviceGroups(suggestions.filter(i => i.kind === 'priority')).map(g => g.key)).toEqual(['priority'])
    expect(splitAdviceGroups([])).toEqual([])
  })
})

describe('adviceSelectionAfterToggleGroup', () => {
  const groupA = [
    { id: 'add-pt:a', path: 'a.js', source: '甲', platforms: ['kg'], action: '放回酷狗', evidence: '4/4', kind: 'add-pt' },
    { id: 'drop-pt:b', path: 'b.js', source: '乙', platforms: ['wy'], action: '摘掉网易', evidence: '0/4', kind: 'drop-pt' },
  ] as SourceAdvice[]
  const groupB = [
    { id: 'priority:a', path: 'a.js', source: '甲', platforms: [], action: '全局顺位 2 → 1', evidence: 'score 0.83', kind: 'priority' },
  ] as SourceAdvice[]

  it('全选本组只补本组的 id，不动另一组已勾的', () => {
    expect(adviceSelectionAfterToggleGroup(['priority:a'], groupA)).toEqual(['priority:a', 'add-pt:a', 'drop-pt:b'])
  })

  it('本组已全选时再点只去掉本组，另一组勾选保留', () => {
    expect(adviceSelectionAfterToggleGroup(['priority:a', 'add-pt:a', 'drop-pt:b'], groupA)).toEqual(['priority:a'])
  })

  it('空组不改变勾选', () => {
    expect(adviceSelectionAfterToggleGroup(['priority:a'], [])).toEqual(['priority:a'])
  })
})
