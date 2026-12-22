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
