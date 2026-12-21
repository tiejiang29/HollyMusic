import { describe, it, expect, beforeEach } from 'vitest'
import {
  createQrSession,
  getQrStatus,
  approveQrSession,
  cancelQrSession,
  checkQrCreateRate,
  _resetQrLoginStore,
  QR_TTL_MS,
} from '@/lib/services/qr-login'

describe('qr-login 扫码登录会话（lib/services/qr-login.ts）', () => {
  beforeEach(() => {
    _resetQrLoginStore()
  })

  it('创建后 pending，approve 后 approved，首次领取后 used（一次性）', () => {
    const s = createQrSession(1000)
    expect(s.code).toMatch(/^[0-9a-f]{32}$/)
    expect(s.pollToken).toMatch(/^[0-9a-f]{32}$/)
    expect(s.qrText).toBe(`hollymusic://qr-login?code=${s.code}`)
    expect(getQrStatus(s.code, s.pollToken, 1000)).toEqual({ status: 'pending' })

    expect(approveQrSession(s.code, 'tiejiang', 1000)).toEqual({ ok: true, username: 'tiejiang' })
    expect(getQrStatus(s.code, s.pollToken, 1000)).toEqual({ status: 'approved', username: 'tiejiang' })
    // 第二次轮询已被 consumed
    expect(getQrStatus(s.code, s.pollToken, 1000)).toEqual({ status: 'used' })
    // 已领取的不能再授权
    expect(approveQrSession(s.code, 'sally', 1000)).toEqual({ ok: false, reason: 'used' })
  })

  it('pollToken 不匹配返回 forbidden；不存在的 code 返回 not_found', () => {
    const s = createQrSession(1000)
    expect(getQrStatus(s.code, 'wrong-token', 1000)).toEqual({ status: 'forbidden' })
    expect(getQrStatus('nope', s.pollToken, 1000)).toEqual({ status: 'not_found' })
  })

  it('超过 TTL 过期：status 返回 expired，approve 返回 expired', () => {
    const s = createQrSession(1000)
    const later = 1000 + QR_TTL_MS + 1
    expect(getQrStatus(s.code, s.pollToken, later)).toEqual({ status: 'expired' })
    expect(approveQrSession(s.code, 'tiejiang', later)).toEqual({ ok: false, reason: 'expired' })
  })

  it('approve 校验：不存在 / 重复授权', () => {
    expect(approveQrSession('missing', 'tiejiang', 1000)).toEqual({ ok: false, reason: 'not_found' })
    const s = createQrSession(1000)
    expect(approveQrSession(s.code, 'tiejiang', 1000).ok).toBe(true)
    expect(approveQrSession(s.code, 'sally', 1000)).toEqual({ ok: false, reason: 'already_approved' })
  })

  it('cancel 只能取消自己创建的会话', () => {
    const s = createQrSession(1000)
    expect(cancelQrSession(s.code, 'wrong')).toBe(false)
    expect(cancelQrSession(s.code, s.pollToken)).toBe(true)
    expect(getQrStatus(s.code, s.pollToken, 1000)).toEqual({ status: 'not_found' })
  })

  it('创建接口按 key 限速：窗口内第 21 次被拒，窗口过后恢复', () => {
    for (let i = 0; i < 20; i++) expect(checkQrCreateRate('ip:1.2.3.4', 1000)).toBe(true)
    expect(checkQrCreateRate('ip:1.2.3.4', 1000)).toBe(false)
    // 其它 key 不受影响
    expect(checkQrCreateRate('ip:5.6.7.8', 1000)).toBe(true)
    // 窗口过后恢复
    expect(checkQrCreateRate('ip:1.2.3.4', 61_000)).toBe(true)
  })
})
