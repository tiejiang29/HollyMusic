/**
 * 下载音质选择弹窗。
 *
 * 与播放音质偏好解耦：打开时默认预选「当前播放偏好就近解析」的档位，
 * 但用户在这里切换只影响本次下载，不会改动播放偏好。
 * 只展示歌曲 types 里实际存在的档位；types 缺失时回退四档让用户尝试下载。
 */

import { useEffect, useId, useState } from 'react'
import { Download } from 'lucide-react'
import { getAvailableQualities, getSizeOf, QUALITY_ORDER, QUALITY_TITLE, resolveQuality } from '@/lib/quality-options'
import { usePlayerStore } from '@/lib/store/player-store'
import type { QualityType } from '@/lib/types/music'
import type { Track } from '@/lib/types/player'

interface DownloadDialogProps {
  track: Track
  onClose: () => void
  onDownload: (quality: QualityType) => void
}

export function DownloadDialog({ track, onClose, onDownload }: DownloadDialogProps) {
  const groupName = useId()
  const titleId = useId()
  const types = track.musicInfo.types
  const available = getAvailableQualities(types)
  const items = available.length > 0 ? available : QUALITY_ORDER
  const [quality, setQuality] = useState(() => resolveQuality(usePlayerStore.getState().quality, types))

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        onClose()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="w-full max-w-sm rounded-2xl border border-border bg-card p-5 shadow-2xl"
        onClick={e => e.stopPropagation()}
      >
        <div className="mb-4">
          <h2 id={titleId} className="text-lg font-semibold">选择下载音质</h2>
          <p className="mt-1 truncate text-sm text-muted-foreground">{track.name} · {track.artist}</p>
        </div>

        <fieldset className="flex flex-col gap-2">
          <legend className="sr-only">下载音质</legend>
          {items.map(item => {
            const size = getSizeOf(types, item)
            return (
              <label
                key={item}
                className={`flex min-h-12 cursor-pointer items-center gap-3 rounded-xl border px-3 py-2.5 text-sm transition-colors hover:bg-accent ${
                  quality === item ? 'border-primary bg-primary/5' : 'border-border'
                }`}
              >
                <input
                  type="radio"
                  name={groupName}
                  value={item}
                  checked={quality === item}
                  onChange={() => setQuality(item)}
                  className="h-4 w-4 shrink-0 accent-primary"
                />
                <span className="flex-1 font-medium">{QUALITY_TITLE[item]}</span>
                {size && <span className="shrink-0 text-xs tabular-nums text-muted-foreground">{size}</span>}
              </label>
            )
          })}
        </fieldset>

        <p className="mt-4 text-xs leading-relaxed text-muted-foreground">
          {available.length === 0 && '暂无音质信息，可选择音质尝试下载。'}
          优先下载所选音质，音源不可用时会尝试较低音质。文件大小以实际下载为准。
        </p>

        <div className="mt-5 flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            className="rounded-full px-4 py-2 text-sm text-muted-foreground hover:text-foreground"
          >
            取消
          </button>
          <button
            type="button"
            onClick={() => { onDownload(quality); onClose() }}
            className="flex min-h-11 items-center gap-2 rounded-full bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90"
          >
            <Download className="h-4 w-4" />
            开始下载
          </button>
        </div>
      </div>
    </div>
  )
}
