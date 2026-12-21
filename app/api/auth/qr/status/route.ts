/**
 * 扫码登录：待登录设备轮询授权状态
 * GET /api/auth/qr/status?code=xxx&pollToken=yyy
 *
 * 返回 data.status：pending / approved / expired / used。
 * approved 时（首次领取）同时 Set-Cookie 下发目标用户的会话三件套（与密码登录同一套），
 * 之后该设备的后续请求就是目标用户了；同一会话只能领取一次（consumed）。
 */

import { NextRequest } from 'next/server'
import { createSuccessResponse, createErrorResponse, ErrorCodes } from '@/lib/api-response'
import { getQrStatus } from '@/lib/services/qr-login'
import { createSessionCookies } from '@/lib/services/auth'
import { prisma } from '@/lib/db'
import { logger } from '@/lib/logger'

export async function GET(request: NextRequest) {
  const sp = request.nextUrl.searchParams
  const code = sp.get('code') || ''
  const pollToken = sp.get('pollToken') || ''
  if (!code || !pollToken) {
    return createErrorResponse(ErrorCodes.INVALID_PARAMS, '缺少 code 或 pollToken', 400)
  }

  const st = getQrStatus(code, pollToken)
  if (st.status === 'forbidden') {
    return createErrorResponse('UNAUTHORIZED', '无效的轮询凭证', 403)
  }
  if (st.status === 'not_found') {
    // 不存在/已被取消统一按过期处理，不泄露 code 是否存在
    return createSuccessResponse({ status: 'expired' })
  }
  if (st.status !== 'approved') {
    return createSuccessResponse({ status: st.status })
  }

  const user = await prisma.user.findUnique({ where: { username: st.username } })
  if (!user) {
    logger.warn(`[auth/qr] 扫码授权目标用户不存在: ${st.username}`)
    return createErrorResponse('NOT_FOUND', '目标用户不存在', 404)
  }

  const res = createSuccessResponse({ status: 'approved', username: user.username })
  for (const c of createSessionCookies(user.username, user.sessionVersion)) {
    res.cookies.set(c.name, c.value, c)
  }
  logger.info(`[auth/qr] 扫码切换会话已领取: ${user.username}`)
  return res
}
