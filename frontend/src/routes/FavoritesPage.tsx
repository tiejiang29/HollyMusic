import { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import {
  listFavorites,
  unstarAlbum,
  listFavoriteAlbums,
  type FavoriteAlbum,
  type FavoriteSong,
} from '@/lib/api/favorites'
import { useFavoritesStore } from '@/lib/store/favorites-store'
import { SongList } from '@/components/shared/SongList'
import { LoadingSkeleton } from '@/components/shared/LoadingSkeleton'
import { EmptyState } from '@/components/shared/EmptyState'
import { ChainAlbumCover } from '@@/components/shared/ChainAlbumCover'
import { AlertCircle, Disc3, Heart, Search, X } from 'lucide-react'
import { toast } from '@/lib/toast'
import { toTrack, type Track } from '@/lib/types/player'

/** 歌曲收藏每页条数；服务端单页上限 1000，留足余量 */
const PAGE_SIZE = 100

/** 专辑收藏卡：封面两级降级（快照直链 → 服务端解析），点卡进专辑详情，右上角取消收藏 */
function AlbumFavoriteCard({ album, onRemove }: { album: FavoriteAlbum; onRemove: (a: FavoriteAlbum) => void }) {
  const source = album.source || ''
  const proxySrc = source === 'apple'
    ? `/api/album/apple/cover?collectionId=${encodeURIComponent(album.albumId)}`
    : `/api/album/cover?source=${encodeURIComponent(source)}&albumid=${encodeURIComponent(album.albumId)}&name=${encodeURIComponent(album.name)}&singer=${encodeURIComponent(album.singer || '')}`
  const to = `/album/${source}/${encodeURIComponent(album.albumId)}?name=${encodeURIComponent(album.name)}&singer=${encodeURIComponent(album.singer || '')}`

  // 取消按钮放在 Link 外面：<a> 里嵌 <button> 是非法结构，点击语义也会互相打架
  return (
    <div className="group relative flex flex-col gap-1.5">
      <Link
        to={to}
        className="relative flex aspect-square items-center justify-center overflow-hidden rounded-lg bg-gradient-to-br from-primary/30 to-primary/10 ring-1 ring-border/50"
      >
        <Disc3 className="absolute h-8 w-8 text-primary/50" />
        <ChainAlbumCover
          img={album.img}
          proxySrc={proxySrc}
          alt={album.name}
          className="relative h-full w-full object-cover transition group-hover:scale-105"
        />
      </Link>
      <button
        onClick={() => onRemove(album)}
        aria-label={`取消收藏 ${album.name}`}
        className="absolute right-1.5 top-1.5 rounded-full bg-black/50 p-1.5 text-white opacity-0 transition hover:bg-black/70 group-hover:opacity-100 focus:opacity-100"
      >
        <X className="h-3.5 w-3.5" />
      </button>
      <div className="truncate text-xs font-medium">{album.name}</div>
      {album.singer && <div className="truncate text-[10px] text-muted-foreground">{album.singer}</div>}
    </div>
  )
}

export function FavoritesPage() {
  const [tab, setTab] = useState<'song' | 'album'>('song')
  const [keyword, setKeyword] = useState('')
  const [isComposing, setIsComposing] = useState(false)
  const query = keyword.trim().toLowerCase()
  const inputRef = useRef<HTMLInputElement>(null)
  const loadedQueryRef = useRef(query)
  const requestGenerationRef = useRef(0)
  const loadedCountRef = useRef(0)
  const loadingMoreRef = useRef(false)

  const [favorites, setFavorites] = useState<FavoriteSong[]>([])
  const [total, setTotal] = useState(0)
  const [hasMore, setHasMore] = useState(false)
  const [albums, setAlbums] = useState<FavoriteAlbum[]>([])
  const [loading, setLoading] = useState(true)
  const [loadingMore, setLoadingMore] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [retryTick, setRetryTick] = useState(0)

  // 订阅 favorites version：PlayerBar / SongRow 收藏/取消成功（DB 已提交）后自增，
  // 触发本页重新拉取完整列表，使收藏列表实时变更。
  const favVersion = useFavoritesStore(s => s.version)

  // 专辑列表与歌曲列表分开拉取：切 tab 时无需再等一次请求，搜索也不影响专辑
  useEffect(() => {
    let cancelled = false
    listFavoriteAlbums()
      .catch(() => ({ list: [], total: 0 }))
      .then(albumList => {
        if (!cancelled) setAlbums(albumList.list)
      })
    return () => {
      cancelled = true
    }
  }, [favVersion])

  useEffect(() => {
    const generation = ++requestGenerationRef.current
    // 中文输入法选词期间不发请求、也不切加载态：保留当前列表，等 compositionend 后再搜
    if (isComposing) return () => { requestGenerationRef.current++ }
    const favVersionAtStart = favVersion
    const isCurrent = () => requestGenerationRef.current === generation && useFavoritesStore.getState().version === favVersionAtStart
    loadingMoreRef.current = false
    setLoadingMore(false)
    setLoading(true)
    setError(null)
    if (loadedQueryRef.current !== query) {
      loadedCountRef.current = 0
      loadedQueryRef.current = query
    }
    const targetCount = Math.max(PAGE_SIZE, loadedCountRef.current)
    const refresh = async () => {
      const list: FavoriteSong[] = []
      let total = 0
      do {
        const limit = Math.min(targetCount - list.length, 500)
        const page = await (query ? listFavorites(limit, list.length, query) : listFavorites(limit, list.length))
        if (!isCurrent()) return
        list.push(...page.list)
        total = page.total
      } while (list.length < targetCount && list.length < total)
      return { list, total }
    }
    const run = () => void refresh()
      .then(result => {
        if (!result || !isCurrent()) return
        const { list, total } = result
        // 按 songId 去重：分页边界上的条目变动可能带来重复
        const seen = new Set<string>()
        const deduped = list.filter(item => (seen.has(item.songId) ? false : (seen.add(item.songId), true)))
        loadedCountRef.current = list.length
        setFavorites(deduped)
        setTotal(total)
        setHasMore(list.length < total)
      })
      .catch(() => {
        // 失败时明确展示错误态，而不是把故障伪装成"还没有收藏"
        if (isCurrent()) setError(query ? '搜索收藏失败，请检查网络后重试' : '收藏列表加载失败，请检查网络后重试')
      })
      .finally(() => {
        if (isCurrent()) setLoading(false)
      })
    // 输入停顿后搜索，中文输入法选词期间不请求。
    const timer = query && !isComposing ? setTimeout(run, 250) : undefined
    if (!query && !isComposing) run()
    return () => {
      clearTimeout(timer)
      requestGenerationRef.current++
    }
  }, [favVersion, retryTick, query, isComposing])

  const loadMore = () => {
    if (loading || loadingMoreRef.current || !hasMore) return
    const generation = requestGenerationRef.current
    const favVersionAtStart = favVersion
    const isCurrent = () => requestGenerationRef.current === generation && useFavoritesStore.getState().version === favVersionAtStart
    loadingMoreRef.current = true
    setLoadingMore(true)
    const request = query ? listFavorites(PAGE_SIZE, loadedCountRef.current, query) : listFavorites(PAGE_SIZE, loadedCountRef.current)
    request
      .then(({ list, total }) => {
        if (!isCurrent()) return
        loadedCountRef.current += list.length
        setFavorites(prev => {
          const seen = new Set(prev.map(item => item.songId))
          return [...prev, ...list.filter(item => (seen.has(item.songId) ? false : (seen.add(item.songId), true)))]
        })
        setTotal(total)
        setHasMore(loadedCountRef.current < total)
      })
      .catch(() => {
        if (isCurrent()) toast.error('加载更多失败，请重试')
      })
      .finally(() => {
        loadingMoreRef.current = false
        if (isCurrent()) setLoadingMore(false)
      })
  }

  const clearSearch = () => {
    setKeyword('')
    inputRef.current?.focus()
  }

  const tracks: Track[] = favorites
    .filter(f => f.musicInfo)
    .map(f => toTrack({ uid: f.songId, musicInfo: f.musicInfo! }))

  const removeAlbum = async (album: FavoriteAlbum) => {
    try {
      await unstarAlbum(album.albumId, album.source)
      setAlbums(prev => prev.filter(a => a !== album))
      toast.success(`已取消收藏「${album.name}」`)
    } catch (err) {
      toast.error(`取消收藏失败：${err instanceof Error ? err.message : String(err)}`)
    }
  }

  const tabButton = (value: 'song' | 'album', label: string, count: number) => (
    <button
      onClick={() => setTab(value)}
      className={`rounded-full px-3 py-1 text-xs transition ${
        tab === value ? 'bg-primary text-primary-foreground' : 'border border-border text-muted-foreground hover:bg-accent'
      }`}
    >
      {label}{count > 0 && ` (${count})`}
    </button>
  )

  return (
    <div className="p-6">
      <div className="mb-4 flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
        <div className="flex items-center gap-3">
          <h1 className="hidden text-2xl font-bold md:block">我的收藏</h1>
          <div className="flex gap-1">
            {tabButton('song', '歌曲', total)}
            {tabButton('album', '专辑', albums.length)}
          </div>
        </div>
        {tab === 'song' && (
          <div role="search" aria-label="搜索收藏" className="relative w-full md:w-80">
            <Search aria-hidden="true" className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            <input
              ref={inputRef}
              role="searchbox"
              aria-label="搜索收藏的歌曲、歌手或专辑"
              aria-controls="favorite-results"
              value={keyword}
              onChange={event => setKeyword(event.target.value)}
              onCompositionStart={() => setIsComposing(true)}
              onCompositionEnd={() => setIsComposing(false)}
              onKeyDown={event => {
                if (event.key === 'Escape' && !event.nativeEvent.isComposing) clearSearch()
              }}
              placeholder="搜索歌曲、歌手或专辑"
              enterKeyHint="search"
              autoComplete="off"
              className="h-11 w-full rounded-full bg-card pl-10 pr-11 text-sm outline-none ring-1 ring-border transition-shadow focus:ring-primary"
            />
            {keyword && (
              <button
                type="button"
                aria-label="清空搜索词"
                onClick={clearSearch}
                className="absolute right-0 top-0 flex h-11 w-11 items-center justify-center rounded-full text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
              >
                <X className="h-4 w-4" />
              </button>
            )}
          </div>
        )}
      </div>

      {tab === 'album' ? (
        albums.length > 0 ? (
          <div className="grid grid-cols-3 gap-3 sm:grid-cols-4 md:grid-cols-6 lg:grid-cols-8">
            {albums.map(album => (
              <AlbumFavoriteCard key={`${album.source || ''}-${album.albumId}`} album={album} onRemove={removeAlbum} />
            ))}
          </div>
        ) : (
          <EmptyState icon={Heart} title="还没有收藏的专辑" description="在专辑详情页点击「收藏」" />
        )
      ) : loading ? (
        <LoadingSkeleton />
      ) : error ? (
        <div className="flex flex-col items-center justify-center gap-3 py-16 text-center">
          <AlertCircle className="h-12 w-12 text-destructive/60" />
          <div className="text-base font-medium text-muted-foreground">{error}</div>
          <button
            onClick={() => setRetryTick(t => t + 1)}
            className="rounded-md border border-border bg-card px-4 py-2 text-sm transition-colors hover:bg-accent"
          >
            重试
          </button>
        </div>
      ) : (
        <div id="favorite-results">
          {!error && (tracks.length > 0 || query) && (
            <p className="mb-4 text-xs text-muted-foreground">
              {query ? `找到 ${total} 首音乐` : `已收藏 ${total} 首音乐`}
            </p>
          )}
          {tracks.length > 0 ? (
            <>
              <SongList tracks={tracks} />
              {hasMore && (
                <div className="mt-4 flex justify-center">
                  <button
                    onClick={loadMore}
                    disabled={loadingMore}
                    className="rounded-md border border-border bg-card px-6 py-2 text-sm text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:cursor-not-allowed disabled:opacity-60"
                  >
                    {loadingMore ? '加载中…' : `加载更多（${favorites.length}/${total}）`}
                  </button>
                </div>
              )}
            </>
          ) : (
            <EmptyState
              icon={Heart}
              title={query ? '未找到匹配的收藏' : '还没有收藏的歌曲'}
              description={query ? '换个关键词试试' : '点击歌曲旁的心形图标收藏'}
            />
          )}
        </div>
      )}
    </div>
  )
}
