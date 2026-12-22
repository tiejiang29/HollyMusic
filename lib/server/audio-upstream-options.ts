/**
 * /api/audio 与 /api/audio/feedback 共用的上游解析选项构造。
 *
 * 两处必须用同一套口径（音源解析、候选流、音质回退、试听/占位校验基准），
 * 否则「播放时透传」和「达标后后台落盘」拿到的上游/校验参数会不一致。
 */
import { musicSourceManager } from '@/lib/music-source-manager'
import { getCompositeSettings } from '@/lib/services/composite-source'
import { parseIntervalToSeconds } from '@/lib/types/player'
import { minDeclaredBytes as computeMinDeclaredBytes } from '@/lib/server/audio-integrity'
import type {
  BadLaneReporter,
  UpstreamCandidateResolver,
  UpstreamUrlResolver,
} from '@/lib/audio-serve'
import type { MusicInfo, QualityType } from '@/lib/types/music'

export interface AudioUpstreamOptions {
  upstreamUrlResolver: UpstreamUrlResolver
  candidateResolver?: UpstreamCandidateResolver
  qualityLadder?: QualityType[]
  candidateWidth?: number
  candidateHoldMs?: number
  firstByteTimeoutMs?: number
  swapChainTimeoutMs?: number
  intervalSec: number
  minDeclaredBytes: number | null
  onBadLanes: BadLaneReporter
}

export async function buildAudioUpstreamOptions(
  musicInfo: MusicInfo,
  quality: QualityType
): Promise<AudioUpstreamOptions> {
  // URL resolver 下沉到 audioServe 内部：只在真正 miss 时调用一次。
  // 回传 provider：audioServe 发现假地址时可排除该音源重新解析。
  const upstreamUrlResolver: UpstreamUrlResolver = async (excludeProviders) => {
    if (!musicSourceManager.isInitialized()) {
      await musicSourceManager.initialize()
    }
    return musicSourceManager.getMusicUrlWithProvider(musicInfo, quality, { excludeProviders })
  }

  const qualityFallback: QualityType[] = ['flac24bit', 'flac', '320k', '128k']
  const qualityStart = qualityFallback.indexOf(quality)
  const qualityLadder = (qualityStart >= 0 ? qualityFallback.slice(qualityStart) : [quality, ...qualityFallback])
    .filter(item => musicInfo._types[item])
  const composite = await getCompositeSettings()
  const compositeEnabled = composite.enabled && composite.members.length > 0
  const candidateResolver: UpstreamCandidateResolver | undefined = compositeEnabled
    ? async function* (candidateQuality, excludeProviders, excludeLanes, deadline) {
        if (!musicSourceManager.isInitialized()) {
          await musicSourceManager.initialize()
        }
        yield* musicSourceManager.getMusicUrlCandidates(musicInfo, candidateQuality, {
          excludeProviders,
          excludeLanes,
          width: composite.width,
          deadline,
          members: composite.members,
          crossPlatformMode: composite.crossPlatformMode,
          budgets: {
            urlMs: composite.resolveMs,
            perSourceMs: composite.resolveMs,
            totalMs: composite.chainMs,
          },
        })
      }
    : undefined

  return {
    upstreamUrlResolver,
    candidateResolver,
    qualityLadder: compositeEnabled ? qualityLadder : undefined,
    candidateWidth: compositeEnabled ? composite.width : undefined,
    candidateHoldMs: compositeEnabled ? composite.holdMs : undefined,
    firstByteTimeoutMs: compositeEnabled ? composite.headerMs : undefined,
    swapChainTimeoutMs: compositeEnabled ? composite.chainMs : undefined,
    intervalSec: parseIntervalToSeconds(musicInfo.interval),
    // 试听片段早判的对照基准：这首歌各档位声明的最小字节数（认不出就不校验）
    minDeclaredBytes: computeMinDeclaredBytes(musicInfo.types?.map(t => t.size)),
    onBadLanes: (lanes, context) => {
      if (!context.provider) return
      return musicSourceManager.markBackendLanesBad(context.provider, lanes, context.reason)
    },
  }
}
