/**
 * app/api/app/download/route.ts 测试
 *
 * 公开下载接口（要求签名链接）：整包 200、Range 206、If-Range 不匹配整段 200、ETag 存在、
 * 包名/版本不存在 404、versionCode 非法 400、HEAD 无 body；缺签名/签名错/过期 403、
 * 限速 429、并发已满 429。
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { NextRequest } from 'next/server'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const { findRelease, getLatestRelease, getReleaseFilePath } = vi.hoisted(() => ({
  findRelease: vi.fn(),
  getLatestRelease: vi.fn(),
  getReleaseFilePath: vi.fn(),
}))
const {
  acquireDownloadSlot,
  checkDownloadRate,
  clientIpKey,
  verifyDownloadSignature,
  wrapDownloadResponse,
} = vi.hoisted(() => ({
  acquireDownloadSlot: vi.fn(),
  checkDownloadRate: vi.fn(),
  clientIpKey: vi.fn(),
  verifyDownloadSignature: vi.fn(),
  wrapDownloadResponse: vi.fn(),
}))
vi.mock('@/lib/services/app-release', () => ({
  APK_MIME: 'application/vnd.android.package-archive',
  findRelease,
  getLatestRelease,
  getReleaseFilePath,
  isValidPackageName: (p: string) => /^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z][a-zA-Z0-9_]*)+$/.test(p),
}))
vi.mock('@/lib/server/app-release-guard', () => ({
  acquireDownloadSlot,
  checkDownloadRate,
  clientIpKey,
  verifyDownloadSignature,
  wrapDownloadResponse,
}))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }))

const { GET, HEAD } = await import('./route')

const CONTENT = Buffer.from('PK\x03\x04' + '0123456789abcdefghijklmnopqrstuvwxyz')
const QS = '?package=com.tiejiang.hollymusic&versionCode=10603&exp=9999999999&sig=' + 'a'.repeat(64)

let tmpDir = ''
let filePath = ''
let releaseSlot: () => void

function makeReq(qs: string, headers: Record<string, string> = {}) {
  return new NextRequest(new URL(`http://localhost:3000/api/app/download${qs}`), { headers })
}

beforeEach(async () => {
  tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'holly-dl-'))
  filePath = path.join(tmpDir, 'com.tiejiang.hollymusic-10603.apk')
  fs.writeFileSync(filePath, CONTENT)
  findRelease.mockReset()
  getLatestRelease.mockReset()
  getReleaseFilePath.mockReset()
  getReleaseFilePath.mockResolvedValue(filePath)
  findRelease.mockResolvedValue({
    id: 1, packageName: 'com.tiejiang.hollymusic', versionCode: 10603, versionName: '1.6.3',
    fileName: 'com.tiejiang.hollymusic-10603.apk', fileSize: CONTENT.length,
  })
  getLatestRelease.mockResolvedValue({
    id: 1, packageName: 'com.tiejiang.hollymusic', versionCode: 10603, versionName: '1.6.3',
    fileName: 'com.tiejiang.hollymusic-10603.apk', fileSize: CONTENT.length,
  })
  releaseSlot = vi.fn()
  acquireDownloadSlot.mockReset()
  acquireDownloadSlot.mockReturnValue(releaseSlot)
  checkDownloadRate.mockReset()
  checkDownloadRate.mockReturnValue({ allowed: true, retryAfterSec: 0 })
  clientIpKey.mockReset()
  clientIpKey.mockReturnValue('1.2.3.4')
  verifyDownloadSignature.mockReset()
  verifyDownloadSignature.mockReturnValue('ok')
  wrapDownloadResponse.mockReset()
  wrapDownloadResponse.mockImplementation((res: Response) => res)
})

afterEach(async () => {
  await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {})
})

describe('GET /api/app/download', () => {
  it('缺 package → 400', async () => {
    const res = await GET(makeReq(''))
    expect(res.status).toBe(400)
  })

  it('package 格式不合法 → 400', async () => {
    const res = await GET(makeReq('?package=bad&versionCode=10603&exp=1&sig=' + 'a'.repeat(64)))
    expect(res.status).toBe(400)
  })

  it('versionCode 非法 → 400', async () => {
    const res = await GET(makeReq('?package=com.tiejiang.hollymusic&versionCode=abc&exp=1&sig=' + 'a'.repeat(64)))
    expect(res.status).toBe(400)
  })

  it('缺 versionCode / 缺签名 → 403', async () => {
    const noVer = await GET(makeReq('?package=com.tiejiang.hollymusic'))
    expect(noVer.status).toBe(403)
    verifyDownloadSignature.mockReturnValue('invalid')
    const noSig = await GET(makeReq('?package=com.tiejiang.hollymusic&versionCode=10603'))
    expect(noSig.status).toBe(403)
    expect(verifyDownloadSignature).toHaveBeenCalledWith('com.tiejiang.hollymusic', 10603, null, null)
  })

  it('签名无效 / 已过期 → 403', async () => {
    verifyDownloadSignature.mockReturnValue('invalid')
    const bad = await GET(makeReq(QS))
    expect(bad.status).toBe(403)
    verifyDownloadSignature.mockReturnValue('expired')
    const exp = await GET(makeReq(QS))
    expect(exp.status).toBe(403)
    expect(findRelease).not.toHaveBeenCalled()
  })

  it('超过 IP 限速 → 429 + Retry-After', async () => {
    checkDownloadRate.mockReturnValue({ allowed: false, retryAfterSec: 17 })
    const res = await GET(makeReq(QS))
    expect(res.status).toBe(429)
    expect(res.headers.get('retry-after')).toBe('17')
    expect(verifyDownloadSignature).not.toHaveBeenCalled()
  })

  it('并发槽位已满 → 429', async () => {
    acquireDownloadSlot.mockReturnValue(null)
    const res = await GET(makeReq(QS))
    expect(res.status).toBe(429)
    expect(acquireDownloadSlot).toHaveBeenCalled()
    expect(wrapDownloadResponse).not.toHaveBeenCalled()
  })

  it('没有发布记录 → 404', async () => {
    findRelease.mockResolvedValue(null)
    const res = await GET(makeReq(QS))
    expect(res.status).toBe(404)
  })

  it('登记行存在但文件缺失 → 404', async () => {
    getReleaseFilePath.mockResolvedValue(null)
    const res = await GET(makeReq(QS))
    expect(res.status).toBe(404)
  })

  it('整包下载：200 + APK MIME + 附件名 + ETag + 内容一致，并经过 wrap 释放槽位', async () => {
    const res = await GET(makeReq(QS))
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('application/vnd.android.package-archive')
    expect(res.headers.get('content-disposition')).toBe('attachment; filename="com.tiejiang.hollymusic-10603.apk"')
    expect(res.headers.get('etag')).toMatch(/^"[0-9a-f]+-[0-9a-f]+"$/)
    expect(res.headers.get('content-length')).toBe(String(CONTENT.length))
    expect(wrapDownloadResponse).toHaveBeenCalledWith(expect.any(Response), releaseSlot)
    const buf = Buffer.from(await res.arrayBuffer())
    expect(buf.equals(CONTENT)).toBe(true)
  })

  it('带 Range → 206，只回对应片段', async () => {
    const res = await GET(makeReq(QS, { range: 'bytes=4-9' }))
    expect(res.status).toBe(206)
    expect(res.headers.get('content-range')).toBe(`bytes 4-9/${CONTENT.length}`)
    const buf = Buffer.from(await res.arrayBuffer())
    expect(buf.equals(CONTENT.subarray(4, 10))).toBe(true)
  })

  it('If-Range 与 ETag 匹配 → 206 续传；不匹配 → 忽略 Range 整段 200', async () => {
    const first = await GET(makeReq(QS))
    const etag = first.headers.get('etag')!
    await first.arrayBuffer()

    const ok = await GET(makeReq(QS, { range: 'bytes=4-9', 'if-range': etag }))
    expect(ok.status).toBe(206)
    await ok.arrayBuffer()

    const stale = await GET(makeReq(QS, {
      range: 'bytes=4-9', 'if-range': '"00000000-00000000"',
    }))
    expect(stale.status).toBe(200)
    const buf = Buffer.from(await stale.arrayBuffer())
    expect(buf.equals(CONTENT)).toBe(true)
  })

  it('HEAD 返回头与 200，但无 body，且不占并发槽', async () => {
    const res = await HEAD(makeReq(QS))
    expect(res.status).toBe(200)
    expect(res.headers.get('content-length')).toBe(String(CONTENT.length))
    expect(acquireDownloadSlot).not.toHaveBeenCalled()
    const buf = await res.arrayBuffer()
    expect(buf.byteLength).toBe(0)
  })
})
