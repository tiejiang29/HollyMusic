/**
 * app/api/audio/feedback/route.ts 集成测试
 *
 * 覆盖：鉴权、参数校验、skipped 无副作用、qualified 必须匹配最近播放历史、
 * 音乐库已满足时不再下载、否则触发后台落盘。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'

const authState = vi.hoisted(() => {
  class AuthError extends Error {}
  return { mode: 'ok' as 'ok' | 'unauth', AuthError }
})
vi.mock('@/lib/services/user-context', () => ({
  requireUser: vi.fn(async () => {
    if (authState.mode === 'unauth') throw new authState.AuthError('未登录')
    return { id: 1, username: 'tester' }
  }),
  AuthError: authState.AuthError,
}))

const historyRow = vi.hoisted(() => ({ value: null as { playedAt: Date } | null }))
vi.mock('@/lib/db', () => ({
  prisma: {
    playHistory: {
      findUnique: vi.fn(async () => historyRow.value),
    },
  },
  resolveMusicInfoById: vi.fn(async (uid: string) => {
    if (uid === 'not-found') return null
    return {
      source: 'kw',
      songmid: '196030664',
      name: '测试歌曲',
      singer: '测试歌手',
      interval: '03:00',
      types: [{ type: '320k', size: '10MB' }],
      _types: { '320k': { size: '10MB' } },
    }
  }),
  getStorageSongmidForMusicInfo: vi.fn((mi: { songmid: string }) => mi.songmid),
}))

const libState = vi.hoisted(() => ({ row: null as null | { quality: string } }))
vi.mock('@/lib/services/music-library', () => ({
  findLibrarySong: vi.fn(async () => libState.row),
  shouldServeLibraryFile: vi.fn((row: { quality: string }, q: string) => row.quality === q),
  ingestFromCache: vi.fn(async () => ({ status: 'ingested' })),
}))

vi.mock('@/lib/services/lyrics', () => ({ cacheNativeLyricForMusic: vi.fn(async () => {}) }))

const cacheAction = vi.hoisted(() => ({ value: 'started' as 'started' | 'cached' | 'inflight' }))
vi.mock('@/lib/audio-serve', () => ({
  audioServe: {
    cacheInBackground: vi.fn(async () => cacheAction.value),
  },
}))

vi.mock('@/lib/server/audio-upstream-options', () => ({
  buildAudioUpstreamOptions: vi.fn(async () => ({
    upstreamUrlResolver: async () => 'https://example.com/a.mp3',
    intervalSec: 180,
    minDeclaredBytes: null,
    onBadLanes: async () => {},
  })),
}))

const { POST } = await import('./route')
const { audioServe } = await import('@/lib/audio-serve')
const { ingestFromCache } = await import('@/lib/services/music-library')

function makeReq(body: Record<string, unknown>): NextRequest {
  return new NextRequest('http://localhost:3000/api/audio/feedback', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

describe('POST /api/audio/feedback', () => {
  beforeEach(() => {
    authState.mode = 'ok'
    historyRow.value = { playedAt: new Date() }
    libState.row = null
    cacheAction.value = 'started'
    vi.mocked(audioServe.cacheInBackground).mockClear()
    vi.mocked(ingestFromCache).mockClear()
  })

  it('缺 uid → 400', async () => {
    const res = await POST(makeReq({ event: 'qualified' }))
    expect(res.status).toBe(400)
  })

  it('非法 event / 音质 → 400', async () => {
    expect((await POST(makeReq({ uid: 'kw-196030664', event: 'nope' }))).status).toBe(400)
    expect((await POST(makeReq({ uid: 'kw-196030664', quality: '999k', event: 'qualified' }))).status).toBe(400)
  })

  it('歌曲不存在 → 404', async () => {
    const res = await POST(makeReq({ uid: 'not-found', event: 'qualified' }))
    expect(res.status).toBe(404)
  })

  it('skipped → 200 且不触发下载', async () => {
    const res = await POST(makeReq({ uid: 'kw-196030664', quality: '320k', event: 'skipped', playedMs: 5000 }))
    expect(res.status).toBe(200)
    expect(audioServe.cacheInBackground).not.toHaveBeenCalled()
  })

  it('qualified 但无最近播放历史 → 403', async () => {
    historyRow.value = null
    const res = await POST(makeReq({ uid: 'kw-196030664', quality: '320k', event: 'qualified' }))
    expect(res.status).toBe(403)
    expect(audioServe.cacheInBackground).not.toHaveBeenCalled()
  })

  it('qualified 但历史超过 30 分钟 → 403', async () => {
    historyRow.value = { playedAt: new Date(Date.now() - 31 * 60_000) }
    const res = await POST(makeReq({ uid: 'kw-196030664', quality: '320k', event: 'qualified' }))
    expect(res.status).toBe(403)
  })

  it('音乐库已有满足请求档的正本 → 200 cached，不再下载', async () => {
    libState.row = { quality: '320k' }
    const res = await POST(makeReq({ uid: 'kw-196030664', quality: '320k', event: 'qualified' }))
    expect(res.status).toBe(200)
    const json = await res.json()
    expect(json.data.action).toBe('cached')
    expect(audioServe.cacheInBackground).not.toHaveBeenCalled()
  })

  it('qualified → 触发后台落盘并带 onCached（歌词 + 入库）', async () => {
    const res = await POST(makeReq({ uid: 'kw-196030664', quality: '320k', event: 'qualified' }))
    expect(res.status).toBe(200)
    const json = await res.json()
    expect(json.data.action).toBe('started')
    expect(audioServe.cacheInBackground).toHaveBeenCalledTimes(1)
    const arg = vi.mocked(audioServe.cacheInBackground).mock.calls[0][0] as { cacheKey: string; onCached?: () => Promise<void> }
    expect(arg.cacheKey).toBe('kw:196030664:320k')
    await arg.onCached?.()
    expect(ingestFromCache).toHaveBeenCalledWith('kw:196030664:320k', expect.anything(), '320k')
  })

  it('未登录 → 401', async () => {
    authState.mode = 'unauth'
    const res = await POST(makeReq({ uid: 'kw-196030664', quality: '320k', event: 'qualified' }))
    expect(res.status).toBe(401)
  })
})
