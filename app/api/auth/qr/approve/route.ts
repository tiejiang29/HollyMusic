/**
 * 扫码登录：已登录设备授权
 * POST /api/auth/qr/approve  body { code }
 *
 * 必须已登录（手机版当前登录的账号就是车机要切换到的账号）。
 * 校验 code 存在、未过期、未被使用后标记 approved，等车机下一次轮询领取会话。
 */

import { NextRequest } from 'next/server'
import { createSuccessResponse, createErrorResponse, ErrorCodes } from '@/lib/api-response'
import { getAuthState } from '@/lib/services/user-context'
import { approveQrSession } from '@/lib/services/qr-login'
import { logger } from '@/lib/logger'

export async function POST(request: NextRequest) {
  const auth = await getAuthState(request)
  if (!auth.authenticated || !auth.user) {
    return createErrorResponse('UNAUTHORIZED', '请先登录后再扫码授权', 401)
  }

  const body = await request.json().catch(() => ({}))
  const code = typeof body?.code === 'string' ? body.code.trim() : ''
  if (!code) {
    return createErrorResponse(ErrorCodes.INVALID_PARAMS, '缺少 code', 400)
  }

  const r = approveQrSession(code, auth.user.username)
  if (!r.ok) {
    const msg =
      r.reason === 'not_found'
        ? '二维码不存在或已失效'
        : r.reason === 'expired'
          ? '二维码已过期，请在车机上刷新后重试'
          : r.reason === 'used'
            ? '该二维码已被使用，请在车机上刷新'
            : '该二维码已授权，请等待车机完成切换'
    return createErrorResponse(ErrorCodes.INVALID_PARAMS, msg, 400)
  }

  logger.info(`[auth/qr] 用户 ${auth.user.username} 已授权扫码登录`)
  return createSuccessResponse({ username: auth.user.username })
}
