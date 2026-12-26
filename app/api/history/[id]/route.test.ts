import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'

class MockAuthError extends Error {
  statusCode = 401
  constructor(message = '未登录') {
    super(message)
    this.name = 'AuthError'
  }
}

const requireUser = vi.hoisted(() => vi.fn(async () => ({ id: 7, username: 'alice' })))
const removeHistoryEntry = vi.hoisted(() => vi.fn(async () => ({ deleted: 1 })))

vi.mock('@/lib/services/user-context', () => ({
  requireUser,
  AuthError: MockAuthError,
}))
vi.mock('@/lib/services/history-service', () => ({ removeHistoryEntry }))
vi.mock('@/lib/logger', () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))

const { DELETE } = await import('./route')

function request(id: string) {
  return DELETE(new NextRequest(`http://localhost/api/history/${encodeURIComponent(id)}`, { method: 'DELETE' }), {
    params: Promise.resolve({ id }),
  })
}

beforeEach(() => {
  requireUser.mockReset().mockResolvedValue({ id: 7, username: 'alice' })
  removeHistoryEntry.mockReset().mockResolvedValue({ deleted: 1 })
})

describe('DELETE /api/history/[id]', () => {
  it('删除当前用户的指定记录并返回 deleted 计数', async () => {
    const res = await request('42')
    expect(res.status).toBe(200)
    expect((await res.json()).data).toEqual({ deleted: 1 })
    expect(removeHistoryEntry).toHaveBeenCalledWith('alice', 42)
  })

  it('不存在或不属于该用户时返回 deleted: 0', async () => {
    removeHistoryEntry.mockResolvedValueOnce({ deleted: 0 })
    const res = await request('42')
    expect(res.status).toBe(200)
    expect((await res.json()).data).toEqual({ deleted: 0 })
  })

  it.each(['0', '-1', '1.5', 'abc', '1foo', '1e2', '9007199254740992'])('无效 ID %s 返回 400 且不查库', async id => {
    const res = await request(id)
    expect(res.status).toBe(400)
    expect(removeHistoryEntry).not.toHaveBeenCalled()
  })

  it('未登录返回 401', async () => {
    requireUser.mockRejectedValueOnce(new MockAuthError('未登录'))
    const res = await request('42')
    expect(res.status).toBe(401)
    expect(removeHistoryEntry).not.toHaveBeenCalled()
  })
})
