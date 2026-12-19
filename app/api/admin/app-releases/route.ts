/**
 * 安卓安装包发布管理 API（仅管理员）
 *
 * GET  /api/admin/app-releases[?package=<pkg>]   发布列表（新版本在前）
 * POST /api/admin/app-releases                   multipart/form-data 上传发布
 *      字段：packageName, versionCode, versionName, changelog?, force?, file
 *
 * 按包名分通道（phone=com.tiejiang.hollymusic / car=com.luna.music）：
 * 客户端拿自己的 applicationId 来问，服务端只返回该通道最新的一条。
 */

import { NextRequest } from 'next/server'
import { createSuccessResponse, createErrorResponse, ErrorCodes } from '@/lib/api-response'
import {
  requireAdmin,
  AuthError,
  ForbiddenError,
} from '@/lib/services/user-context'
import {
  listAppReleases,
  publishAppRelease,
  AppReleaseError,
  MAX_APK_BYTES,
} from '@/lib/services/app-release'
import { logger } from '@/lib/logger'

function guard(err: unknown) {
  if (err instanceof AuthError) return createErrorResponse('UNAUTHORIZED', err.message, 401)
  if (err instanceof ForbiddenError) return createErrorResponse('FORBIDDEN', err.message, 403)
  if (err instanceof AppReleaseError) {
    return createErrorResponse(ErrorCodes.INVALID_PARAMS, err.message, err.status)
  }
  return null
}

export async function GET(request: NextRequest) {
  try {
    await requireAdmin(request)
    const pkg = (new URL(request.url).searchParams.get('package') || '').trim()
    const list = await listAppReleases(pkg || undefined)
    return createSuccessResponse({ list })
  } catch (err) {
    const g = guard(err)
    if (g) return g
    logger.error('[api/admin/app-releases GET] error:', err)
    return createErrorResponse(ErrorCodes.INTERNAL_ERROR, '获取发布列表失败', 500)
  }
}

export async function POST(request: NextRequest) {
  try {
    await requireAdmin(request)

    const formData = await request.formData().catch(() => null)
    if (!formData) {
      return createErrorResponse(ErrorCodes.INVALID_PARAMS, '请求体必须是 multipart/form-data', 400)
    }
    const file = formData.get('file')
    if (!file || !(file instanceof File)) {
      return createErrorResponse(ErrorCodes.INVALID_PARAMS, '缺少上传文件: file', 400)
    }
    if (file.size > MAX_APK_BYTES) {
      return createErrorResponse(
        'FILE_TOO_LARGE',
        `安装包过大（${(file.size / 1024 / 1024).toFixed(1)}MB），上限 ${MAX_APK_BYTES / 1024 / 1024}MB`,
        413
      )
    }

    const text = (k: string) => {
      const v = formData.get(k)
      return typeof v === 'string' ? v : ''
    }
    const forceRaw = text('force').trim().toLowerCase()

    const data = Buffer.from(await file.arrayBuffer())
    const view = await publishAppRelease({
      packageName: text('packageName'),
      versionCode: Number(text('versionCode')),
      versionName: text('versionName'),
      changelog: text('changelog'),
      force: forceRaw === 'true' || forceRaw === '1' || forceRaw === 'on',
      data,
    })
    return createSuccessResponse(view, 201)
  } catch (err) {
    const g = guard(err)
    if (g) return g
    logger.error('[api/admin/app-releases POST] error:', err)
    return createErrorResponse(ErrorCodes.INTERNAL_ERROR, '发布安装包失败', 500)
  }
}
