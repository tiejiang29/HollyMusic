
import { useState } from 'react'
import { usePlayerStore } from '@/lib/store/player-store'
import { useFavoritesStore } from '@/lib/store/favorites-store'
import { useContextMenuStore } from '@/lib/store/context-menu-store'
import { useAuthStore } from '@/hooks/useAuth'
import { useDownload } from '@/hooks/useDownload'
import { useLongPress } from '@/hooks/useLongPress'
import { CoverImage } from './CoverImage'
import { SourceBadge } from './SourceBadge'
import { QualityBadge } from './QualityBadge'
import { Play, Pause, Heart, MoreHorizontal, Download, Loader2, ArrowLeftRight, Check, ListPlus, Trash2 } from 'lucide-react'
import { formatTime } from '@/lib/utils/format'
import { toast } from '@/lib/toast'
import type { Track } from '@/lib/types/player'
import { DownloadDialog } from './DownloadDialog'
// ponytail: 与 SongContextMenu 同源引用 frontend 副本，保证 react-router context 一致
import { AddToPlaylistDialog } from '../../frontend/src/components/playlists/AddToPlaylistDialog'

interface SongRowProps {
  track: Track
  queue?: Track[]
  index?: number
  /** 榜单模式：序号 1-3 强调显示 */
  rankMode?: boolean
  /** 手动换源回调（传入时行内显示换源按钮，如歌单详情页） */
  onToggleSource?: (track: Track, index: number) => void
  /** 勾选模式（批量下载等）：行点击变为勾选/取消，序号位显示复选框 */
  selectionMode?: boolean
  selected?: boolean
  onToggleSelect?: (track: Track, index: number) => void
  /** 播放历史页：该行对应的历史记录 id 与删除回调（传入时行内显示删除按钮） */
  historyEntry?: { id: number; onRemove: (id: number) => Promise<void> }
}

export function SongRow({ track, queue, index, onToggleSource, rankMode, selectionMode, selected, onToggleSelect, historyEntry }: SongRowProps) {
  const currentTrack = usePlayerStore(s => s.currentTrack)
  const isPlaying = usePlayerStore(s => s.isPlaying)
  const playTrack = usePlayerStore(s => s.playTrack)
  const isFav = useFavoritesStore(s => s.ids.has(track.uid))
  const toggleFav = useFavoritesStore(s => s.toggle)
  const openMenu = useContextMenuStore(s => s.openMenu)
  const authenticated = useAuthStore(s => s.authenticated)
  const { download, downloading, error } = useDownload()
  const [addToPlOpen, setAddToPlOpen] = useState(false)
  const [downloadOpen, setDownloadOpen] = useState(false)
  const [removingHistory, setRemovingHistory] = useState(false)

  const handleRemoveHistory = async () => {
    if (!historyEntry || removingHistory) return
    setRemovingHistory(true)
    try {
      await historyEntry.onRemove(historyEntry.id)
      toast.success('已删除播放记录')
    } catch {
      toast.error('删除播放记录失败，请重试')
    } finally {
      setRemovingHistory(false)
    }
  }

  const isCurrent = currentTrack?.uid === track.uid
  const isCurrentPlaying = isCurrent && isPlaying

  // 触屏长按呼出操作菜单（Spotify/网易云同款），桌面走右键/hover"⋯"
  const longPress = useLongPress((x, y) => openMenu(track, x, y))

  const handlePlay = () => {
    if (selectionMode) {
      onToggleSelect?.(track, index ?? 0)
      return
    }
    if (isCurrent) {
      usePlayerStore.getState().togglePlay()
    } else {
      playTrack(track, queue)
    }
  }

  return (
    <div
      onContextMenu={e => {
        e.preventDefault()
        openMenu(track, e.clientX, e.clientY)
      }}
      {...longPress}
      // 触屏禁用长按文本选择/iOS 放大镜（桌面不受影响）
      className={`group flex items-center gap-3 rounded-md px-2 py-2 pointer-coarse:select-none pointer-coarse:[-webkit-touch-callout:none] ${
        isCurrent ? 'bg-accent/50' : 'hover:bg-accent/30'
      }`}
    >
      {/* 序号 / 播放按钮 / 勾选框 */}
      <div className="flex w-6 shrink-0 items-center justify-center text-sm text-muted-foreground">
        {selectionMode ? (
          <button
            type="button"
            role="checkbox"
            aria-checked={selected ?? false}
            aria-label={selected ? `取消选择 ${track.name}` : `选择 ${track.name}`}
            onClick={() => onToggleSelect?.(track, index ?? 0)}
            // 外层只负责命中区（负 margin 抵消布局膨胀），视觉方框在内层 span
            className="-m-2 rounded p-2 transition hover:bg-accent/50 pointer-coarse:-m-1 pointer-coarse:p-1.5"
          >
            <span
              className={`flex h-5 w-5 items-center justify-center rounded border transition ${
                selected ? 'border-primary bg-primary text-primary-foreground' : 'border-muted-foreground/50'
              }`}
            >
              {selected && <Check className="h-3.5 w-3.5" />}
            </span>
          </button>
        ) : isCurrentPlaying ? (
          <button onClick={handlePlay} aria-label="暂停">
            <Pause className="h-4 w-4 fill-current text-primary" />
          </button>
        ) : (
          <>
            <span
              className={`group-hover:hidden tabular-nums ${
                isCurrent ? 'text-primary' : ''
              } ${rankMode && index != null && index < 3 ? 'font-bold text-primary' : ''}`}
            >
              {index != null ? index + 1 : '♪'}
            </span>
            <button onClick={handlePlay} className="hidden group-hover:block" aria-label="播放">
              <Play className="h-4 w-4 fill-current" />
            </button>
          </>
        )}
      </div>

      <button onClick={handlePlay} className="shrink-0">
        <CoverImage uid={track.uid} cacheKey={track.musicInfo.img} className="h-10 w-10" />
      </button>

      <button onClick={handlePlay} className="min-w-0 flex-1 text-left">
        <div className={`flex items-center gap-2 ${isCurrent ? 'text-primary' : ''}`}>
          <span className="truncate text-sm font-medium">{track.name}</span>
          <QualityBadge musicInfo={track.musicInfo} />
        </div>
        <div className="mt-0.5 flex items-center gap-2">
          <span className="truncate text-xs text-muted-foreground">{track.artist}</span>
          {track.musicInfo.local === true && (
            <span className="shrink-0 rounded bg-emerald-500/20 px-1.5 py-0.5 text-[10px] font-medium text-emerald-400">
              本地
            </span>
          )}
          <SourceBadge source={track.source} />
        </div>
      </button>

      <span className="hidden w-32 shrink-0 truncate text-xs text-muted-foreground sm:block">
        {track.album}
      </span>

      {onToggleSource && index != null && (
        <button
          onClick={() => onToggleSource(track, index)}
          className={`hidden shrink-0 p-1 text-muted-foreground opacity-70 hover:text-foreground focus-visible:opacity-100 pointer-fine:opacity-0 pointer-fine:group-hover:opacity-100 md:block`}
          aria-label="换源"
          title="换源（在其他平台找这首歌）"
        >
          <ArrowLeftRight className="h-4 w-4" />
        </button>
      )}

      <button
        onClick={() => toggleFav(track.uid).catch(() => {})}
        // 触屏扩大命中区（视觉不变，24px→40px，负 margin 抵消布局膨胀；HIG 44pt 标准）
        className={`shrink-0 p-1 transition pointer-coarse:p-3 pointer-coarse:-m-1.5 ${
          isFav
            ? 'text-primary'
            : 'text-muted-foreground opacity-70 hover:text-foreground focus-visible:opacity-100 pointer-fine:opacity-0 pointer-fine:group-hover:opacity-100'
        }`}
        aria-label="收藏"
      >
        <Heart className={`h-4 w-4 ${isFav ? 'fill-current' : ''}`} />
      </button>

      {authenticated && (
        <button
          onClick={() => setAddToPlOpen(true)}
          // 与收藏/下载一致：移动端常显，桌面 hover 显现
          className="shrink-0 p-1 text-muted-foreground opacity-70 transition hover:text-foreground focus-visible:opacity-100 pointer-fine:opacity-0 pointer-fine:group-hover:opacity-100 pointer-coarse:p-3 pointer-coarse:-m-1.5"
          aria-label="加入歌单"
          title="加入歌单"
        >
          <ListPlus className="h-4 w-4" />
        </button>
      )}

      {authenticated && (
        <button
          onClick={() => setDownloadOpen(true)}
          disabled={downloading}
          // 与收藏按钮一致：移动端常显（触屏无 hover），桌面 hover 显现
          className={`shrink-0 p-1 transition pointer-coarse:p-3 pointer-coarse:-m-1.5 ${
            downloading
              ? 'text-primary opacity-100'
              : 'text-muted-foreground opacity-70 hover:text-foreground focus-visible:opacity-100 pointer-fine:opacity-0 pointer-fine:group-hover:opacity-100'
          } disabled:opacity-100`}
          aria-label="下载"
          aria-haspopup="dialog"
          title={downloading ? '下载中…' : (error ?? '下载')}
        >
          {downloading ? (
            <Loader2 className="h-4 w-4 animate-spin" />
          ) : (
            <Download className="h-4 w-4" />
          )}
        </button>
      )}

      {historyEntry && (
        <button
          onClick={() => { void handleRemoveHistory() }}
          disabled={removingHistory}
          className="shrink-0 p-1 text-muted-foreground transition-colors hover:text-destructive disabled:opacity-50 pointer-coarse:p-3 pointer-coarse:-m-1.5"
          aria-label={`删除 ${track.name} 的播放记录`}
          title="删除此条播放记录"
        >
          {removingHistory ? <Loader2 className="h-4 w-4 animate-spin" /> : <Trash2 className="h-4 w-4" />}
        </button>
      )}

      <button
        onClick={e => {
          const rect = (e.currentTarget as HTMLElement).getBoundingClientRect()
          openMenu(track, rect.right, rect.bottom)
        }}
        // 手机常显（触屏无 hover，pointer-fine 不匹配即回落 opacity-70），桌面 hover 显现；
        // 触屏扩大命中区（视觉不变，24px→40px），与收藏按钮命中区不重叠
        className="shrink-0 p-1 text-muted-foreground opacity-70 hover:text-foreground focus-visible:opacity-100 pointer-fine:opacity-0 pointer-fine:group-hover:opacity-100 pointer-coarse:p-3 pointer-coarse:-m-1.5"
        aria-label="更多操作"
        title="更多操作"
      >
        <MoreHorizontal className="h-4 w-4" />
      </button>

      <span className="w-12 shrink-0 text-right text-xs tabular-nums text-muted-foreground">
        {formatTime(track.duration)}
      </span>

      {addToPlOpen && <AddToPlaylistDialog uid={track.uid} onClose={() => setAddToPlOpen(false)} />}
      {downloadOpen && authenticated && (
        <DownloadDialog
          key={track.uid}
          track={track}
          onClose={() => setDownloadOpen(false)}
          onDownload={quality => download({ uid: track.uid, quality })}
        />
      )}
    </div>
  )
}
