/**
 * lib/server/app-release-guard.ts 测试
 *
 * 下载签名（有效/篡改/过期）、按 IP 限速窗口、下载并发槽位（每 IP 2 / 全局 4）、
 * 响应流包装（读完/取消释放槽位）。
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'
import {
  DOWNLOAD_URL_TTL_SEC,
  acquireDownloadSlot,
  buildSignedDownloadUrl,
  checkDownloadRate,
  checkUpdateRate,
  verifyDownloadSignature,
  wrapDownloadResponse,
  _resetAppReleaseGuard,
} from './app-release-guard'

beforeEach(() => {
  _resetAppReleaseGuard()
})

describe('下载链接签名', () => {
  const NOW = 1_700_000_000
  const pkg = 'com.luna.music'
  const vc = 10608

  function parseSigned() {
    const url = buildSignedDownloadUrl(pkg, vc, NOW)
    const u = new URL('http://localhost' + url)
    return {
      url,
      exp: u.searchParams.get('exp'),
      sig: u.searchParams.get('sig'),
    }
  }

  it('签发的链接包含包名/版本/exp/sig，校验通过', () => {
    const { url, exp, sig } = parseSigned()
    expect(url.startsWith('/api/app/download?')).toBe(true)
    expect(exp).toBe(String(NOW + DOWNLOAD_URL_TTL_SEC))
    expect(sig).toMatch(/^[0-9a-f]{64}$/)
    expect(verifyDownloadSignature(pkg, vc, exp, sig, NOW + 10)).toBe('ok')
  })

  it('篡改包名/版本/签名/exp → invalid', () => {
    const { exp, sig } = parseSigned()
    expect(verifyDownloadSignature('com.tiejiang.hollymusic', vc, exp, sig, NOW)).toBe('invalid')
    expect(verifyDownloadSignature(pkg, vc + 1, exp, sig, NOW)).toBe('invalid')
    expect(verifyDownloadSignature(pkg, vc, exp, '0'.repeat(64), NOW)).toBe('invalid')
    expect(verifyDownloadSignature(pkg, vc, String(Number(exp) + 1), sig, NOW)).toBe('invalid')
    expect(verifyDownloadSignature(pkg, vc, null, sig, NOW)).toBe('invalid')
    expect(verifyDownloadSignature(pkg, vc, exp, null, NOW)).toBe('invalid')
    expect(verifyDownloadSignature(pkg, vc, 'abc', sig, NOW)).toBe('invalid')
  })

  it('过期 → expired', () => {
    const { exp, sig } = parseSigned()
    expect(verifyDownloadSignature(pkg, vc, exp, sig, NOW + DOWNLOAD_URL_TTL_SEC + 1)).toBe('expired')
  })
})

describe('按 IP 限速', () => {
  const T = 1_700_000_000_000

  it('update：60 次/分钟，超限拒绝并给出重试秒数，窗口后恢复', () => {
    for (let i = 0; i < 60; i++) {
      expect(checkUpdateRate('1.1.1.1', T).allowed).toBe(true)
    }
    const blocked = checkUpdateRate('1.1.1.1', T)
    expect(blocked.allowed).toBe(false)
    expect(blocked.retryAfterSec).toBe(60)
    // 其它 IP 不受影响
    expect(checkUpdateRate('2.2.2.2', T).allowed).toBe(true)
    // 窗口到期恢复
    expect(checkUpdateRate('1.1.1.1', T + 60_000).allowed).toBe(true)
  })

  it('download：30 次/分钟', () => {
    for (let i = 0; i < 30; i++) {
      expect(checkDownloadRate('1.1.1.1', T).allowed).toBe(true)
    }
    expect(checkDownloadRate('1.1.1.1', T).allowed).toBe(false)
    expect(checkDownloadRate('1.1.1.1', T + 59_999).allowed).toBe(false)
    expect(checkDownloadRate('1.1.1.1', T + 60_000).allowed).toBe(true)
  })
})

describe('下载并发槽位', () => {
  it('每 IP 最多 2 路，全局最多 4 路，释放后可再申请', () => {
    const r1 = acquireDownloadSlot('1.1.1.1')
    const r2 = acquireDownloadSlot('1.1.1.1')
    expect(r1).toBeTypeOf('function')
    expect(r2).toBeTypeOf('function')
    expect(acquireDownloadSlot('1.1.1.1')).toBeNull()

    const r3 = acquireDownloadSlot('2.2.2.2')
    const r4 = acquireDownloadSlot('2.2.2.2')
    expect(r3).toBeTypeOf('function')
    expect(r4).toBeTypeOf('function')
    // 全局 4 路已满，第三个 IP 也拿不到
    expect(acquireDownloadSlot('3.3.3.3')).toBeNull()

    r1!()
    // 释放函数幂等，重复调用不会多扣全局计数
    r1!()
    expect(acquireDownloadSlot('3.3.3.3')).toBeTypeOf('function')
    expect(acquireDownloadSlot('3.3.3.3')).toBeNull()
  })
})

describe('wrapDownloadResponse', () => {
  it('流读完后释放槽位并保留响应头', async () => {
    const release = vi.fn()
    const src = new Response(
      new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new Uint8Array([1, 2, 3]))
          c.close()
        },
      }),
      { status: 200, headers: { 'x-test': '1', 'content-type': 'application/octet-stream' } },
    )
    const res = wrapDownloadResponse(src, release)
    expect(res.headers.get('x-test')).toBe('1')
    expect(res.headers.get('content-type')).toBe('application/octet-stream')
    const buf = new Uint8Array(await res.arrayBuffer())
    expect(Array.from(buf)).toEqual([1, 2, 3])
    expect(release).toHaveBeenCalledTimes(1)
  })

  it('客户端取消流时释放槽位', async () => {
    const release = vi.fn()
    const src = new Response(
      new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new Uint8Array([1, 2, 3]))
          // 不 close，模拟长流
        },
      }),
    )
    const res = wrapDownloadResponse(src, release)
    const reader = res.body!.getReader()
    const first = await reader.read()
    expect(first.value?.byteLength).toBe(3)
    await reader.cancel()
    expect(release).toHaveBeenCalledTimes(1)
  })

  it('无 body 的响应立即释放槽位', () => {
    const release = vi.fn()
    wrapDownloadResponse(new Response(null, { status: 200 }), release)
    expect(release).toHaveBeenCalledTimes(1)
  })
})
