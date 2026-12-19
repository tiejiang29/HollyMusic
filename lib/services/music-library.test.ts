/**
 * lib/services/music-library.ts 单元测试
 *
 * 覆盖「容器嗅探入库门槛」（3a）：
 * - 字节无法证明是已知音频容器（高熵垃圾，如实测中的「随机数据被误存为 mp3」）
 *   → 拒绝入库，文件留在缓存（仍可播放，LRU 自然淘汰）
 * - 合法容器（ID3 头）→ 正常入库登记
 *
 * 不用「music-metadata 时长探测失败」当门槛：ADTS AAC 等容器改由首块帧头估算，
 * 仍然解不出时才保持原有放过策略。
 *
 * 注意：getAudioServeConfig/getLibraryConfig 是模块级缓存，所以 env 必须在
 * import 之前设置好，且整个文件共用同一套临时目录。
 */

import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest'
import fsp from 'fs/promises'
import os from 'os'
import path from 'path'

vi.mock('@/lib/db', () => ({
  prisma: {
    audioCache: {
      findUnique: vi.fn(async () => null),
      upsert: vi.fn(async () => ({})),
      delete: vi.fn(async () => ({})),
    },
    librarySong: {
      findUnique: vi.fn(async () => null),
      findFirst: vi.fn(async () => null),
      findMany: vi.fn(async () => []),
      create: vi.fn(async () => ({})),
      delete: vi.fn(async () => ({})),
      update: vi.fn(async () => ({})),
      aggregate: vi.fn(async () => ({ _sum: { fileSize: 0 } })),
    },
    musicInfo: {
      findMany: vi.fn(async () => []),
    },
  },
  getStorageSongmidForMusicInfo: vi.fn((mi: { songmid: string }) => mi.songmid),
  backfillMeasuredDuration: vi.fn(async () => true),
}))

vi.mock('@/lib/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}))

// 真实时长解析器会在合成字节上读出野值（'fLaC' + 填充会被当成 STREAMINFO），
// 让「±4s 视为同一录音」的判定不可控。固定成"探不出来"，与生产里 302 个可播文件
// 中 116 个探不出时长的那批同形，此时入库回落到 interval。
vi.mock('@/lib/server/audio-integrity', async importOriginal => {
  const actual = await importOriginal<typeof import('@/lib/server/audio-integrity')>()
  return { ...actual, parseDurationFromFile: vi.fn(async () => null) }
})

// env 必须先于服务模块 import（配置单例在首次调用时固化）
const tmpRoot = path.join(os.tmpdir(), `music-library-test-${Date.now()}-${process.pid}`)
const cacheDir = path.join(tmpRoot, 'cache')
const libraryDir = path.join(tmpRoot, 'library')
process.env.AUDIO_CACHE_DIR = cacheDir
process.env.AUDIO_LIBRARY_DIR = libraryDir

const { ingestFromCache, findLibrarySong, serveFromLibrary } = await import('@/lib/services/music-library')
const { prisma, backfillMeasuredDuration } = await import('@/lib/db')
const { parseDurationFromFile } = await import('@/lib/server/audio-integrity')

const musicInfo = {
  source: 'kw',
  songmid: 'sm-test',
  name: '测试歌',
  singer: '测试歌手',
  albumName: '测试专辑',
  interval: '03:45',
} as never

/** 高熵垃圾字节（无控制字符特征、非文本开头 → unverified） */
function garbageBuffer(n: number): Buffer {
  const buf = Buffer.alloc(n)
  let seed = 7
  for (let i = 0; i < n; i++) {
    seed = (seed * 1103515245 + 12345) % 2147483648
    buf[i] = seed % 256
  }
  return buf
}

function adtsPayload(frames: number, frameLength = 139): Buffer {
  const frame = Buffer.alloc(frameLength, 0)
  frame[0] = 0xff
  frame[1] = 0xf1
  frame[2] = (2 << 6) | (4 << 2)
  frame[3] = ((frameLength >> 11) & 0x03) << 6
  frame[4] = (frameLength >> 3) & 0xff
  frame[5] = (frameLength & 0x07) << 5
  if (frameLength >= 24) {
    frame[20] = 0xff; frame[21] = 0xfb; frame[22] = 0x90; frame[23] = 0x00
  }
  return Buffer.concat(Array.from({ length: frames }, () => Buffer.from(frame)))
}

beforeAll(async () => {
  await fsp.mkdir(cacheDir, { recursive: true })
  await fsp.mkdir(libraryDir, { recursive: true })
})

afterAll(async () => {
  await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => {})
  delete process.env.AUDIO_CACHE_DIR
  delete process.env.AUDIO_LIBRARY_DIR
})

beforeEach(() => {
  vi.mocked(prisma.librarySong.findMany).mockImplementation(async () => [])
  vi.mocked(prisma.musicInfo.findMany).mockImplementation(async () => [])
  vi.mocked(prisma.librarySong.aggregate).mockImplementation(
    async () => ({ _sum: { fileSize: 0 } }) as never
  )
})

afterEach(async () => {
  // 清空两个目录内容（保留根目录，配置缓存的路径仍然有效）
  for (const dir of [cacheDir, libraryDir]) {
    for (const e of await fsp.readdir(dir).catch(() => [])) {
      await fsp.rm(path.join(dir, e), { recursive: true, force: true })
    }
  }
  vi.restoreAllMocks()
})

/** 在缓存目录放置一个已完成文件并让 audioCache.findUnique 命中 */
async function stageCacheFile(rel: string, content: Buffer, contentType: string) {
  const abs = path.join(cacheDir, rel)
  await fsp.mkdir(path.dirname(abs), { recursive: true })
  await fsp.writeFile(abs, content)
  vi.mocked(prisma.audioCache.findUnique).mockImplementation(
    async () =>
      ({ cacheKey: 'kw:sm-test:320k', filePath: rel, size: content.length, contentType }) as never
  )
  return abs
}

describe('ingestFromCache 容器嗅探入库门槛', () => {
  it('未知容器的垃圾文件 → 拒绝入库，文件保留在缓存', async () => {
    const content = garbageBuffer(64 * 1024)
    const cacheAbs = await stageCacheFile('ab/cdef0123.mp3', content, 'audio/mpeg')

    const result = await ingestFromCache('kw:sm-test:320k', musicInfo, '320k')

    expect(result.status).toBe('skip-error')
    expect(result.message).toContain('容器校验未通过')
    // 不写登记行，文件仍在缓存目录（可继续当缓存播放，LRU 自然淘汰）
    expect(prisma.librarySong.create).not.toHaveBeenCalled()
    await expect(fsp.stat(cacheAbs)).resolves.toBeTruthy()
  })

  it('HTML 假地址文件（若历史缓存残留）→ 同样拒绝入库', async () => {
    const content = Buffer.concat([
      Buffer.from('<!DOCTYPE html><html><body>404</body></html>'),
      Buffer.alloc(1024, 0x20),
    ])
    await stageCacheFile('ab/cdef4567.mp3', content, 'audio/mpeg')

    const result = await ingestFromCache('kw:sm-test:320k', musicInfo, '320k')

    expect(result.status).toBe('skip-error')
    expect(result.message).toContain('容器校验未通过')
    expect(prisma.librarySong.create).not.toHaveBeenCalled()
  })

  it('ADTS AAC 广告：首块帧头算出短时长 ⇒ 拒绝永久入库', async () => {
    const content = adtsPayload(551)
    const cacheAbs = await stageCacheFile('ab/aacad001.mp3', content, 'audio/x-aac')

    const result = await ingestFromCache('kw:sm-test:320k', musicInfo, '320k')

    expect(result.status).toBe('skip-error')
    expect(result.message).toContain('长度校验未通过')
    expect(prisma.librarySong.create).not.toHaveBeenCalled()
    await expect(fsp.stat(cacheAbs)).resolves.toBeTruthy()
  })

  it('合法容器（ID3 头）→ 正常入库登记', async () => {
    const content = Buffer.concat([Buffer.from('ID3\x03\x00'), Buffer.alloc(3_600_000, 0x42)])
    await stageCacheFile('ab/cdef89ab.mp3', content, 'audio/mpeg')

    const result = await ingestFromCache('kw:sm-test:320k', musicInfo, '320k')

    expect(result.status).toBe('ingested')
    expect(prisma.librarySong.create).toHaveBeenCalledTimes(1)
    const arg = vi.mocked(prisma.librarySong.create).mock.calls[0][0] as {
      data: { name: string; singer: string; quality: string; fileSize: number }
    }
    expect(arg.data.name).toBe('测试歌')
    expect(arg.data.quality).toBe('320k')
    expect(arg.data.fileSize).toBe(content.length)
  })

  it('缓存文件已丢失（DB 记录悬空）→ skip-error，不写登记行', async () => {
    const content = Buffer.concat([Buffer.from('ID3\x03\x00'), Buffer.alloc(64 * 1024, 0x42)])
    const abs = await stageCacheFile('ab/cdefdead.mp3', content, 'audio/mpeg')
    await fsp.unlink(abs) // 模拟磁盘文件丢失（DB 记录仍在）

    const result = await ingestFromCache('kw:sm-test:320k', musicInfo, '320k')

    expect(result.status).toBe('skip-error')
    expect(prisma.librarySong.create).not.toHaveBeenCalled()
  })

  it('FLAC 字节 + 记录里谎报的 audio/mpeg → 入库扩展名按容器走 .flac', async () => {
    // 复现全库实测缺陷：源把 FLAC 字节配 audio/mpeg 头返回，缓存文件名与 AudioCache
    // 行都被定成 .mp3，入库若照抄记录就得到一个名叫 .mp3 的 FLAC 正本（115/228 例）
    const content = Buffer.concat([
      Buffer.from('fLaC\x00\x00\x00"'),
      Buffer.alloc(3_600_000, 0x11),
    ])
    await stageCacheFile('cd/flac0001.mp3', content, 'audio/mpeg')

    const result = await ingestFromCache('kw:sm-test:320k', musicInfo, '320k')

    expect(result.status).toBe('ingested')
    const arg = vi.mocked(prisma.librarySong.create).mock.calls[0][0] as unknown as {
      data: { filePath: string; quality: string }
    }
    expect(arg.data.filePath).toMatch(/\.flac$/)
    // 记账不高于请求档：字节是真 flac，但这次请求的是 320k，就按 320k 记
    expect(arg.data.quality).toBe('320k')
  })
})

/**
 * 2026-12-04 线上清洗时查到的写侧病根：酷我榜单把广告段登记成正本
 * （76,766 字节、interval 谎报 350s = 1.75kbps），一次污染曲库行，后续每次播放都被
 * "试听片段" 闸门拒绝（11-30 那天 153 次）。容器嗅探认得出 ID3 头，所以拦不住；
 * 这一档用「字节撑不撑得起声明时长」补上。
 */
describe('ingestFromCache 字节/时长一致性闸门', () => {
  const adMusicInfo = { ...musicInfo, songmid: 'sm-ad', interval: '05:50' } as never

  it('探不出时长且 76KB 撑不起 350s → 拒绝入库（不写登记行）', async () => {
    const content = Buffer.concat([Buffer.from('ID3\x03\x00'), Buffer.alloc(76_766 - 4, 0x42)])
    await stageCacheFile('ab/ad000001.mp3', content, 'audio/mpeg')

    const result = await ingestFromCache('kw:sm-ad:320k', adMusicInfo, '320k')

    expect(result.status).toBe('skip-error')
    expect(result.message).toContain('字节与声明时长不符')
    expect(prisma.librarySong.create).not.toHaveBeenCalled()
  })

  it('正对照：同样探不出时长但字节量级正常 → 照常入库（闸门不是无差别拒绝）', async () => {
    // 350s @ 320kbps ≈ 14MB，落在合理区间；测试目录只写 14MB 合成字节
    const content = Buffer.concat([Buffer.from('ID3\x03\x00'), Buffer.alloc(14_000_000, 0x42)])
    await stageCacheFile('ab/ad000002.mp3', content, 'audio/mpeg')

    const result = await ingestFromCache('kw:sm-ad:320k', adMusicInfo, '320k')

    expect(result.status).toBe('ingested')
    expect(prisma.librarySong.create).toHaveBeenCalledTimes(1)
  })
})

/**
 * 2026-11-19 生产普查出的病：514 行 quality='flac' 里只有 447 行字节真是 FLAC，
 * 其余 67 行是 ID3/mp3、Ogg Vorbis（《晚秋》2.0MB/212s = 80kbps）和一份认不出容器的。
 * 病根是入库照抄"请求了哪档"，而去重那步是「库内已有同档或更高就放弃」——
 * 一份冒充无损的有损文件会永久挡住后来的真 flac，且库优先于在线源、没有自愈路径。
 */
describe('ingestFromCache 记账档位以字节为准', () => {
  it('请求 flac、字节是 80kbps 的 Ogg → 记 128k（不再冒充无损）', async () => {
    // 2_250_000 字节 / 225s（musicInfo.interval=03:45）= 80kbps，与《晚秋》同量级
    const content = Buffer.concat([Buffer.from('OggS\x00\x02'), Buffer.alloc(2_250_000, 0x20)])
    await stageCacheFile('ab/ogg00001.ogg', content, 'audio/ogg')

    const result = await ingestFromCache('kw:sm-test:320k', musicInfo, 'flac')

    expect(result.status).toBe('ingested')
    const arg = vi.mocked(prisma.librarySong.create).mock.calls[0][0] as unknown as {
      data: { quality: string; filePath: string }
    }
    expect(arg.data.quality).toBe('128k')
    expect(arg.data.filePath).toMatch(/\.ogg$/)
  })

  it('有损档之间不改判：请求 320k 拿到 80kbps 的 Ogg 仍记 320k（病例只在无损那一档）', async () => {
    const content = Buffer.concat([Buffer.from('OggS\x00\x02'), Buffer.alloc(2_250_000, 0x20)])
    await stageCacheFile('ab/ogg00002.ogg', content, 'audio/ogg')

    const result = await ingestFromCache('kw:sm-test:320k', musicInfo, '320k')

    expect(result.status).toBe('ingested')
    const arg = vi.mocked(prisma.librarySong.create).mock.calls[0][0] as unknown as {
      data: { quality: string }
    }
    expect(arg.data.quality).toBe('320k')
  })

  it('库里已记成 128k 的那份不再挡路：后来的真 flac 字节照常入库并替换旧行', async () => {
    vi.mocked(prisma.librarySong.findMany).mockImplementation(async () => [
      { id: 7, quality: '128k', durationSec: 225.0, filePath: '/somewhere/old.ogg' } as never
    ])
    const content = Buffer.concat([
      Buffer.from('fLaC\x00\x00\x00"'),
      Buffer.alloc(1024 * 1024, 0x11),
    ])
    await stageCacheFile('ab/flac0002.flac', content, 'audio/flac')

    const result = await ingestFromCache('kw:sm-test:320k', musicInfo, 'flac')

    expect(result.status).toBe('ingested')
    expect(vi.mocked(prisma.librarySong.create).mock.calls[0][0]).toHaveProperty(['data', 'quality'], 'flac')
    // 被替换的旧行与旧文件一起清掉，否则那 2MB 垃圾还占着配额
    expect(prisma.librarySong.delete).toHaveBeenCalledWith({ where: { id: 7 } })
  })

  it('替换旧音质时旧文件先改名退场（不直接 unlink），旧路径立即让位', async () => {
    const oldDir = path.join(libraryDir, '旧歌手', '旧专辑')
    await fsp.mkdir(oldDir, { recursive: true })
    const oldPath = path.join(oldDir, '旧歌手 - 测试歌.ogg')
    await fsp.writeFile(oldPath, Buffer.from('OggS\x00\x02old-bytes', 'latin1'))
    vi.mocked(prisma.librarySong.findMany).mockImplementation(async () => [
      { id: 7, quality: '128k', durationSec: 225.0, filePath: oldPath } as never
    ])
    const content = Buffer.concat([
      Buffer.from('fLaC\x00\x00\x00"'),
      Buffer.alloc(1024 * 1024, 0x11),
    ])
    await stageCacheFile('ab/flac0003.flac', content, 'audio/flac')

    const result = await ingestFromCache('kw:sm-test:320k', musicInfo, 'flac')

    expect(result.status).toBe('ingested')
    // 旧路径立刻不可见（新读者不会误读旧文件）
    await expect(fsp.stat(oldPath)).rejects.toThrow()
    // 但文件不是直接删掉的：改名成 .old-<时间戳> 留在原位，宽限期后才 unlink（给在途读句柄留时间）
    const siblings = await fsp.readdir(oldDir)
    expect(siblings.some(n => n.startsWith('旧歌手 - 测试歌.ogg.old-'))).toBe(true)
  })
})

describe('serveFromLibrary ETag / If-Range 续传校验', () => {
  const content = Buffer.concat([
    Buffer.from('fLaC\x00\x00\x00"', 'latin1'),
    Buffer.alloc(64, 0x22),
  ])

  async function stageLibrarySong() {
    const abs = path.join(libraryDir, '测试歌手', '测试专辑', '测试歌手 - 测试歌.flac')
    await fsp.mkdir(path.dirname(abs), { recursive: true })
    await fsp.writeFile(abs, content)
    vi.mocked(prisma.librarySong.findFirst).mockImplementation(
      async () => ({ id: 1, uid: 'kw-sm-test', quality: 'flac', filePath: abs, durationSec: 225 }) as never
    )
    return abs
  }

  it('库内文件响应带强 ETag；If-Range 与之一致 → 206 分片', async () => {
    const abs = await stageLibrarySong()
    const stat = await fsp.stat(abs)

    const full = await serveFromLibrary(musicInfo, 'flac', null, false)
    expect(full?.status).toBe(200)
    const etag = full!.headers.get('etag')
    expect(etag).toMatch(/^"[0-9a-f]+-[0-9a-f]+"$/)
    expect(Buffer.from(await full!.arrayBuffer()).equals(content)).toBe(true)

    const part = await serveFromLibrary(musicInfo, 'flac', 'bytes=4-7', false, etag)
    expect(part?.status).toBe(206)
    expect(part!.headers.get('content-range')).toBe(`bytes 4-7/${stat.size}`)
    expect(Buffer.from(await part!.arrayBuffer()).equals(content.subarray(4, 8))).toBe(true)
  })

  it('If-Range 对不上（库内文件已被替换）→ 忽略 Range、整段 200 重发', async () => {
    await stageLibrarySong()

    const resp = await serveFromLibrary(musicInfo, 'flac', 'bytes=4-7', false, '"stale-1"')

    expect(resp?.status).toBe(200)
    expect(resp!.headers.get('content-range')).toBeNull()
    expect(resp!.headers.get('content-length')).toBe(String(content.length))
    expect(Buffer.from(await resp!.arrayBuffer()).equals(content)).toBe(true)
  })
})

describe('findLibrarySong 跨平台共识背书（请求行时长是脏值时不再白回源）', () => {
  // 外层 beforeEach 只换实现不清计数，本块要断言"没查过"，所以自己清一次
  beforeEach(() => {
    vi.mocked(prisma.musicInfo.findMany).mockClear()
    vi.mocked(prisma.librarySong.findMany).mockClear()
    vi.mocked(prisma.librarySong.findFirst).mockClear()
  })

  // 生产病例 2026-11-30：kw 侧《美人鱼》报 354s，tx/wy/kg/mg 与库内 FLAC 一致 254s，
  // 结果 ±4s 判据把库内正本否掉，联网后 153 个候选又全被判成"疑似试听片段"。
  const row = (filePath: string, durationSec: number, uid = 'tx-002ASCKm3ROw7t') =>
    ({ id: 1, uid, dedupeKey: '美人鱼|林俊杰', quality: 'flac', durationSec, filePath }) as never

  async function stageLibraryFile(rel: string): Promise<string> {
    const abs = path.join(libraryDir, rel)
    await fsp.mkdir(path.dirname(abs), { recursive: true })
    await fsp.writeFile(abs, Buffer.from('fLaC placeholder'))
    return abs
  }

  it('请求时长脏、≥2 个平台的声明与库内文件吻合 → 服务库内正本', async () => {
    const abs = await stageLibraryFile('林俊杰/第二天堂/美人鱼.flac')
    vi.mocked(prisma.librarySong.findMany).mockImplementation(async () => [row(abs, 254.0)])
    vi.mocked(prisma.musicInfo.findMany).mockImplementation(async () => [
      { source: 'tx', durationSeconds: 254 } as never,
      { source: 'wy', durationSeconds: 254 } as never,
      { source: 'kg', durationSeconds: 254 } as never,
      { source: 'mg', durationSeconds: 254 } as never,
    ])

    const hit = await findLibrarySong({
      source: 'kw', songmid: '93151', name: '美人鱼', singer: '林俊杰', interval: '354',
    } as never)

    expect(hit?.filePath).toBe(abs)
  })

  it('只有一个平台吻合 → 不背书（单点脏值不该换掉整条本地优先）', async () => {
    const abs = await stageLibraryFile('林俊杰/第二天堂/美人鱼.flac')
    vi.mocked(prisma.librarySong.findMany).mockImplementation(async () => [row(abs, 254.0)])
    vi.mocked(prisma.musicInfo.findMany).mockImplementation(async () => [
      { source: 'tx', durationSeconds: 254 } as never,
    ])

    const hit = await findLibrarySong({
      source: 'kw', songmid: '93151', name: '美人鱼', singer: '林俊杰', interval: '354',
    } as never)

    expect(hit).toBeNull()
  })

  it('平台之间自相吻合但与库内文件差 34s → 库内确是另一版录音，仍不服务', async () => {
    const abs = await stageLibraryFile('林俊杰/第二天堂/美人鱼.flac')
    vi.mocked(prisma.librarySong.findMany).mockImplementation(async () => [row(abs, 254.0)])
    vi.mocked(prisma.musicInfo.findMany).mockImplementation(async () => [
      { source: 'tx', durationSeconds: 220 } as never,
      { source: 'wy', durationSeconds: 220 } as never,
    ])

    const hit = await findLibrarySong({
      source: 'kw', songmid: '93151', name: '美人鱼', singer: '林俊杰', interval: '354',
    } as never)

    expect(hit).toBeNull()
  })

  it('同一平台的多个副本只算一票', async () => {
    const abs = await stageLibraryFile('林俊杰/第二天堂/美人鱼.flac')
    vi.mocked(prisma.librarySong.findMany).mockImplementation(async () => [row(abs, 254.0)])
    vi.mocked(prisma.musicInfo.findMany).mockImplementation(async () => [
      { source: 'kg', durationSeconds: 254 } as never,
      { source: 'kg', durationSeconds: 254 } as never,
      { source: 'kg', durationSeconds: 254 } as never,
    ])

    const hit = await findLibrarySong({
      source: 'kw', songmid: '93151', name: '美人鱼', singer: '林俊杰', interval: '354',
    } as never)

    expect(hit).toBeNull()
  })

  it('请求时长本来就吻合时不触发对照查询（不给热路径加读）', async () => {
    const abs = await stageLibraryFile('林俊杰/第二天堂/美人鱼.flac')
    vi.mocked(prisma.librarySong.findMany).mockImplementation(async () => [row(abs, 254.0)])

    const hit = await findLibrarySong({
      source: 'kw', songmid: '93151', name: '美人鱼', singer: '林俊杰', interval: '4:14',
    } as never)

    expect(hit?.filePath).toBe(abs)
    expect(prisma.musicInfo.findMany).not.toHaveBeenCalled()
  })

  it('interval 为空（353 归一后的新形态）同样能靠共识命中', async () => {
    const abs = await stageLibraryFile('林俊杰/第二天堂/美人鱼.flac')
    vi.mocked(prisma.librarySong.findMany).mockImplementation(async () => [row(abs, 254.0)])
    vi.mocked(prisma.musicInfo.findMany).mockImplementation(async () => [
      { source: 'tx', durationSeconds: 254 } as never,
      { source: 'wy', durationSeconds: 254 } as never,
    ])

    const hit = await findLibrarySong({
      source: 'kw', songmid: '93151', name: '美人鱼', singer: '林俊杰', interval: '',
    } as never)

    expect(hit?.filePath).toBe(abs)
  })

  it('歌名/歌手缺失 ⇒ identity 退化成 "|…" ⇒ 不做对照', async () => {
    const abs = await stageLibraryFile('未知/未知.mp3')
    vi.mocked(prisma.librarySong.findMany).mockImplementation(async () => [
      { id: 2, uid: 'kw-1', dedupeKey: '|未知歌手', quality: '128k', durationSec: 254, filePath: abs } as never
    ])

    const hit = await findLibrarySong({
      source: 'kw', songmid: '1', name: '', singer: '', interval: '999',
    } as never)

    expect(hit).toBeNull()
    expect(prisma.musicInfo.findMany).not.toHaveBeenCalled()
  })

  it('uid 精确命中优先，不看时长', async () => {
    const abs = await stageLibraryFile('林俊杰/第二天堂/美人鱼.flac')
    vi.mocked(prisma.librarySong.findFirst).mockImplementationOnce(
      async () => ({ id: 9, uid: 'kw-93151', durationSec: 1, filePath: abs }) as never
    )

    const hit = await findLibrarySong({
      source: 'kw', songmid: '93151', name: '美人鱼', singer: '林俊杰', interval: '354',
    } as never)

    expect(hit?.filePath).toBe(abs)
    expect(prisma.librarySong.findMany).not.toHaveBeenCalled()
  })
})

describe('ingestFromCache 把文件头实测时长回填 MusicInfo', () => {
  beforeEach(() => {
    vi.mocked(backfillMeasuredDuration).mockClear()
    vi.mocked(parseDurationFromFile).mockResolvedValue(null)
  })

  it('探得出时长 ⇒ 用探到的秒数回填（键用存储 songmid，kg 会是 hash）', async () => {
    const content = Buffer.concat([Buffer.from('fLaC\x00\x00\x00"'), Buffer.alloc(1024 * 1024, 0x11)])
    await stageCacheFile('ab/flac-bf.flac', content, 'audio/flac')
    vi.mocked(parseDurationFromFile).mockResolvedValueOnce(254)

    const result = await ingestFromCache('kw:sm-test:flac', musicInfo, 'flac')

    expect(result.status).toBe('ingested')
    expect(backfillMeasuredDuration).toHaveBeenCalledWith('kw', 'sm-test', 254)
  })

  it('探不出时长 ⇒ 不回填（不能拿上游那个可疑 interval 冒充实测值）', async () => {
    const content = Buffer.concat([Buffer.from('fLaC\x00\x00\x00"'), Buffer.alloc(1024 * 1024, 0x11)])
    await stageCacheFile('ab/flac-nb.flac', content, 'audio/flac')

    const result = await ingestFromCache('kw:sm-test:flac', musicInfo, 'flac')

    expect(result.status).toBe('ingested')
    expect(backfillMeasuredDuration).not.toHaveBeenCalled()
  })

  it('回填失败不影响入库本身', async () => {
    const content = Buffer.concat([Buffer.from('fLaC\x00\x00\x00"'), Buffer.alloc(1024 * 1024, 0x11)])
    await stageCacheFile('ab/flac-err.flac', content, 'audio/flac')
    vi.mocked(parseDurationFromFile).mockResolvedValueOnce(254)
    vi.mocked(backfillMeasuredDuration).mockRejectedValueOnce(new Error('db busy'))

    const result = await ingestFromCache('kw:sm-test:flac', musicInfo, 'flac')

    expect(result.status).toBe('ingested')
  })
})
