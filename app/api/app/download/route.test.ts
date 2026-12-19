/**
 * app/api/app/download/route.ts 测试
 *
 * 公开下载接口：整包 200、Range 206、If-Range 不匹配整段 200、ETag 存在、
 * 包名/版本不存在 404、versionCode 非法 400、HEAD 无 body。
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
vi.mock('@/lib/services/app-release', () => ({
  APK_MIME: 'application/vnd.android.package-archive',
  findRelease,
  getLatestRelease,
  getReleaseFilePath,
}))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }))

const { GET, HEAD } = await import('./route')

const CONTENT = Buffer.from('PK\x03\x04' + '0123456789abcdefghijklmnopqrstuvwxyz')

let tmpDir = ''
let filePath = ''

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
})

afterEach(async () => {
  await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {})
})

describe('GET /api/app/download', () => {
  it('缺 package → 400', async () => {
    const res = await GET(makeReq(''))
    expect(res.status).toBe(400)
  })

  it('versionCode 非法 → 400', async () => {
    const res = await GET(makeReq('?package=com.tiejiang.hollymusic&versionCode=abc'))
    expect(res.status).toBe(400)
  })

  it('没有发布记录 → 404', async () => {
    findRelease.mockResolvedValue(null)
    const res = await GET(makeReq('?package=com.tiejiang.hollymusic&versionCode=1'))
    expect(res.status).toBe(404)
  })

  it('登记行存在但文件缺失 → 404', async () => {
    getReleaseFilePath.mockResolvedValue(null)
    const res = await GET(makeReq('?package=com.tiejiang.hollymusic&versionCode=10603'))
    expect(res.status).toBe(404)
  })

  it('整包下载：200 + APK MIME + 附件名 + ETag + 内容一致', async () => {
    const res = await GET(makeReq('?package=com.tiejiang.hollymusic&versionCode=10603'))
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('application/vnd.android.package-archive')
    expect(res.headers.get('content-disposition')).toBe('attachment; filename="com.tiejiang.hollymusic-10603.apk"')
    expect(res.headers.get('etag')).toMatch(/^"[0-9a-f]+-[0-9a-f]+"$/)
    expect(res.headers.get('content-length')).toBe(String(CONTENT.length))
    const buf = Buffer.from(await res.arrayBuffer())
    expect(buf.equals(CONTENT)).toBe(true)
  })

  it('不传 versionCode 时取该通道最新版', async () => {
    const res = await GET(makeReq('?package=com.tiejiang.hollymusic'))
    expect(res.status).toBe(200)
    expect(getLatestRelease).toHaveBeenCalledWith('com.tiejiang.hollymusic')
    expect(findRelease).not.toHaveBeenCalled()
  })

  it('带 Range → 206，只回对应片段', async () => {
    const res = await GET(makeReq('?package=com.tiejiang.hollymusic&versionCode=10603', { range: 'bytes=4-9' }))
    expect(res.status).toBe(206)
    expect(res.headers.get('content-range')).toBe(`bytes 4-9/${CONTENT.length}`)
    const buf = Buffer.from(await res.arrayBuffer())
    expect(buf.equals(CONTENT.subarray(4, 10))).toBe(true)
  })

  it('If-Range 与 ETag 匹配 → 206 续传；不匹配 → 忽略 Range 整段 200', async () => {
    const first = await GET(makeReq('?package=com.tiejiang.hollymusic&versionCode=10603'))
    const etag = first.headers.get('etag')!

    const ok = await GET(makeReq('?package=com.tiejiang.hollymusic&versionCode=10603', {
      range: 'bytes=4-9', 'if-range': etag,
    }))
    expect(ok.status).toBe(206)

    const stale = await GET(makeReq('?package=com.tiejiang.hollymusic&versionCode=10603', {
      range: 'bytes=4-9', 'if-range': '"00000000-00000000"',
    }))
    expect(stale.status).toBe(200)
    const buf = Buffer.from(await stale.arrayBuffer())
    expect(buf.equals(CONTENT)).toBe(true)
  })

  it('HEAD 返回头与 200，但无 body', async () => {
    const res = await HEAD(makeReq('?package=com.tiejiang.hollymusic&versionCode=10603'))
    expect(res.status).toBe(200)
    expect(res.headers.get('content-length')).toBe(String(CONTENT.length))
    const buf = Buffer.from(await res.arrayBuffer())
    expect(buf.length).toBe(0)
  })
})
