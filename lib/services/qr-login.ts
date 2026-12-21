/**
 * 扫码登录 / 切换用户：一次性授权会话（进程内存）。
 *
 * 流程：
 *   1. 待登录设备（车机 car 版）调 createQrSession() 拿到 { code, pollToken, expiresAt, qrText }，
 *      把 qrText 生成二维码展示，并用 pollToken 轮询 getQrStatus()。
 *   2. 已登录设备（手机 phone 版）扫到二维码里的 code，调 approveQrSession(code, 自己的用户名)。
 *   3. 车机下一次轮询拿到 approved，由 /api/auth/qr/status 响应 Set-Cookie 下发目标用户的会话
 *      （与密码登录同一套 createSessionCookies），之后车机就是该用户了。
 *
 * 安全约束：
 *   - code 128bit 随机、一次性、120s 过期；
 *   - pollToken 独立于 code，只在创建响应里返回给待登录设备，防止别人只凭 code 轮询截胡会话；
 *   - approve 必须已登录（由路由用 getAuthState 校验）；
 *   - approved 会话只能被领取一次（consumed），防重放；
 *   - 创建接口有按 IP 的轻量限速。
 *
 * 存储放 globalThis：Next.js dev 热重载会重新求值模块，放模块顶层会丢会话；
 * 生产单容器单进程内存共享，重启丢失进行中的二维码（重新生成即可）。
 */

import { randomBytes, timingSafeEqual } from 'node:crypto'

export const QR_TTL_MS = 120_000
const MAX_SESSIONS = 500
const RATE_WINDOW_MS = 60_000
const RATE_LIMIT = 20

export interface QrSession {
  code: string
  pollToken: string
  status: 'pending' | 'approved'
  username: string | null
  createdAt: number
  expiresAt: number
  consumed: boolean
}

interface QrStore {
  sessions: Map<string, QrSession>
  rate: Map<string, { count: number; resetAt: number }>
}

const globalKey = '__hollyQrLoginStore__'
const store: QrStore =
  ((globalThis as unknown as Record<string, unknown>)[globalKey] as QrStore | undefined) ??
  (((globalThis as unknown as Record<string, unknown>)[globalKey] = {
    sessions: new Map<string, QrSession>(),
    rate: new Map<string, { count: number; resetAt: number }>(),
  }) as QrStore)

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a)
  const bb = Buffer.from(b)
  if (ba.length !== bb.length) return false
  return timingSafeEqual(ba, bb)
}

function cleanup(now: number): void {
  for (const [code, s] of store.sessions) {
    // 过期后再留 5 分钟，让客户端还能查到 expired 状态
    if (now - s.createdAt > QR_TTL_MS * 5) store.sessions.delete(code)
  }
}

/** 创建一次性二维码会话（qrText 是二维码里要画的内容，手机版按 code 参数解析） */
export function createQrSession(now = Date.now()): {
  code: string
  pollToken: string
  expiresAt: number
  qrText: string
} {
  cleanup(now)
  if (store.sessions.size >= MAX_SESSIONS) {
    const oldest = store.sessions.keys().next().value
    if (oldest) store.sessions.delete(oldest)
  }
  const code = randomBytes(16).toString('hex')
  const pollToken = randomBytes(16).toString('hex')
  const expiresAt = now + QR_TTL_MS
  store.sessions.set(code, {
    code,
    pollToken,
    status: 'pending',
    username: null,
    createdAt: now,
    expiresAt,
    consumed: false,
  })
  return { code, pollToken, expiresAt, qrText: `hollymusic://qr-login?code=${code}` }
}

export type QrPollResult =
  | { status: 'not_found' | 'forbidden' | 'pending' | 'expired' | 'used' }
  | { status: 'approved'; username: string }

/**
 * 待登录设备轮询状态。approved 首次被读到时会标记 consumed（只能领取一次）。
 * pollToken 不匹配返回 forbidden（不泄露会话是否存在）。
 */
export function getQrStatus(code: string, pollToken: string, now = Date.now()): QrPollResult {
  const s = store.sessions.get(code)
  if (!s) return { status: 'not_found' }
  if (!safeEqual(s.pollToken, pollToken)) return { status: 'forbidden' }
  if (s.consumed) return { status: 'used' }
  if (now > s.expiresAt) return { status: 'expired' }
  if (s.status === 'approved' && s.username) {
    s.consumed = true
    return { status: 'approved', username: s.username }
  }
  return { status: 'pending' }
}

export type QrApproveResult =
  | { ok: true; username: string }
  | { ok: false; reason: 'not_found' | 'expired' | 'used' | 'already_approved' }

/** 已登录设备授权：把会话绑定到当前登录用户名 */
export function approveQrSession(code: string, username: string, now = Date.now()): QrApproveResult {
  const s = store.sessions.get(code)
  if (!s) return { ok: false, reason: 'not_found' }
  if (s.consumed) return { ok: false, reason: 'used' }
  if (now > s.expiresAt) return { ok: false, reason: 'expired' }
  if (s.status === 'approved') return { ok: false, reason: 'already_approved' }
  s.status = 'approved'
  s.username = username
  return { ok: true, username }
}

/** 待登录设备取消（退出二维码界面时调用），只能取消自己创建的会话 */
export function cancelQrSession(code: string, pollToken: string): boolean {
  const s = store.sessions.get(code)
  if (!s || !safeEqual(s.pollToken, pollToken)) return false
  store.sessions.delete(code)
  return true
}

/** 创建接口按 key（通常是 IP）限速：窗口内超过 RATE_LIMIT 次返回 false */
export function checkQrCreateRate(key: string, now = Date.now()): boolean {
  const cur = store.rate.get(key)
  if (!cur || now >= cur.resetAt) {
    store.rate.set(key, { count: 1, resetAt: now + RATE_WINDOW_MS })
    return true
  }
  if (cur.count >= RATE_LIMIT) return false
  cur.count++
  return true
}

/** 仅测试用：清空内存状态 */
export function _resetQrLoginStore(): void {
  store.sessions.clear()
  store.rate.clear()
}
