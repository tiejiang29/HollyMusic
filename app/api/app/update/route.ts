/**
 * 安卓客户端检查更新（公开接口，不需要登录）。
 *
 * GET /api/app/update?package=com.tiejiang.hollymusic&versionCode=10602
 *
 * 客户端带上自己的 applicationId 与当前 versionCode；服务端按包名查该通道最新发布
 * （phone=com.tiejiang.hollymusic / car=com.luna.music 各一条线），versionCode 更大才提示更新。
 * 响应 data：{ packageName, currentVersionCode, upToDate, latest: { versionCode, versionName,
 *   fileSize, sha256, changelog, force, url, createdAt } | null }
 */
import { NextRequest } from 'next/server'
import { createSuccessResponse, createErrorResponse, ErrorCodes } from '@/lib/api-response'
import { getLatestRelease, toReleaseView } from '@/lib/services/app-release'
import { logger } from '@/lib/logger'

export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url)
    const packageName = (searchParams.get('package') || '').trim()
    if (!packageName) {
      return createErrorResponse(ErrorCodes.INVALID_PARAMS, '缺少必填参数: package', 400)
    }
    const currentRaw = parseInt(searchParams.get('versionCode') || '0', 10)
    const currentVersionCode = Number.isFinite(currentRaw) && currentRaw > 0 ? currentRaw : 0

    const latest = await getLatestRelease(packageName)
    const latestView = latest ? toReleaseView(latest) : null
    const upToDate = !latestView || latestView.versionCode <= currentVersionCode

    return createSuccessResponse({
      packageName,
      currentVersionCode,
      upToDate,
      latest: latestView,
    })
  } catch (err) {
    logger.error('[api/app/update GET] error:', err)
    return createErrorResponse(ErrorCodes.INTERNAL_ERROR, '检查更新失败', 500)
  }
}
