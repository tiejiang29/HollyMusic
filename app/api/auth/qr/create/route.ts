/**
 * 扫码登录：创建一次性二维码会话
 * POST /api/auth/qr/create  → { code, pollToken, expiresAt, qrText }
 *
 * 无需登录（待登录设备还没有会话）；按 IP 限速防刷。
 * qrText 是二维码里画的内容（hollymusic://qr-login?code=xxx），手机版扫到后提取 code 调 approve。
 */

import { NextRequest } from 'next/server'
import { createSuccessResponse, createErrorResponse, ErrorCodes } from '@/lib/api-response'
import { createQrSession, checkQrCreateRate } from '@/lib/services/qr-login'
import { getClientIp } from '@/lib/user'

export async function POST(request: NextRequest) {
  const ip = getClientIp(request) || 'unknown'
  if (!checkQrCreateRate(`qr-create:${ip}`)) {
    return createErrorResponse(ErrorCodes.INVALID_PARAMS, '请求过于频繁，请稍后再试', 429)
  }
  const session = createQrSession()
  return createSuccessResponse(session)
}
