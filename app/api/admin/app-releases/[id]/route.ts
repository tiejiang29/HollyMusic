/**
 * 安卓安装包发布记录详情（仅管理员）
 *
 * DELETE /api/admin/app-releases/[id]   删除发布记录，并尽力删掉磁盘上的 APK
 */

import { NextRequest } from 'next/server'
import { createSuccessResponse, createErrorResponse, ErrorCodes } from '@/lib/api-response'
import {
  requireAdmin,
  AuthError,
  ForbiddenError,
} from '@/lib/services/user-context'
import { deleteAppRelease, AppReleaseError } from '@/lib/services/app-release'
import { logger } from '@/lib/logger'

function guard(err: unknown) {
  if (err instanceof AuthError) return createErrorResponse('UNAUTHORIZED', err.message, 401)
  if (err instanceof ForbiddenError) return createErrorResponse('FORBIDDEN', err.message, 403)
  if (err instanceof AppReleaseError) {
    return createErrorResponse(err.status === 404 ? 'NOT_FOUND' : ErrorCodes.INVALID_PARAMS, err.message, err.status)
  }
  return null
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    await requireAdmin(request)
    const { id } = await params
    const releaseId = parseInt(id, 10)
    if (!Number.isInteger(releaseId) || releaseId <= 0) {
      return createErrorResponse(ErrorCodes.INVALID_PARAMS, '无效的发布记录 id', 400)
    }
    await deleteAppRelease(releaseId)
    return createSuccessResponse({ deleted: true })
  } catch (err) {
    const g = guard(err)
    if (g) return g
    logger.error('[api/admin/app-releases/[id] DELETE] error:', err)
    return createErrorResponse(ErrorCodes.INTERNAL_ERROR, '删除发布记录失败', 500)
  }
}
