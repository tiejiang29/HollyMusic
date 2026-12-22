/**
 * 播放达标 / 跳过反馈 API（延迟落盘，配合 /api/audio?defer=1）
 *
 * POST /api/audio/feedback  body { uid, quality?, event: 'qualified' | 'skipped', playedMs? }
 *
 * 背景：新客户端播放/预取走 defer=1，缓存 miss 时服务端只透传不落盘；
 * 只有客户端累计有效播放达到总时长 1/3（或自然播完）上报 qualified 后，
 * 服务端才后台下载整首进缓存并触发入库（歌词 + 音乐库）。
 * skipped 目前无服务端落盘状态需要清理（只记日志，供后续推荐负反馈使用）。
 *
 * 防滥用：qualified 要求该用户最近 30 分钟内有该曲的播放历史（POST /api/history
 * 在起播时已上报），避免直接刷接口把任意歌曲灌进音乐库。
 */

import { NextRequest } from 'next/server'
import { createSuccessResponse, createErrorResponse, ErrorCodes } from '@/lib/api-response'
import { requireUser, AuthError } from '@/lib/services/user-context'
import { prisma, resolveMusicInfoById, getStorageSongmidForMusicInfo } from '@/lib/db'
import { audioServe } from '@/lib/audio-serve'
import { cacheNativeLyricForMusic } from '@/lib/services/lyrics'
import { findLibrarySong, ingestFromCache, shouldServeLibraryFile } from '@/lib/services/music-library'
import { buildAudioUpstreamOptions } from '@/lib/server/audio-upstream-options'
import { logger } from '@/lib/logger'
import type { QualityType } from '@/lib/types/music'

const VALID_QUALITIES: QualityType[] = ['128k', '320k', 'flac', 'flac24bit']
/** qualified 必须匹配到最近一次播放历史（分钟） */
const RECENT_PLAY_WINDOW_MS = 30 * 60_000

export async function POST(request: NextRequest) {
  try {
    const user = await requireUser(request)
    const body = await request.json().catch(() => ({}))
    const uid = typeof body?.uid === 'string' ? body.uid.trim() : ''
    const quality = (typeof body?.quality === 'string' && body.quality ? body.quality : '320k') as QualityType
    const event = body?.event

    if (!uid) {
      return createErrorResponse(ErrorCodes.INVALID_PARAMS, '缺少 uid', 400)
    }
    if (!VALID_QUALITIES.includes(quality)) {
      return createErrorResponse(ErrorCodes.INVALID_PARAMS, `不支持的音质: ${quality}`, 400)
    }
    if (event !== 'qualified' && event !== 'skipped') {
      return createErrorResponse(ErrorCodes.INVALID_PARAMS, 'event 只能是 qualified 或 skipped', 400)
    }

    const musicInfo = await resolveMusicInfoById(uid)
    if (!musicInfo) {
      return createErrorResponse('NOT_FOUND', `找不到歌曲信息: ${uid}`, 404)
    }

    if (event === 'skipped') {
      // defer 透传本就没落盘，跳过无需清理；先记日志，后续可作为推荐负反馈信号
      const playedMs = Number(body?.playedMs)
      logger.debug(
        `[api/audio/feedback] ${user.username} skipped ${uid} ${quality} playedMs=${Number.isFinite(playedMs) ? Math.round(playedMs) : '-'}`
      )
      return createSuccessResponse({ ok: true, action: 'ignored' })
    }

    // qualified：防滥用——必须最近播放过这首歌
    const songId = `${musicInfo.source}-${getStorageSongmidForMusicInfo(musicInfo)}`
    const history = await prisma.playHistory.findUnique({
      where: { username_songmid: { username: user.username, songmid: songId } },
      select: { playedAt: true },
    })
    if (!history || Date.now() - history.playedAt.getTime() > RECENT_PLAY_WINDOW_MS) {
      return createErrorResponse('FORBIDDEN', '未检测到该歌曲的最近播放记录', 403)
    }

    // 音乐库已有满足请求档的正本 → 无需再下载
    const lib = await findLibrarySong(musicInfo)
    if (lib && shouldServeLibraryFile(lib, quality, musicInfo.types)) {
      return createSuccessResponse({ ok: true, action: 'cached' })
    }

    const cacheKey = `${musicInfo.source}:${musicInfo.songmid}:${quality}`
    const upstreamOpts = await buildAudioUpstreamOptions(musicInfo, quality)
    const action = await audioServe.cacheInBackground({
      cacheKey,
      ...upstreamOpts,
      onCached: () => Promise.all([
        cacheNativeLyricForMusic(musicInfo),
        ingestFromCache(cacheKey, musicInfo, quality),
      ]).then(() => {}),
    })
    logger.info(`[api/audio/feedback] ${user.username} qualified ${cacheKey} → ${action}`)
    return createSuccessResponse({ ok: true, action })
  } catch (err) {
    if (err instanceof AuthError) {
      return createErrorResponse('UNAUTHORIZED', err.message, 401)
    }
    logger.error('[api/audio/feedback POST] error:', err)
    return createErrorResponse(ErrorCodes.INTERNAL_ERROR, '处理播放反馈失败', 500)
  }
}
