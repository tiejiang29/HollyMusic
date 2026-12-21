/**
 * 扫码登录：待登录设备取消会话（退出二维码界面时调用）
 * POST /api/auth/qr/cancel  body { code, pollToken }
 */

import { NextRequest } from 'next/server'
import { createSuccessResponse, createErrorResponse, ErrorCodes } from '@/lib/api-response'
import { cancelQrSession } from '@/lib/services/qr-login'

export async function POST(request: NextRequest) {
  const body = await request.json().catch(() => ({}))
  const code = typeof body?.code === 'string' ? body.code.trim() : ''
  const pollToken = typeof body?.pollToken === 'string' ? body.pollToken.trim() : ''
  if (!code || !pollToken) {
    return createErrorResponse(ErrorCodes.INVALID_PARAMS, '缺少 code 或 pollToken', 400)
  }
  cancelQrSession(code, pollToken)
  return createSuccessResponse({ ok: true })
}
