/**
 * 安卓客户端 OTA 安装包下载（公开接口，不需要登录，但要求带签名的下载链接）。
 *
 * GET/HEAD /api/app/download?package=<applicationId>&versionCode=<n>&exp=<unix>&sig=<hmac>
 *   - 链接由 /api/app/update 下发，24 小时有效，签名绑定包名 + versionCode
 *   - 支持 Range（断点续传），响应带 ETag + sha256 由客户端自行校验
 *   - 与 /api/audio 共用同一套 Range 语义（buildFullResponse/buildPartialResponse）
 *
 * 防护：包名校验、按 IP 限速（30 次/分钟）、下载并发限制（每 IP 2 路 / 全局 4 路）、
 * 单连接限速（默认 2MB/s，可用 APP_DOWNLOAD_MAX_BPS 调整）。
 */
import { NextRequest } from 'next/server'
import fsp from 'fs/promises'
import { createErrorResponse, ErrorCodes } from '@/lib/api-response'
import {
  APK_MIME,
  findRelease,
  getReleaseFilePath,
  isValidPackageName,
} from '@/lib/services/app-release'
import {
  buildFullResponse,
  buildPartialResponse,
  buildUnsatisfiable,
  parseRange,
  fileEtag,
  ifRangeAllowsPartial,
} from '@/lib/audio-serve'
import {
  acquireDownloadSlot,
  checkDownloadRate,
  clientIpKey,
  verifyDownloadSignature,
  wrapDownloadResponse,
} from '@/lib/server/app-release-guard'
import { logger } from '@/lib/logger'

async function handleDownload(request: NextRequest, isHead: boolean): Promise<Response> {
  try {
    const { searchParams } = new URL(request.url)
    const packageName = (searchParams.get('package') || '').trim()
    if (!packageName) {
      return createErrorResponse(ErrorCodes.INVALID_PARAMS, '缺少必填参数: package', 400)
    }
    if (!isValidPackageName(packageName)) {
      return createErrorResponse(ErrorCodes.INVALID_PARAMS, '包名格式不合法', 400)
    }

    const ip = clientIpKey(request)
    const rate = checkDownloadRate(ip)
    if (!rate.allowed) {
      const res = createErrorResponse('RATE_LIMITED', '请求过于频繁，请稍后再试', 429)
      res.headers.set('Retry-After', String(rate.retryAfterSec))
      return res
    }

    const verRaw = searchParams.get('versionCode')
    if (!verRaw) {
      return createErrorResponse('FORBIDDEN', '下载链接无效或已过期，请重新检查更新', 403)
    }
    const versionCode = parseInt(verRaw, 10)
    if (!Number.isFinite(versionCode) || versionCode <= 0) {
      return createErrorResponse(ErrorCodes.INVALID_PARAMS, 'versionCode 不合法', 400)
    }

    const sigResult = verifyDownloadSignature(
      packageName,
      versionCode,
      searchParams.get('exp'),
      searchParams.get('sig'),
    )
    if (sigResult === 'expired') {
      return createErrorResponse('FORBIDDEN', '下载链接已过期，请重新检查更新', 403)
    }
    if (sigResult !== 'ok') {
      return createErrorResponse('FORBIDDEN', '下载链接无效，请重新检查更新', 403)
    }

    const release = await findRelease(packageName, versionCode)
    if (!release) {
      return createErrorResponse('NOT_FOUND', '没有可下载的安装包', 404)
    }

    const filePath = await getReleaseFilePath(release)
    if (!filePath) {
      logger.warn(`[api/app/download] 登记行存在但磁盘文件缺失: ${release.fileName}`)
      return createErrorResponse('NOT_FOUND', '安装包文件缺失', 404)
    }

    const stat = await fsp.stat(filePath)
    const etag = fileEtag(stat.size, stat.mtimeMs)
    const rangeHeader = request.headers.get('range')
    const ifRangeHeader = request.headers.get('if-range')
    const effectiveRangeHeader = ifRangeAllowsPartial(ifRangeHeader, etag) ? rangeHeader : null
    const range = parseRange(effectiveRangeHeader, stat.size)
    if (range === 'unsatisfiable') return buildUnsatisfiable(stat.size)

    // HEAD 只回头部不占并发槽；GET 先抢槽位，拿不到直接 429，避免大量连接同时读盘/占上行
    let releaseSlot: (() => void) | null = null
    if (!isHead) {
      releaseSlot = acquireDownloadSlot(ip)
      if (!releaseSlot) {
        const res = createErrorResponse('RATE_LIMITED', '下载并发过多，请稍后再试', 429)
        res.headers.set('Retry-After', '5')
        return res
      }
    }
    try {
      const res =
        range === null
          ? buildFullResponse(filePath, stat.size, APK_MIME, isHead, 0, etag)
          : buildPartialResponse(filePath, stat.size, APK_MIME, range, isHead, etag)
      // 文件名只由服务端生成（包名/版本号均为受校验的 ASCII），不回显请求参数
      res.headers.set('Content-Disposition', `attachment; filename="${release.fileName}"`)
      if (releaseSlot) {
        const slot = releaseSlot
        releaseSlot = null
        return wrapDownloadResponse(res, slot)
      }
      return res
    } catch (err) {
      releaseSlot?.()
      throw err
    }
  } catch (err) {
    logger.error('[api/app/download] error:', err)
    return createErrorResponse(ErrorCodes.INTERNAL_ERROR, '下载安装包失败', 500)
  }
}

export async function GET(request: NextRequest): Promise<Response> {
  return handleDownload(request, false)
}

export async function HEAD(request: NextRequest): Promise<Response> {
  return handleDownload(request, true)
}
