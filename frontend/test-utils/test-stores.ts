/**
 * 前端测试用的极简 store 工厂与各业务 store 的 mock 模块。
 *
 * 背景：@/lib/store/* 位于仓库根目录，其 zustand 由根 node_modules 解析，
 * 内部 require 到根目录那份 React，与 frontend 测试用的 React 不是同一个实例，
 * 导致 useSyncExternalStore 拿到空 dispatcher（Cannot read properties of null (reading 'useRef')）。
 * 测试里直接把用到的 store 模块换成这里基于同一份 React 的等价实现。
 */
import type { Track } from '@/lib/types/player'

type Listener = () => void
type SetState<T> = (partial: Partial<T> | ((state: T) => Partial<T>), replace?: boolean) => void

export async function createTestStore<T extends object>(initializer: (set: SetState<T>, get: () => T) => T) {
  const React = await import('react')
  let state: T
  let initialState: T
  const listeners = new Set<Listener>()
  const getState = () => state
  const setState: SetState<T> = (partial, replace) => {
    const next = typeof partial === 'function' ? (partial as (s: T) => Partial<T>)(state) : partial
    if (next === state) return
    state = replace ? (next as T) : { ...state, ...next }
    listeners.forEach(listener => listener())
  }
  state = initializer(setState as never, getState)
  initialState = state
  const useStore = <S,>(selector?: (s: T) => S) => React.useSyncExternalStore(
    listener => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    () => (selector ? selector(state) : (state as unknown as S)),
  )
  return Object.assign(useStore, {
    getState,
    setState,
    getInitialState: () => initialState,
    subscribe: (listener: Listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  })
}

export async function playerStoreMock() {
  const usePlayerStore = await createTestStore<{
    currentTrack: Track | null
    isPlaying: boolean
    quality: string
    playTrack: (track: Track, queue?: Track[]) => Promise<void>
    togglePlay: () => void
  }>(() => ({
    currentTrack: null,
    isPlaying: false,
    quality: '320k',
    playTrack: async () => {},
    togglePlay: () => {},
  }))
  return { usePlayerStore }
}

export async function favoritesStoreMock() {
  const useFavoritesStore = await createTestStore<{
    ids: Set<string>
    loaded: boolean
    version: number
    toggle: (uid: string) => Promise<void>
    load: () => Promise<void>
    isFavorite: (uid: string) => boolean
    reset: () => void
  }>(() => ({
    ids: new Set<string>(),
    loaded: false,
    version: 0,
    toggle: async () => {},
    load: async () => {},
    isFavorite: () => false,
    reset: () => {},
  }))
  return { useFavoritesStore }
}

export async function contextMenuStoreMock() {
  const useMenuStore = await createTestStore<{
    menu: { track: Track; x: number; y: number; openedAt: number } | null
    openMenu: (track: Track, x: number, y: number) => void
    close: () => void
  }>((set, get) => ({
    menu: null,
    openMenu: (track, x, y) => set({ menu: { track, x, y, openedAt: Date.now() } }),
    close: () => {
      const menu = get().menu
      // 与真实 store 一致：刚打开的菜单在保护期内忽略 close
      if (menu && Date.now() - menu.openedAt < 350) return
      set({ menu: null })
    },
  }))
  return { useContextMenuStore: useMenuStore }
}

export async function authStoreMock() {
  const useAuthStore = await createTestStore<{
    authenticated: boolean | null
    username: string | null
    mustChangePassword: boolean
    loading: boolean
  }>(() => ({
    authenticated: null,
    username: null,
    mustChangePassword: false,
    loading: false,
  }))
  return { useAuthStore }
}
