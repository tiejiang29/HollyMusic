/**
 * 收藏页搜索测试
 *
 * 钉四件事：
 * 1. 输入停顿 250ms 后才搜索，请求带 q 参数，清空后恢复普通列表并聚焦输入框；
 * 2. 中文输入法选词期间不请求，compositionend 后才搜；
 * 3. 无结果与"还没有收藏"区分展示，取消收藏刷新后保持当前搜索词；
 * 4. 搜索结果翻页时继续携带关键词。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'

// 根目录 zustand 会解析到另一份 React 实例，测试里换成使用同一份 React 的极简 store
vi.mock('@/lib/store/favorites-store', async () => (await import('../test-utils/test-stores')).favoritesStoreMock())

const api = vi.hoisted(() => ({
  listFavorites: vi.fn(),
  unstarAlbum: vi.fn(async () => ({ starred: false })),
  listFavoriteAlbums: vi.fn(async () => ({ list: [], total: 0 })),
}))
vi.mock('@/lib/api/favorites', () => api)
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn(), success: vi.fn(), info: vi.fn() } }))
vi.mock('react-router-dom', () => ({
  Link: ({ children, ...props }: { children?: unknown; [key: string]: unknown }) => createElement('a', props, children as never),
}))
vi.mock('@/components/shared/SongList', () => ({
  SongList: ({ tracks }: { tracks: { uid: string }[] }) => createElement('div', null, tracks.map(t => t.uid).join(',')),
}))
vi.mock('@/components/shared/LoadingSkeleton', () => ({ LoadingSkeleton: () => createElement('div', null, 'loading') }))
vi.mock('@/components/shared/EmptyState', () => ({
  EmptyState: ({ title }: { title: string }) => createElement('div', null, title),
}))
vi.mock('@@/components/shared/ChainAlbumCover', () => ({ ChainAlbumCover: () => null }))

const { FavoritesPage } = await import('@@/routes/FavoritesPage')
const { useFavoritesStore } = await import('@/lib/store/favorites-store')

import type { FavoriteSong } from '@/lib/api/favorites'

function favorites(start: number, count: number): FavoriteSong[] {
  return Array.from({ length: count }, (_, i) => {
    const n = start + i
    return {
      songId: `kw-song${n}`,
      source: 'kw',
      starredAt: '2026-10-01T00:00:00.000Z',
      musicInfo: {
        name: `歌曲 ${n}`, singer: '歌手', source: 'kw', songmid: `song${n}`,
        interval: '03:00', types: [], _types: {} as never, typeUrl: {},
      },
    }
  })
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

let root: Root
let container: HTMLDivElement

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  api.listFavorites.mockReset()
  api.listFavoriteAlbums.mockReset().mockResolvedValue({ list: [], total: 0 })
  api.listFavorites.mockResolvedValue({ list: [], total: 0 })
  useFavoritesStore.setState({ ids: new Set<string>(), loaded: false, version: 0 })
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => { root.unmount() })
  container.remove()
  useFavoritesStore.setState({ ids: new Set<string>(), loaded: false, version: 0 })
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

async function mount() {
  await act(async () => { root.render(createElement(FavoritesPage)) })
  await act(async () => { await vi.advanceTimersByTimeAsync(0) })
}

async function typeSearch(value: string) {
  const input = container.querySelector('input')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

async function finishTyping() {
  await act(async () => { await vi.advanceTimersByTimeAsync(250) })
  await act(async () => { await vi.advanceTimersByTimeAsync(0) })
}

it('输入停顿后带关键词搜索，清空恢复列表并聚焦输入框', async () => {
  api.listFavorites.mockResolvedValueOnce({ list: favorites(0, 100), total: 200 })
  await mount()
  expect(container.textContent).toContain('已收藏 200 首音乐')
  api.listFavorites.mockClear()

  api.listFavorites.mockResolvedValueOnce({ list: favorites(150, 2), total: 2 })
  await typeSearch('  SOng150  ')
  expect(api.listFavorites).not.toHaveBeenCalled()
  await finishTyping()
  expect(api.listFavorites).toHaveBeenLastCalledWith(100, 0, 'song150')
  expect(container.textContent).toContain('找到 2 首音乐')
  expect(container.textContent).toContain('kw-song150')

  api.listFavorites.mockResolvedValueOnce({ list: favorites(0, 100), total: 200 })
  await act(async () => {
    container.querySelector('[aria-label="清空搜索词"]')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  })
  await act(async () => { await vi.advanceTimersByTimeAsync(0) })
  expect(api.listFavorites).toHaveBeenLastCalledWith(100, 0)
  expect(container.textContent).toContain('已收藏 200 首音乐')
  expect(container.querySelector('input')?.value).toBe('')
  expect(document.activeElement).toBe(container.querySelector('input'))
})

it('中文输入法选词期间不搜索，确认后搜索并区分无结果与未收藏', async () => {
  api.listFavorites.mockResolvedValueOnce({ list: [], total: 0 })
  await mount()
  expect(container.textContent).toContain('还没有收藏的歌曲')
  api.listFavorites.mockClear()

  const input = container.querySelector('input')!
  await act(async () => { input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true })) })
  await typeSearch('zhou')
  await finishTyping()
  expect(api.listFavorites).not.toHaveBeenCalled()

  api.listFavorites.mockResolvedValueOnce({ list: [], total: 0 })
  await typeSearch('周杰伦')
  await act(async () => { input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true })) })
  await finishTyping()
  expect(api.listFavorites).toHaveBeenLastCalledWith(100, 0, '周杰伦')
  expect(container.textContent).toContain('未找到匹配的收藏')
  expect(container.textContent).toContain('找到 0 首音乐')
  expect(container.textContent).not.toContain('还没有收藏的歌曲')
})

it('旧搜索请求晚到不会覆盖新搜索，搜索失败可重试', async () => {
  api.listFavorites.mockResolvedValueOnce({ list: [], total: 0 })
  await mount()
  api.listFavorites.mockClear()

  const pending = deferred<{ list: FavoriteSong[]; total: number }>()
  api.listFavorites.mockReturnValueOnce(pending.promise)
  await typeSearch('旧搜索')
  await finishTyping()
  await typeSearch('新搜索')
  await act(async () => { pending.resolve({ list: favorites(800, 1), total: 1 }) })
  expect(container.textContent).not.toContain('kw-song800')

  api.listFavorites.mockRejectedValueOnce(new Error('offline'))
  await finishTyping()
  expect(container.textContent).toContain('搜索收藏失败')

  api.listFavorites.mockResolvedValueOnce({ list: favorites(900, 1), total: 1 })
  await act(async () => {
    const retry = [...container.querySelectorAll('button')].find(button => button.textContent === '重试')!
    retry.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  })
  await act(async () => { await vi.advanceTimersByTimeAsync(250) })
  await act(async () => { await vi.advanceTimersByTimeAsync(0) })
  expect(api.listFavorites).toHaveBeenLastCalledWith(100, 0, '新搜索')
  expect(container.textContent).toContain('kw-song900')
})

it('搜索结果翻页保留关键词，取消收藏刷新后仍保持搜索词', async () => {
  api.listFavorites.mockResolvedValueOnce({ list: [], total: 0 })
  await mount()
  api.listFavorites.mockClear()

  api.listFavorites.mockResolvedValueOnce({ list: favorites(0, 100), total: 120 })
  await typeSearch('song')
  await finishTyping()
  expect(container.textContent).toContain('找到 120 首音乐')

  api.listFavorites.mockResolvedValueOnce({ list: favorites(100, 20), total: 120 })
  const more = [...container.querySelectorAll('button')].find(button => button.textContent?.includes('加载更多'))!
  await act(async () => { more.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
  await act(async () => { await vi.advanceTimersByTimeAsync(0) })
  expect(api.listFavorites).toHaveBeenLastCalledWith(100, 100, 'song')
  expect(container.textContent).toContain('kw-song119')

  api.listFavorites.mockResolvedValueOnce({ list: favorites(0, 1), total: 1 })
  await act(async () => { useFavoritesStore.setState({ version: 1 }) })
  await act(async () => { await vi.advanceTimersByTimeAsync(250) })
  await act(async () => { await vi.advanceTimersByTimeAsync(0) })
  expect(api.listFavorites).toHaveBeenLastCalledWith(120, 0, 'song')
  expect(container.querySelector('input')?.value).toBe('song')
})
