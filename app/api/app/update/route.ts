/**
 * 安卓客户端检查更新（公开接口，不需要登录）。
 *
 * GET /api/app/update?package=com.tiejiang.hollymusic&versionCode=10602
 *
 * 客户端带上自己的 applicationId 与当前 versionCode；服务端按包名查该通道最新发布
 * （phone=com.tiejiang.hollymusic / car=com.luna.music 各一条线），versionCode 更大才提示更新。
 * 响应 data：{ packageName, currentVersionCode, upToDate, latest: { versionCode, versionName,
 *   fileSize, sha256, changelog, force, url, createdAt } | null }
 *
 * 防护：包名格式校验 + 按 IP 限速（60 次/分钟）+ latest 30 秒内存缓存 + HTTP 缓存头；
 * 下发的下载 url 带 24h 有效期 HMAC 签名（见 lib/server/app-release-guard.ts）。
 */
import { NextRequest } from 'next/server'
import { createSuccessResponse, createErrorResponse, ErrorCodes } from '@/lib/api-response'
import {
  getLatestReleaseCached,
  isValidPackageName,
  toReleaseView,
} from '@/lib/services/app-release'
import { buildSignedDownloadUrl, checkUpdateRate, clientIpKey } from '@/lib/server/app-release-guard'
import { logger } from '@/lib/logger'

export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url)
    const packageName = (searchParams.get('package') || '').trim()
    if (!packageName) {
      return createErrorResponse(ErrorCodes.INVALID_PARAMS, '缺少必填参数: package', 400)
    }
    if (!isValidPackageName(packageName)) {
      return createErrorResponse(ErrorCodes.INVALID_PARAMS, '包名格式不合法', 400)
    }

    const rate = checkUpdateRate(clientIpKey(request))
    if (!rate.allowed) {
      const res = createErrorResponse('RATE_LIMITED', '请求过于频繁，请稍后再试', 429)
      res.headers.set('Retry-After', String(rate.retryAfterSec))
      return res
    }

    const currentRaw = parseInt(searchParams.get('versionCode') || '0', 10)
    const currentVersionCode = Number.isFinite(currentRaw) && currentRaw > 0 ? currentRaw : 0

    const latest = await getLatestReleaseCached(packageName)
    const latestView = latest
      ? {
          ...toReleaseView(latest),
          url: buildSignedDownloadUrl(latest.packageName, latest.versionCode),
        }
      : null
    const upToDate = !latestView || latestView.versionCode <= currentVersionCode

    const res = createSuccessResponse({
      packageName,
      currentVersionCode,
      upToDate,
      latest: latestView,
    })
    res.headers.set('Cache-Control', 'public, max-age=30')
    return res
  } catch (err) {
    logger.error('[api/app/update GET] error:', err)
    return createErrorResponse(ErrorCodes.INTERNAL_ERROR, '检查更新失败', 500)
  }
}
