/**
 * app/api/app/update/route.ts 测试
 *
 * 公开接口：客户端带 applicationId + versionCode 询问是否有更新；
 * 服务端按包名通道返回最新一条，versionCode 更大才算有更新。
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

const { getLatestRelease, toReleaseView } = vi.hoisted(() => ({
  getLatestRelease: vi.fn(),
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
}))
vi.mock('@/lib/services/app-release', () => ({ getLatestRelease, toReleaseView }))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }))

const { GET } = await import('./route')

function req(qs: string) {
  return new NextRequest(new URL(`http://localhost:3000/api/app/update${qs}`))
}

beforeEach(() => {
  getLatestRelease.mockReset()
})

describe('GET /api/app/update', () => {
  it('缺 package → 400', async () => {
    const res = await GET(req('?versionCode=10602'))
    expect(res.status).toBe(400)
    expect(getLatestRelease).not.toHaveBeenCalled()
  })

  it('该包名通道没有发布过 → upToDate=true, latest=null', async () => {
    getLatestRelease.mockResolvedValue(null)
    const res = await GET(req('?package=com.luna.music&versionCode=10602'))
    const json = await res.json()
    expect(res.status).toBe(200)
    expect(json.data).toMatchObject({ packageName: 'com.luna.music', currentVersionCode: 10602, upToDate: true, latest: null })
  })

  it('服务端有更新版本 → upToDate=false 并带 latest', async () => {
    getLatestRelease.mockResolvedValue({
      id: 1, packageName: 'com.tiejiang.hollymusic', versionCode: 10603, versionName: '1.6.3',
      changelog: '修复', force: true,
    })
    const res = await GET(req('?package=com.tiejiang.hollymusic&versionCode=10602'))
    const json = await res.json()
    expect(json.data.upToDate).toBe(false)
    expect(json.data.latest).toMatchObject({
      versionCode: 10603, versionName: '1.6.3', changelog: '修复', force: true,
      url: '/api/app/download?package=com.tiejiang.hollymusic&versionCode=10603',
    })
    expect(getLatestRelease).toHaveBeenCalledWith('com.tiejiang.hollymusic')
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
