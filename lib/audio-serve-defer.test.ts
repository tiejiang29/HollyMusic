/**
 * lib/audio-serve.ts 延迟落盘（defer）相关单测：
 * - streamDeferred：miss 时只透传，不写磁盘、不写 AudioCache 表，支持 Range/HEAD
 * - cacheInBackground：达标后后台下载落盘并触发 onCached；已缓存/进行中不重复回源
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import fsp from 'fs/promises'
import os from 'os'
import path from 'path'

vi.mock('@/lib/db', () => ({
  prisma: {
    audioCache: {
      findUnique: vi.fn(async () => null),
      upsert: vi.fn(async () => ({})),
      update: vi.fn(async () => ({})),
      delete: vi.fn(async () => ({})),
      deleteMany: vi.fn(async () => ({ count: 0 })),
      findMany: vi.fn(async () => []),
      aggregate: vi.fn(async () => ({ _sum: { size: 0 } })),
      count: vi.fn(async () => 0),
    },
  },
}))

vi.mock('@/lib/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}))

const { checkTrialAudioMock } = vi.hoisted(() => ({
  checkTrialAudioMock: vi.fn(async () => ({ trial: false, actualSec: null as number | null })),
}))
vi.mock('@/lib/server/audio-integrity', async () => {
  const actual = await vi.importActual<typeof import('@/lib/server/audio-integrity')>(
    '@/lib/server/audio-integrity'
  )
  return {
    checkTrialAudio: checkTrialAudioMock,
    judgePayloadLength: actual.judgePayloadLength,
    estimateDurationFromHead: actual.estimateDurationFromHead,
  }
})

const { audioServe, _resetAudioServeConfigForTest } = await import('@/lib/audio-serve')
const { prisma } = await import('@/lib/db')
const { sourceHealth } = await import('@/lib/server/source-health')
const { resetFingerprintsForTest } = await import('@/lib/server/audio-fingerprint')

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

let cacheDir = ''
let dirSeq = 0
let originalFetch: typeof globalThis.fetch

function makeChunks(total: number, chunkCount: number): Buffer[] {
  const per = Math.ceil(total / chunkCount)
  const chunks: Buffer[] = []
  let remaining = total
  let seed = 11
  while (remaining > 0) {
    const n = Math.min(per, remaining)
    const buf = Buffer.alloc(n)
    for (let i = 0; i < n; i++) {
      seed = (seed * 1103515245 + 12345) % 2147483648
      buf[i] = seed % 256
    }
    chunks.push(buf)
    remaining -= n
  }
  if (chunks.length > 0 && total >= 10) {
    Buffer.from('ID3\x03\x00\x00\x00\x00\x00\x00', 'latin1').copy(chunks[0], 0)
  }
  return chunks
}

function mockSlowUpstream(chunks: Buffer[], delayMs: number) {
  const total = chunks.reduce((s, c) => s + c.length, 0)
  const spy = vi.fn(async () => {
    const body = new ReadableStream<Uint8Array>({
      async start(controller) {
        for (const c of chunks) {
          await sleep(delayMs)
          controller.enqueue(new Uint8Array(c))
        }
        controller.close()
      },
    })
    return new Response(body, {
      status: 200,
      headers: { 'content-type': 'audio/mpeg', 'content-length': String(total) },
    })
  })
  globalThis.fetch = spy as unknown as typeof fetch
  return { spy, total, expected: Buffer.concat(chunks) }
}

const resolver = async () => 'https://example.com/song.mp3'

beforeEach(async () => {
  cacheDir = path.join(os.tmpdir(), `audio-serve-defer-${Date.now()}-${dirSeq++}`)
  process.env.AUDIO_CACHE_DIR = cacheDir
  _resetAudioServeConfigForTest()
  sourceHealth.reset()
  resetFingerprintsForTest()
  checkTrialAudioMock.mockReset()
  checkTrialAudioMock.mockResolvedValue({ trial: false, actualSec: null })
  await fsp.mkdir(cacheDir, { recursive: true })
  vi.mocked(prisma.audioCache.findUnique).mockImplementation(async () => null)
  vi.mocked(prisma.audioCache.upsert).mockClear()
})

afterEach(async () => {
  globalThis.fetch = originalFetch
  delete process.env.AUDIO_CACHE_DIR
  await fsp.rm(cacheDir, { recursive: true, force: true }).catch(() => {})
  vi.restoreAllMocks()
})

describe('AudioServe.streamDeferred() 透传不落盘', () => {
  it('无 Range → 200 完整字节，且不写盘/不写 AudioCache', async () => {
    const { expected } = mockSlowUpstream(makeChunks(40_000, 4), 5)
    const res = await audioServe.streamDeferred({
      cacheKey: 'kw:1:320k',
      upstreamUrlResolver: resolver,
      rangeHeader: null,
      isHead: false,
      intervalSec: 180,
    })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-length')).toBe(String(expected.length))
    expect(res.headers.get('cache-control')).toBe('no-store')
    const body = Buffer.from(await res.arrayBuffer())
    expect(body.equals(expected)).toBe(true)
    expect(prisma.audioCache.upsert).not.toHaveBeenCalled()
    const files = await fsp.readdir(cacheDir, { recursive: true })
    expect(files.filter(f => String(f).includes('.'))).toEqual([])
  })

  it('Range: bytes=100-199 → 206 精确区间字节', async () => {
    const { expected } = mockSlowUpstream(makeChunks(40_000, 4), 5)
    const res = await audioServe.streamDeferred({
      cacheKey: 'kw:2:320k',
      upstreamUrlResolver: resolver,
      rangeHeader: 'bytes=100-199',
      isHead: false,
      intervalSec: 180,
    })
    expect(res.status).toBe(206)
    expect(res.headers.get('content-range')).toBe(`bytes 100-199/${expected.length}`)
    const body = Buffer.from(await res.arrayBuffer())
    expect(body.equals(expected.subarray(100, 200))).toBe(true)
  })

  it('HEAD → 200 带完整头，不带 body', async () => {
    const { total } = mockSlowUpstream(makeChunks(40_000, 4), 5)
    const res = await audioServe.streamDeferred({
      cacheKey: 'kw:3:320k',
      upstreamUrlResolver: resolver,
      rangeHeader: null,
      isHead: true,
      intervalSec: 180,
    })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-length')).toBe(String(total))
    expect((await res.arrayBuffer()).byteLength).toBe(0)
  })

  it('非零起点 Range 续传钉住原上游：不重新解析、不换源拼接', async () => {
    const a = Buffer.concat(makeChunks(40_000, 4))
    const bChunks = makeChunks(40_000, 4)
    // 第二份文件把 50..249 字节改掉，确保与第一份明显不同（且仍保留 ID3 头）
    bChunks[0].fill(0xaa, 50, 250)
    const b = Buffer.concat(bChunks)
    const fetchSpy = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      const buf = url.includes('lane-a') ? a : b
      return new Response(new Uint8Array(buf), {
        status: 200,
        headers: { 'content-type': 'audio/mpeg', 'content-length': String(buf.length) },
      })
    })
    globalThis.fetch = fetchSpy as unknown as typeof fetch
    let calls = 0
    const resolver = async () => (++calls === 1 ? 'https://example.com/lane-a' : 'https://example.com/lane-b')

    const first = await audioServe.streamDeferred({
      cacheKey: 'kw:pin-1:320k',
      upstreamUrlResolver: resolver,
      rangeHeader: null,
      isHead: false,
      intervalSec: 180,
    })
    expect(first.status).toBe(200)
    expect(Buffer.from(await first.arrayBuffer()).equals(a)).toBe(true)
    expect(calls).toBe(1)

    // 续传：Range 起点 > 0，必须还是 lane-a 的字节，且不再调用 resolver
    const second = await audioServe.streamDeferred({
      cacheKey: 'kw:pin-1:320k',
      upstreamUrlResolver: resolver,
      rangeHeader: 'bytes=100-199',
      isHead: false,
      intervalSec: 180,
    })
    expect(second.status).toBe(206)
    expect(second.headers.get('content-range')).toBe('bytes 100-199/40000')
    const body = Buffer.from(await second.arrayBuffer())
    expect(body.equals(a.subarray(100, 200))).toBe(true)
    expect(body.equals(b.subarray(100, 200))).toBe(false)
    expect(calls).toBe(1)
    expect(fetchSpy.mock.calls.every(c => String(c[0]).includes('lane-a'))).toBe(true)
  })

  it('钉住的上游失效且是续传 → 503，不换源把两份字节拼起来', async () => {
    const a = Buffer.concat(makeChunks(40_000, 4))
    const bChunks = makeChunks(40_000, 4)
    bChunks[0].fill(0xaa, 50, 250)
    const b = Buffer.concat(bChunks)
    let laneADead = false
    const fetchSpy = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('lane-a')) {
        if (laneADead) throw new Error('socket hang up')
        return new Response(new Uint8Array(a), {
          status: 200,
          headers: { 'content-type': 'audio/mpeg', 'content-length': String(a.length) },
        })
      }
      return new Response(new Uint8Array(b), {
        status: 200,
        headers: { 'content-type': 'audio/mpeg', 'content-length': String(b.length) },
      })
    })
    globalThis.fetch = fetchSpy as unknown as typeof fetch
    let calls = 0
    const resolver = async () => (++calls === 1 ? 'https://example.com/lane-a' : 'https://example.com/lane-b')

    const first = await audioServe.streamDeferred({
      cacheKey: 'kw:pin-2:320k',
      upstreamUrlResolver: resolver,
      rangeHeader: null,
      isHead: false,
      intervalSec: 180,
    })
    expect(first.status).toBe(200)
    await first.arrayBuffer()

    laneADead = true
    const second = await audioServe.streamDeferred({
      cacheKey: 'kw:pin-2:320k',
      upstreamUrlResolver: resolver,
      rangeHeader: 'bytes=20000-',
      isHead: false,
      intervalSec: 180,
    })
    expect(second.status).toBe(503)
    // 没有去解析 lane-b
    expect(calls).toBe(1)
    expect(fetchSpy.mock.calls.some(c => String(c[0]).includes('lane-b'))).toBe(false)

    // 同一 Range 重试仍然拒绝（不趁钉住已失效去换源拼接）
    const third = await audioServe.streamDeferred({
      cacheKey: 'kw:pin-2:320k',
      upstreamUrlResolver: resolver,
      rangeHeader: 'bytes=20000-',
      isHead: false,
      intervalSec: 180,
    })
    expect(third.status).toBe(503)
    expect(calls).toBe(1)

    // 从头重取（无 Range）才允许重新解析换源，新流从 0 开始是自洽的
    const restart = await audioServe.streamDeferred({
      cacheKey: 'kw:pin-2:320k',
      upstreamUrlResolver: resolver,
      rangeHeader: null,
      isHead: false,
      intervalSec: 180,
    })
    expect(restart.status).toBe(200)
    expect(Buffer.from(await restart.arrayBuffer()).equals(b)).toBe(true)
    expect(calls).toBe(2)
  })

  it('上游中途断流 → 同一上游原地续流，响应不断、字节完整', async () => {
    const chunks = makeChunks(200_000, 20)
    const expected = Buffer.concat(chunks)
    let call = 0
    const fetchSpy = vi.fn(async () => {
      call++
      const failing = call === 1
      let idx = 0
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (idx >= chunks.length) {
            controller.close()
            return
          }
          // 第一次请求：先给 4 块（openUpstream 预读 32KiB 用掉）再多给 2 块后断流
          if (failing && idx === 6) {
            controller.error(new Error('socket hang up'))
            return
          }
          controller.enqueue(new Uint8Array(chunks[idx++]))
        },
      })
      return new Response(body, {
        status: 200,
        headers: { 'content-type': 'audio/mpeg', 'content-length': String(expected.length) },
      })
    })
    globalThis.fetch = fetchSpy as unknown as typeof fetch

    const res = await audioServe.streamDeferred({
      cacheKey: 'kw:resume-1:320k',
      upstreamUrlResolver: async () => 'https://example.com/stable-lane',
      rangeHeader: null,
      isHead: false,
      intervalSec: 180,
    })
    expect(res.status).toBe(200)
    const body = Buffer.from(await res.arrayBuffer())
    expect(body.length).toBe(expected.length)
    expect(body.equals(expected)).toBe(true)
    expect(call).toBeGreaterThanOrEqual(2)
    expect(fetchSpy.mock.calls.every(c => String(c[0]).includes('stable-lane'))).toBe(true)
  })
})

describe('AudioServe.cacheInBackground() 达标后台落盘', () => {
  it('启动后台下载 → 完成后写 AudioCache 并触发 onCached', async () => {
    const { total } = mockSlowUpstream(makeChunks(30_000, 3), 5)
    const onCached = vi.fn(async () => {})
    const action = await audioServe.cacheInBackground({
      cacheKey: 'kw:4:320k',
      upstreamUrlResolver: resolver,
      intervalSec: 180,
      onCached,
    })
    expect(action).toBe('started')
    for (let i = 0; i < 50 && !onCached.mock.calls.length; i++) await sleep(20)
    expect(prisma.audioCache.upsert).toHaveBeenCalledTimes(1)
    const arg = vi.mocked(prisma.audioCache.upsert).mock.calls[0][0] as { create: { size: number } }
    expect(arg.create.size).toBe(total)
    expect(onCached).toHaveBeenCalledTimes(1)
  })

  it('已缓存 → 返回 cached，不触发上游', async () => {
    const rel = 'ab/cached.mp3'
    await fsp.mkdir(path.join(cacheDir, 'ab'), { recursive: true })
    await fsp.writeFile(path.join(cacheDir, rel), Buffer.from('x'))
    vi.mocked(prisma.audioCache.findUnique).mockResolvedValueOnce({
      id: 1, cacheKey: 'kw:5:320k', filePath: rel, size: 1, contentType: 'audio/mpeg', lastAccessAt: new Date(),
    } as never)
    const spy = vi.fn()
    globalThis.fetch = spy as unknown as typeof fetch
    const action = await audioServe.cacheInBackground({
      cacheKey: 'kw:5:320k',
      upstreamUrlResolver: resolver,
      intervalSec: 180,
    })
    expect(action).toBe('cached')
    expect(spy).not.toHaveBeenCalled()
  })
})
