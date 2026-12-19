/**
 * 安卓客户端 OTA 安装包下载（公开接口，不需要登录）。
 *
 * GET/HEAD /api/app/download?package=<applicationId>[&versionCode=<n>]
 *   - 不带 versionCode → 下载该包名通道的最新版
 *   - 支持 Range（断点续传），响应带 ETag + sha256 由客户端自行校验
 *   - 与 /api/audio 共用同一套 Range 语义（buildFullResponse/buildPartialResponse）
 */
import { NextRequest } from 'next/server'
import fsp from 'fs/promises'
import { createErrorResponse, ErrorCodes } from '@/lib/api-response'
import {
  APK_MIME,
  findRelease,
  getLatestRelease,
  getReleaseFilePath,
} from '@/lib/services/app-release'
import {
  buildFullResponse,
  buildPartialResponse,
  buildUnsatisfiable,
  parseRange,
  fileEtag,
  ifRangeAllowsPartial,
} from '@/lib/audio-serve'
import { logger } from '@/lib/logger'

async function handleDownload(request: NextRequest, isHead: boolean): Promise<Response> {
  try {
    const { searchParams } = new URL(request.url)
    const packageName = (searchParams.get('package') || '').trim()
    if (!packageName) {
      return createErrorResponse(ErrorCodes.INVALID_PARAMS, '缺少必填参数: package', 400)
    }

    const verRaw = searchParams.get('versionCode')
    let release = null
    if (verRaw) {
      const versionCode = parseInt(verRaw, 10)
      if (!Number.isFinite(versionCode) || versionCode <= 0) {
        return createErrorResponse(ErrorCodes.INVALID_PARAMS, 'versionCode 不合法', 400)
      }
      release = await findRelease(packageName, versionCode)
    } else {
      release = await getLatestRelease(packageName)
    }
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

    const res =
      range === null
        ? buildFullResponse(filePath, stat.size, APK_MIME, isHead, 0, etag)
        : buildPartialResponse(filePath, stat.size, APK_MIME, range, isHead, etag)
    // 文件名只由服务端生成（包名/版本号均为受校验的 ASCII），不回显请求参数
    res.headers.set('Content-Disposition', `attachment; filename="${release.fileName}"`)
    return res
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
