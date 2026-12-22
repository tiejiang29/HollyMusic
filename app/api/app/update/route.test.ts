/**
 * app/api/app/update/route.ts 测试
 *
 * 公开接口：客户端带 applicationId + versionCode 询问是否有更新；
 * 服务端按包名通道返回最新一条，versionCode 更大才算有更新。
 * 防护相关：包名校验、按 IP 限速、下发的下载 url 带签名、Cache-Control。
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'

interface FakeRelease {
  id: number
  packageName: string
  versionCode: number
  versionName: string
  changelog?: string
  force?: boolean
}

const {
  getLatestRelease,
  getLatestReleaseCached,
  toReleaseView,
  buildSignedDownloadUrl,
  checkUpdateRate,
  clientIpKey,
} = vi.hoisted(() => ({
  getLatestRelease: vi.fn(),
  getLatestReleaseCached: vi.fn(),
  toReleaseView: vi.fn((r: FakeRelease) => ({
    id: r.id,
    packageName: r.packageName,
    versionCode: r.versionCode,
    versionName: r.versionName,
    fileName: `${r.packageName}-${r.versionCode}.apk`,
    fileSize: 123,
    sha256: 'abc',
    changelog: r.changelog ?? '',
    force: !!r.force,
    createdAt: '2026-12-19T00:00:00.000Z',
    url: `/api/app/download?package=${encodeURIComponent(r.packageName)}&versionCode=${r.versionCode}`,
  })),
  buildSignedDownloadUrl: vi.fn(
    (p: string, v: number) =>
      `/api/app/download?package=${encodeURIComponent(p)}&versionCode=${v}&exp=9999999999&sig=${'a'.repeat(64)}`,
  ),
  checkUpdateRate: vi.fn(() => ({ allowed: true, retryAfterSec: 0 })),
  clientIpKey: vi.fn(() => '1.2.3.4'),
}))
vi.mock('@/lib/services/app-release', () => ({
  getLatestRelease,
  getLatestReleaseCached,
  toReleaseView,
  isValidPackageName: (p: string) => /^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z][a-zA-Z0-9_]*)+$/.test(p),
}))
vi.mock('@/lib/server/app-release-guard', () => ({
  buildSignedDownloadUrl,
  checkUpdateRate,
  clientIpKey,
}))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }))

const { GET } = await import('./route')

function req(qs: string) {
  return new NextRequest(new URL(`http://localhost:3000/api/app/update${qs}`))
}

beforeEach(() => {
  getLatestRelease.mockReset()
  getLatestReleaseCached.mockReset()
  getLatestReleaseCached.mockImplementation((p: string) => getLatestRelease(p))
  buildSignedDownloadUrl.mockClear()
  checkUpdateRate.mockReset()
  checkUpdateRate.mockReturnValue({ allowed: true, retryAfterSec: 0 })
  clientIpKey.mockReset()
  clientIpKey.mockReturnValue('1.2.3.4')
})

describe('GET /api/app/update', () => {
  it('缺 package → 400', async () => {
    const res = await GET(req('?versionCode=10602'))
    expect(res.status).toBe(400)
    expect(getLatestReleaseCached).not.toHaveBeenCalled()
  })

  it('package 格式不合法 → 400，不查库', async () => {
    const res = await GET(req('?package=not-a-package&versionCode=10602'))
    expect(res.status).toBe(400)
    expect(getLatestReleaseCached).not.toHaveBeenCalled()
  })

  it('超过 IP 限速 → 429 + Retry-After', async () => {
    checkUpdateRate.mockReturnValue({ allowed: false, retryAfterSec: 42 })
    const res = await GET(req('?package=com.luna.music&versionCode=10602'))
    expect(res.status).toBe(429)
    expect(res.headers.get('retry-after')).toBe('42')
    expect(getLatestReleaseCached).not.toHaveBeenCalled()
  })

  it('该包名通道没有发布过 → upToDate=true, latest=null', async () => {
    getLatestRelease.mockResolvedValue(null)
    const res = await GET(req('?package=com.luna.music&versionCode=10602'))
    const json = await res.json()
    expect(res.status).toBe(200)
    expect(json.data).toMatchObject({ packageName: 'com.luna.music', currentVersionCode: 10602, upToDate: true, latest: null })
    expect(res.headers.get('cache-control')).toBe('public, max-age=30')
  })

  it('服务端有更新版本 → upToDate=false 并带 latest（下载 url 为签名链接）', async () => {
    getLatestRelease.mockResolvedValue({
      id: 1, packageName: 'com.tiejiang.hollymusic', versionCode: 10603, versionName: '1.6.3',
      changelog: '修复', force: true,
    })
    const res = await GET(req('?package=com.tiejiang.hollymusic&versionCode=10602'))
    const json = await res.json()
    expect(json.data.upToDate).toBe(false)
    expect(json.data.latest).toMatchObject({
      versionCode: 10603, versionName: '1.6.3', changelog: '修复', force: true,
      url: `/api/app/download?package=com.tiejiang.hollymusic&versionCode=10603&exp=9999999999&sig=${'a'.repeat(64)}`,
    })
    expect(buildSignedDownloadUrl).toHaveBeenCalledWith('com.tiejiang.hollymusic', 10603)
    expect(getLatestReleaseCached).toHaveBeenCalledWith('com.tiejiang.hollymusic')
    expect(clientIpKey).toHaveBeenCalled()
  })

  it('当前已是最新（versionCode 相等或更高）→ upToDate=true', async () => {
    getLatestRelease.mockResolvedValue({
      id: 1, packageName: 'com.tiejiang.hollymusic', versionCode: 10603, versionName: '1.6.3',
    })
    const same = await (await GET(req('?package=com.tiejiang.hollymusic&versionCode=10603'))).json()
    expect(same.data.upToDate).toBe(true)
    const newer = await (await GET(req('?package=com.tiejiang.hollymusic&versionCode=10604'))).json()
    expect(newer.data.upToDate).toBe(true)
  })

  it('未传 versionCode 按 0 处理（旧客户端不传也视为有新版）', async () => {
    getLatestRelease.mockResolvedValue({
      id: 1, packageName: 'com.tiejiang.hollymusic', versionCode: 10603, versionName: '1.6.3',
    })
    const json = await (await GET(req('?package=com.tiejiang.hollymusic'))).json()
    expect(json.data.currentVersionCode).toBe(0)
    expect(json.data.upToDate).toBe(false)
  })

  it('非法 versionCode 字符串按 0 处理，不 500', async () => {
    getLatestRelease.mockResolvedValue(null)
    const res = await GET(req('?package=com.a.b&versionCode=abc'))
    const json = await res.json()
    expect(res.status).toBe(200)
    expect(json.data.currentVersionCode).toBe(0)
  })
})
