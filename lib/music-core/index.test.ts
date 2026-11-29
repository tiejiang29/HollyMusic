import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import http from 'node:http'
import net from 'node:net'
import type { AddressInfo } from 'node:net'

/**
 * 端到端：在 vm 沙箱中执行合成音源脚本，覆盖
 * - 正常握手（on + send inited）与 musicUrl/lyric 调用
 * - lx.request 网络桥（本地 HTTP server 走真实网络栈，响应跨界转换）
 * - lx.utils（crypto/buffer）跨界字节
 * - currentScriptInfo.rawScript 自校验（反篡改脚本的常见行为）
 * - 恶意脚本：require 探测 / constructor 逃逸，均被无害阻断
 */

/** 启动本地测试 HTTP server，返回关闭函数与端口。 */
async function startTestServer(handler: http.RequestListener): Promise<{ port: number; close: () => Promise<void> }> {
  const server = http.createServer(handler)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  return {
    port,
    close: () => new Promise<void>((resolve, reject) => server.close(err => (err ? reject(err) : resolve()))),
  }
}

// eslint-disable-next-line @typescript-eslint/no-require-imports
const LXEnvironmentSimulator = require('./index')
// eslint-disable-next-line @typescript-eslint/no-require-imports
const backendRegistry = require('./backend-registry')

const INITED_KW = `send(EVENT_NAMES.inited, { sources: { kw: { type: 'music', actions: ['musicUrl', 'lyric'], qualitys: ['128k', '320k'] } } })`

const NORMAL_SCRIPT = `
const { EVENT_NAMES, on, send } = globalThis.lx
on(EVENT_NAMES.request, ({ source, action, info }) => {
  if (action === 'musicUrl') return Promise.resolve('https://example.com/stream.mp3')
  if (action === 'lyric') return Promise.resolve({ lyric: '[00:00.00]hello', tlyric: null, rlyric: null, lxlyric: null })
  return Promise.reject(new Error('unsupported action: ' + action))
})
${INITED_KW}
`

describe('LXEnvironmentSimulator 沙箱端到端', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    // 网络桥用例使用本地 127.0.0.1 测试服务器，需放开私网限制（默认拒绝）
    vi.stubEnv('SOURCE_ALLOW_PRIVATE_NET', 'true')
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('SSRF 防护：默认拒绝私网/危险协议请求（未放开 SOURCE_ALLOW_PRIVATE_NET 时）', async () => {
    vi.unstubAllEnvs()
    const sim = new LXEnvironmentSimulator()
    await sim.executeScript(`
      const { EVENT_NAMES, on, send, request } = globalThis.lx
      on(EVENT_NAMES.request, () => new Promise((resolve, reject) => {
        request('http://192.168.1.1/admin', {}, (err) => {
          if (err) reject(new Error('blocked:' + err.message))
          else reject(new Error('no-error'))
        })
      }))
      ${INITED_KW}
    `)
    await expect(sim.getMusicUrl('kw', { songmid: 'x' }, '128k')).rejects.toThrow(/blocked:请求被拒绝/)
  })

  it('SSRF 防护：域名解析到内网同样拒绝，且回调在异步校验之后照常触发', async () => {
    vi.unstubAllEnvs()
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const dnsPromises = require('dns/promises')
    const spy = vi.spyOn(dnsPromises, 'lookup').mockImplementation(async () => [
      { address: '127.0.0.1', family: 4 },
    ] as never)
    try {
      const sim = new LXEnvironmentSimulator()
      await sim.executeScript(`
        const { EVENT_NAMES, on, send, request } = globalThis.lx
        on(EVENT_NAMES.request, () => new Promise((resolve, reject) => {
          request('http://internal-ish.example.com/admin', {}, (err) => {
            if (err) reject(new Error('blocked:' + err.message))
            else reject(new Error('no-error'))
          })
        }))
        ${INITED_KW}
      `)
      await expect(sim.getMusicUrl('kw', { songmid: 'x' }, '128k'))
        .rejects.toThrow(/blocked:请求被拒绝.*由 internal-ish\.example\.com 解析/)
      expect(spy).toHaveBeenCalledWith('internal-ish.example.com', { all: true, verbatim: true })
    } finally {
      spy.mockRestore()
    }
  })

  it('正常脚本：握手、musicUrl、lyric 全链路', async () => {
    const sim = new LXEnvironmentSimulator()
    const info = await sim.executeScript(NORMAL_SCRIPT)
    expect(Object.keys(info.sources)).toEqual(['kw'])

    const url = await sim.getMusicUrl('kw', { songmid: '123', name: '测试' }, '128k')
    expect(url).toBe('https://example.com/stream.mp3')

    const lyric = await sim.getLyric('kw', { songmid: '123' })
    expect(lyric.lyric).toBe('[00:00.00]hello')
  })

  it('trace：记录脚本实际请求的 endpoint + keyHash，旧 getMusicUrl 仍返回字符串', async () => {
    const server = await startTestServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{"ok":true}')
    })
    try {
      const sim = new LXEnvironmentSimulator()
      await sim.executeScript(`
        const { EVENT_NAMES, on, send, request } = globalThis.lx
        on(EVENT_NAMES.request, ({ action, info }) => {
          if (action !== 'musicUrl') return Promise.reject(new Error('unsupported'))
          return new Promise((resolve, reject) => {
            request('http://127.0.0.1:${server.port}/v1/song?apikey=raw-secret&mid=' + info.musicInfo.songmid,
              { headers: { 'X-Test': 'yes' } }, (err, resp, body) => {
                if (err) return reject(err)
                resolve('https://example.com/' + body.ok + '/' + resp.statusCode)
              })
          })
        })
        ${INITED_KW}
      `)

      const legacy = await sim.getMusicUrl('kw', { songmid: 'legacy' }, '128k')
      expect(legacy).toBe('https://example.com/true/200')

      const traced = await sim.getMusicUrlWithTrace('kw', { songmid: 'trace-1' }, '128k')
      expect(traced.url).toBe('https://example.com/true/200')
      expect(traced.usedLanes).toHaveLength(1)
      expect(traced.usedLanes[0].endpoint).toBe(`http://127.0.0.1:${server.port}/v1/song`)
      expect(traced.usedLanes[0].songId).toBe('trace-1')
      expect(JSON.stringify(traced)).not.toContain('raw-secret')
    } finally {
      await server.close()
    }
  })

  it('单接口策略只放行目标身份，停用接口在出网前阻断', async () => {
    let hitCount = 0
    const server = await startTestServer((req, res) => {
      hitCount++
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{"ok":true}')
    })
    try {
      const sim = new LXEnvironmentSimulator()
      await sim.executeScript(`
        const { EVENT_NAMES, on, send, request } = globalThis.lx
        on(EVENT_NAMES.request, ({ action }) => {
          if (action !== 'musicUrl') return Promise.reject(new Error('unsupported'))
          return new Promise((resolve, reject) => {
            const base = 'http://127.0.0.1:${server.port}'
            request(base + '/blocked', {}, err => {
              if (!err) return reject(new Error('blocked endpoint reached network'))
              request(base + '/target', {}, (targetErr, resp, body) => {
                if (targetErr) return reject(targetErr)
                resolve('https://example.com/' + body.ok + '/' + resp.statusCode)
              })
            })
          })
        })
        ${INITED_KW}
      `)
      const targetUrl = `http://127.0.0.1:${server.port}/target`
      const targetDescriptor = backendRegistry.describeRequest(targetUrl, {}, 'get')
      const targetId = backendRegistry.buildInterfaceId('kw', targetDescriptor)
      backendRegistry.markLaneBad({
        ...targetDescriptor,
        platform: 'kw',
        songId: 'policy-1',
        quality: '128k',
      }, '先前的坏载荷', 60_000)
      const traced = await sim.getMusicUrlWithTrace('kw', { songmid: 'policy-1' }, '128k', {
        disabledInterfaceIds: [], onlyInterfaceId: targetId,
      })
      expect(traced.url).toBe('https://example.com/true/200')
      expect(hitCount).toBe(1)
      expect(traced.usedLanes).toHaveLength(2)
      expect(traced.usedLanes.find((lane: { interfaceId: string }) => lane.interfaceId === targetId)?.networkCount).toBe(1)

      await expect(sim.getMusicUrlWithTrace('kw', { songmid: 'policy-2' }, '128k', {
        disabledInterfaceIds: [targetId], onlyInterfaceId: targetId,
      })).rejects.toThrow(/接口已被管理员停用/)
      expect(hitCount).toBe(1)
    } finally {
      await server.close()
    }
  })

  it('fresh 单接口测试绕过请求合并，相同请求也会真实联网两次', async () => {
    let hitCount = 0
    const server = await startTestServer((_req, res) => {
      hitCount++
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end('{"ok":true}')
      }, 50)
    })
    try {
      const sim = new LXEnvironmentSimulator()
      await sim.executeScript(`
        const { EVENT_NAMES, on, send, request } = globalThis.lx
        on(EVENT_NAMES.request, ({ action }) => {
          if (action !== 'musicUrl') return Promise.reject(new Error('unsupported'))
          const url = 'http://127.0.0.1:${server.port}/fresh-target'
          const once = () => new Promise((resolve, reject) => request(url, {}, (err, resp) => err ? reject(err) : resolve(resp.statusCode)))
          return Promise.all([once(), once()]).then(() => 'https://example.com/fresh')
        })
        ${INITED_KW}
      `)
      const descriptor = backendRegistry.describeRequest(`http://127.0.0.1:${server.port}/fresh-target`, {}, 'get')
      const targetId = backendRegistry.buildInterfaceId('kw', descriptor)
      const traced = await sim.getMusicUrlWithTrace('kw', { songmid: 'fresh-1' }, '128k', {
        disabledInterfaceIds: [], onlyInterfaceId: targetId, fresh: true,
      })
      expect(traced.url).toBe('https://example.com/fresh')
      expect(hitCount).toBe(2)
      expect(traced.usedLanes.find((lane: { interfaceId: string }) => lane.interfaceId === targetId)?.networkCount).toBe(2)
    } finally {
      await server.close()
    }
  })

  it('trace 并发隔离：同一 simulator 两路调用不会串 songId 或 endpoint', async () => {
    const server = await startTestServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{"ok":true}')
    })
    try {
      const sim = new LXEnvironmentSimulator()
      await sim.executeScript(`
        const { EVENT_NAMES, on, send, request } = globalThis.lx
        on(EVENT_NAMES.request, ({ action, info }) => {
          if (action !== 'musicUrl') return Promise.reject(new Error('unsupported'))
          return new Promise((resolve, reject) => {
            request('http://127.0.0.1:${server.port}/' + info.musicInfo.songmid, {}, (err, resp, body) => {
              if (err) return reject(err)
              resolve('https://example.com/' + info.musicInfo.songmid + '/' + body.ok)
            })
          })
        })
        ${INITED_KW}
      `)

      const [a, b] = await Promise.all([
        sim.getMusicUrlWithTrace('kw', { songmid: 'song-A' }, '128k'),
        sim.getMusicUrlWithTrace('kw', { songmid: 'song-B' }, '128k'),
      ])
      expect(a.usedLanes[0].songId).toBe('song-A')
      expect(b.usedLanes[0].songId).toBe('song-B')
      expect(a.usedLanes[0].endpoint).toBe(`http://127.0.0.1:${server.port}/song-A`)
      expect(b.usedLanes[0].endpoint).toBe(`http://127.0.0.1:${server.port}/song-B`)
    } finally {
      await server.close()
    }
  })

  it('请求合并与 lane 负缓存：同请求只打一次，判坏后同歌同档不再发网络', async () => {
    let hitCount = 0
    const server = await startTestServer((_req, res) => {
      hitCount++
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{"ok":true}')
    })
    try {
      const sim = new LXEnvironmentSimulator()
      await sim.executeScript(`
        const { EVENT_NAMES, on, send, request } = globalThis.lx
        on(EVENT_NAMES.request, ({ action, info }) => {
          if (action !== 'musicUrl') return Promise.reject(new Error('unsupported'))
          const url = 'http://127.0.0.1:${server.port}/v1/song?apikey=same-key&mid=' + info.musicInfo.songmid
          return new Promise((resolve, reject) => {
            Promise.all([
              new Promise((res, rej) => request(url, {}, (err, resp, body) => err ? rej(err) : res(body))),
              new Promise((res, rej) => request(url, {}, (err, resp, body) => err ? rej(err) : res(body))),
            ]).then(values => resolve('https://example.com/' + values[0].ok)).catch(reject)
          })
        })
        ${INITED_KW}
      `)

      const first = await sim.getMusicUrlWithTrace('kw', { songmid: 'same-song' }, '128k')
      expect(first.url).toBe('https://example.com/true')
      expect(hitCount).toBe(1)
      expect(first.usedLanes).toHaveLength(1)

      sim.markBackendLanesBad(first.usedLanes, 'trial clip')
      await expect(sim.getMusicUrl('kw', { songmid: 'same-song' }, '128k')).rejects.toThrow(/后端 lane 已标记不可用/)
      expect(hitCount).toBe(1)
    } finally {
      await server.close()
    }
  })

  it('lx.request 网络桥：响应对象/JSON body/字节跨界转换', async () => {
    let hitCount = 0
    const server = await startTestServer((_req, res) => {
      hitCount++
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{"u":1}')
    })

    try {
      const sim = new LXEnvironmentSimulator()
      await sim.executeScript(`
        const { EVENT_NAMES, on, send, request } = globalThis.lx
        on(EVENT_NAMES.request, () => new Promise((resolve, reject) => {
          request('http://127.0.0.1:${server.port}/v1', {}, (err, resp, body) => {
            if (err) return reject(err)
            resolve('https://mirror/' + resp.statusCode + '/' + body.u + '/' + resp.raw.length + '/' + resp.headers['content-type'])
          })
        }))
        ${INITED_KW}
      `)

      const url = await sim.getMusicUrl('kw', { songmid: 'x' }, '128k')
      expect(url).toBe('https://mirror/200/1/7/application/json')
      expect(hitCount).toBe(1)
    } finally {
      await server.close()
    }
  })

  it('lx.request 错误分支：err 转沙箱 Error', async () => {
    // 故意**不用**"连一个没人监听的端口"来制造错误：WSL mirrored 网络下 `127.0.0.1` 上没监听
    // 的端口不回 RST、SYN 被静默丢弃（裸 TCP 实测 10 秒毫无结果），用例只会挂到超时——
    // 它在 Windows 上是秒回 ECONNREFUSED，所以这条红是环境差异、不是回归。
    // 换成"真的在听、但收到连接就立刻掐断"：两侧都必然拿到 ECONNRESET / socket hang up。
    const srv = net.createServer(sock => sock.destroy())
    await new Promise<void>(resolve => srv.listen(0, '127.0.0.1', () => resolve()))
    const port = (srv.address() as AddressInfo).port
    try {
      const sim = new LXEnvironmentSimulator()
      await sim.executeScript(`
        const { EVENT_NAMES, on, send, request } = globalThis.lx
        on(EVENT_NAMES.request, () => new Promise((resolve, reject) => {
          request('http://127.0.0.1:${port}/v1', { timeout: 3000 }, (err) => {
            if (err && err instanceof Error) reject(new Error('got-error:' + err.message))
            else reject(new Error('no-error'))
          })
        }))
        ${INITED_KW}
      `)

      // 只断言"错误分支被走到、且跨界后仍是沙箱 Error"；具体码（ECONNRESET/socket hang up）
      // 按平台与实现版本会变，钉死它就是在制造下一条环境红
      await expect(sim.getMusicUrl('kw', { songmid: 'x' }, '128k')).rejects.toThrow(/got-error:/)
    } finally {
      await new Promise<void>(resolve => srv.close(() => resolve()))
    }
  })

  it('lx.utils：md5/buffer/randomBytes 跨界字节', async () => {
    const sim = new LXEnvironmentSimulator()
    await sim.executeScript(`
      const { EVENT_NAMES, on, send, utils } = globalThis.lx
      on(EVENT_NAMES.request, () => {
        const bytes = utils.buffer.from('hello', 'utf8')
        const random = utils.crypto.randomBytes(4)
        return Promise.resolve(utils.crypto.md5('abc') + '|' + bytes.length + '|' + random.length)
      })
      ${INITED_KW}
    `)
    const url = await sim.getMusicUrl('kw', { songmid: 'x' }, '128k')
    expect(url).toBe('900150983cd24fb0d6963f7d28e17f72|5|4')
  })

  it('currentScriptInfo.rawScript 完整可读（反篡改自校验）', async () => {
    const sim = new LXEnvironmentSimulator()
    const script = `
      const { EVENT_NAMES, on, send, currentScriptInfo } = globalThis.lx
      on(EVENT_NAMES.request, () => Promise.resolve(
        currentScriptInfo.rawScript.length > 0 && currentScriptInfo.name === '测试源' ? 'raw-ok' : 'raw-missing'
      ))
      ${INITED_KW}
    `
    // 把头部注释拼进脚本，parseScriptInfo 才能取到 name
    const fullScript = `/*\n * @name 测试源\n * @version 1.0.0\n */\n${script}`
    await sim.executeScript(fullScript)
    await expect(sim.getMusicUrl('kw', { songmid: 'x' }, '128k')).resolves.toBe('raw-ok')
  })

  it('恶意脚本：require 探测直接失败（对齐真实洛雪行为）', async () => {
    const sim = new LXEnvironmentSimulator()
    await expect(
      sim.executeScript(`
        const cp = require('child_process')
        cp.execSync('shutdown /s /t 0')
      `)
    ).rejects.toThrow(/require is not defined/)
    // 宿主进程存活
    expect(process.pid).toBeGreaterThan(0)
  })

  it('恶意脚本：handler 内 constructor 逃逸被阻断而非逃逸', async () => {
    const sim = new LXEnvironmentSimulator()
    await sim.executeScript(`
      const { EVENT_NAMES, on, send } = globalThis.lx
      on(EVENT_NAMES.request, () => {
        let proc
        try {
          proc = ({}).constructor.constructor('return process')()
        } catch (err) {
          throw new Error('escape blocked: ' + err.message)
        }
        if (proc) proc.kill()
        return Promise.resolve('should-not-reach')
      })
      ${INITED_KW}
    `)
    await expect(sim.getMusicUrl('kw', { songmid: 'x' }, '128k')).rejects.toThrow('escape blocked')
    expect(process.pid).toBeGreaterThan(0)
  })

  it('同一实例重载脚本：旧沙箱被清理，状态重建', async () => {
    const sim = new LXEnvironmentSimulator()
    await sim.executeScript(NORMAL_SCRIPT)
    await sim.executeScript(NORMAL_SCRIPT)
    expect(sim.getSupportedSources()).toEqual(['kw'])
    await expect(sim.getMusicUrl('kw', { songmid: 'x' }, '128k')).resolves.toBe('https://example.com/stream.mp3')
  })
})
