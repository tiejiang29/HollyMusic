/**
 * app/api/admin/app-releases/route.ts + [id]/route.ts 测试
 *
 * 管理端发布接口：
 * - 未登录 401 / 非管理员 403
 * - GET 列表（可按 package 过滤）
 * - POST multipart：字段透传 + 文件字节完整性 + 校验错误按 AppReleaseError.status 返回
 * - DELETE [id]：删除成功 / 非法 id 400 / 不存在 404
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'

type AuthMode = 'admin' | 'user' | 'unauth'
let authMode: AuthMode = 'admin'

class MockAuthError extends Error {
  statusCode = 401
  constructor(message = '未登录') { super(message); this.name = 'AuthError' }
}
class MockForbiddenError extends Error {
  statusCode = 403
  constructor(message = '权限不足') { super(message); this.name = 'ForbiddenError' }
}
vi.mock('@/lib/services/user-context', () => ({
  requireAdmin: vi.fn(async () => {
    if (authMode === 'unauth') throw new MockAuthError()
    if (authMode === 'user') throw new MockForbiddenError()
    return { username: 'admin' }
  }),
  AuthError: MockAuthError,
  ForbiddenError: MockForbiddenError,
}))

class MockAppReleaseError extends Error {
  status: number
  constructor(message: string, status = 400) {
    super(message)
    this.name = 'AppReleaseError'
    this.status = status
  }
}
const { listAppReleases, publishAppRelease, deleteAppRelease } = vi.hoisted(() => ({
  listAppReleases: vi.fn(),
  publishAppRelease: vi.fn(),
  deleteAppRelease: vi.fn(),
}))
vi.mock('@/lib/services/app-release', () => ({
  listAppReleases,
  publishAppRelease,
  deleteAppRelease,
  AppReleaseError: MockAppReleaseError,
  MAX_APK_BYTES: 200 * 1024 * 1024,
}))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }))

const { GET, POST } = await import('./route')
const { DELETE } = await import('./[id]/route')

function getReq(qs = '') {
  return new NextRequest(new URL(`http://localhost:3000/api/admin/app-releases${qs}`))
}

function postReq(fields: Record<string, string | File>) {
  const form = new FormData()
  for (const [k, v] of Object.entries(fields)) form.append(k, v as any)
  return new NextRequest(new URL('http://localhost:3000/api/admin/app-releases'), { method: 'POST', body: form })
}

function deleteReq(id: string) {
  return new NextRequest(new URL(`http://localhost:3000/api/admin/app-releases/${id}`), { method: 'DELETE' })
}

beforeEach(() => {
  authMode = 'admin'
  listAppReleases.mockReset()
  publishAppRelease.mockReset()
  deleteAppRelease.mockReset()
})

describe('GET /api/admin/app-releases', () => {
  it('未登录 401 / 非管理员 403', async () => {
    authMode = 'unauth'
    expect((await GET(getReq())).status).toBe(401)
    authMode = 'user'
    expect((await GET(getReq())).status).toBe(403)
  })

  it('管理员返回列表，支持 package 过滤', async () => {
    listAppReleases.mockResolvedValue([{ id: 1, packageName: 'com.tiejiang.hollymusic', versionCode: 10603 }])
    const res = await GET(getReq('?package=com.tiejiang.hollymusic'))
    const json = await res.json()
    expect(res.status).toBe(200)
    expect(listAppReleases).toHaveBeenCalledWith('com.tiejiang.hollymusic')
    expect(json.data.list).toHaveLength(1)
  })

  it('不带 package 时传 undefined（列出全部通道）', async () => {
    listAppReleases.mockResolvedValue([])
    await GET(getReq())
    expect(listAppReleases).toHaveBeenCalledWith(undefined)
  })
})

describe('POST /api/admin/app-releases', () => {
  it('未登录 401，不调用发布服务', async () => {
    authMode = 'unauth'
    const res = await POST(postReq({ packageName: 'com.a.b', versionCode: '1', versionName: '1.0' }))
    expect(res.status).toBe(401)
    expect(publishAppRelease).not.toHaveBeenCalled()
  })

  it('缺少 file → 400', async () => {
    const res = await POST(postReq({ packageName: 'com.a.b', versionCode: '1', versionName: '1.0' }))
    expect(res.status).toBe(400)
    expect(publishAppRelease).not.toHaveBeenCalled()
  })

  it('字段透传正确，文件字节原样交给发布服务', async () => {
    const bytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3])
    publishAppRelease.mockResolvedValue({ id: 5, packageName: 'com.tiejiang.hollymusic', versionCode: 10603, versionName: '1.6.3' })
    const res = await POST(postReq({
      packageName: 'com.tiejiang.hollymusic',
      versionCode: '10603',
      versionName: '1.6.3',
      changelog: '修复 A',
      force: 'true',
      file: new File([bytes], 'app-phone-debug.apk', { type: 'application/vnd.android.package-archive' }),
    }))
    expect(res.status).toBe(201)
    expect(publishAppRelease).toHaveBeenCalledTimes(1)
    const arg = publishAppRelease.mock.calls[0][0]
    expect(arg.packageName).toBe('com.tiejiang.hollymusic')
    expect(arg.versionCode).toBe(10603)
    expect(arg.versionName).toBe('1.6.3')
    expect(arg.changelog).toBe('修复 A')
    expect(arg.force).toBe(true)
    expect(Buffer.isBuffer(arg.data)).toBe(true)
    expect(Array.from(arg.data)).toEqual(Array.from(bytes))
  })

  it('force 缺省为 false', async () => {
    publishAppRelease.mockResolvedValue({ id: 5 })
    await POST(postReq({
      packageName: 'com.a.b', versionCode: '1', versionName: '1.0',
      file: new File([new Uint8Array([0x50, 0x4b, 0x03, 0x04])], 'a.apk'),
    }))
    expect(publishAppRelease.mock.calls[0][0].force).toBe(false)
  })

  it('发布服务抛 AppReleaseError → 按其 status 返回', async () => {
    publishAppRelease.mockRejectedValueOnce(new MockAppReleaseError('该包名已发布过 versionCode=1', 409))
    const res = await POST(postReq({
      packageName: 'com.a.b', versionCode: '1', versionName: '1.0',
      file: new File([new Uint8Array([0x50, 0x4b, 0x03, 0x04])], 'a.apk'),
    }))
    expect(res.status).toBe(409)
    const json = await res.json()
    expect(json.error.message).toContain('已发布过')
  })
})

describe('DELETE /api/admin/app-releases/[id]', () => {
  it('未登录 401 / 非管理员 403', async () => {
    authMode = 'unauth'
    expect((await DELETE(deleteReq('1'), { params: Promise.resolve({ id: '1' }) })).status).toBe(401)
    authMode = 'user'
    expect((await DELETE(deleteReq('1'), { params: Promise.resolve({ id: '1' }) })).status).toBe(403)
  })

  it('非法 id → 400', async () => {
    const res = await DELETE(deleteReq('abc'), { params: Promise.resolve({ id: 'abc' }) })
    expect(res.status).toBe(400)
    expect(deleteAppRelease).not.toHaveBeenCalled()
  })

  it('删除成功返回 deleted=true', async () => {
    deleteAppRelease.mockResolvedValue(true)
    const res = await DELETE(deleteReq('7'), { params: Promise.resolve({ id: '7' }) })
    const json = await res.json()
    expect(res.status).toBe(200)
    expect(deleteAppRelease).toHaveBeenCalledWith(7)
    expect(json.data).toEqual({ deleted: true })
  })

  it('记录不存在 → 404', async () => {
    deleteAppRelease.mockRejectedValue(new MockAppReleaseError('找不到该发布记录', 404))
    const res = await DELETE(deleteReq('99'), { params: Promise.resolve({ id: '99' }) })
    expect(res.status).toBe(404)
  })
})
