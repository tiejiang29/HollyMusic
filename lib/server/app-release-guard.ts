/**
 * 应用内更新（OTA）公开接口的防护。
 *
 * `/api/app/update` 与 `/api/app/download` 不要求登录（登录页也要能更新、系统下载器
 * 不带会话 Cookie），因此用以下手段限制滥用：
 *   - 下载链接签名：update 下发的 url 带 exp + HMAC，download 校验签名且绑定包名/版本，
 *     不能直接构造链接或长期盗链；有效期 24h，覆盖用户打开更新弹窗后延迟点「立即更新」。
 *   - 按 IP 请求限速：update 60 次/分钟、download 30 次/分钟（给 Range 续传/重试留余量）。
 *   - 下载并发限制：每 IP 2 路、全局 4 路，超出返回 429；配合单连接限速（默认 2MB/s），
 *     把单个来源能占用的上行带宽压到可控范围。
 *
 * IP 依赖 TRUST_PROXY=true（反代部署，取 XFF 最后一段）；直连部署时所有请求归入
 * `unknown` 共享配额，仍能限总量但无法区分来源。
 *
 * 计数放 globalThis：dev 热重载不丢、update/download 两个路由模块共享同一份状态。
 * 生产单容器单进程内存共享，重启后计数清零（可接受）。
 */

import { createHmac, timingSafeEqual } from 'node:crypto'
import type { NextRequest } from 'next/server'
import { getAuthSecret } from '@/lib/services/auth'
import { getClientIp } from '@/lib/user'

/** 下载链接有效期（秒）：24 小时，避免旧客户端检查后隔很久点更新/重试时链接失效 */
export const DOWNLOAD_URL_TTL_SEC = 24 * 60 * 60
const SIGN_DOMAIN = 'app-download:v1'

const UPDATE_RATE_WINDOW_MS = 60_000
const UPDATE_RATE_LIMIT = 60
const DOWNLOAD_RATE_WINDOW_MS = 60_000
const DOWNLOAD_RATE_LIMIT = 30

const PER_IP_CONCURRENCY = 2
const GLOBAL_CONCURRENCY = 4
/** 单连接默认限速：2MB/s（25MB 安装包约 13 秒下完） */
const DEFAULT_MAX_BPS = 2 * 1024 * 1024
/** 槽位兜底释放时间：客户端异常挂起、流既没结束也没 cancel 时，避免并发名额永久泄漏 */
const MAX_SLOT_HOLD_MS = 10 * 60_000
const MAX_BUCKETS = 5000

interface Bucket {
  count: number
  resetAt: number
}

interface GuardStore {
  updateRate: Map<string, Bucket>
  downloadRate: Map<string, Bucket>
  ipActive: Map<string, number>
  globalActive: number
}

const GLOBAL_KEY = '__hollyAppReleaseGuard__'

function getStore(): GuardStore {
  const g = globalThis as unknown as Record<string, unknown>
  let store = g[GLOBAL_KEY] as GuardStore | undefined
  if (!store) {
    store = {
      updateRate: new Map<string, Bucket>(),
      downloadRate: new Map<string, Bucket>(),
      ipActive: new Map<string, number>(),
      globalActive: 0,
    }
    g[GLOBAL_KEY] = store
  }
  return store
}

/** 测试用：清空限速与并发计数 */
export function _resetAppReleaseGuard(): void {
  const store = getStore()
  store.updateRate.clear()
  store.downloadRate.clear()
  store.ipActive.clear()
  store.globalActive = 0
}

function prune(map: Map<string, Bucket>, now: number): void {
  if (map.size <= MAX_BUCKETS) return
  for (const [key, b] of map) {
    if (now >= b.resetAt) map.delete(key)
  }
}

function takeToken(
  map: Map<string, Bucket>,
  key: string,
  limit: number,
  windowMs: number,
  now: number,
): { allowed: boolean; retryAfterSec: number } {
  prune(map, now)
  const cur = map.get(key)
  if (!cur || now >= cur.resetAt) {
    map.set(key, { count: 1, resetAt: now + windowMs })
    return { allowed: true, retryAfterSec: 0 }
  }
  if (cur.count >= limit) {
    return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((cur.resetAt - now) / 1000)) }
  }
  cur.count += 1
  return { allowed: true, retryAfterSec: 0 }
}

/** 取限速用的客户端标识；TRUST_PROXY 未开启时统一归为 unknown */
export function clientIpKey(request: NextRequest): string {
  return getClientIp(request) || 'unknown'
}

export function checkUpdateRate(ip: string, now = Date.now()): { allowed: boolean; retryAfterSec: number } {
  return takeToken(getStore().updateRate, ip, UPDATE_RATE_LIMIT, UPDATE_RATE_WINDOW_MS, now)
}

export function checkDownloadRate(ip: string, now = Date.now()): { allowed: boolean; retryAfterSec: number } {
  return takeToken(getStore().downloadRate, ip, DOWNLOAD_RATE_LIMIT, DOWNLOAD_RATE_WINDOW_MS, now)
}

function downloadSig(packageName: string, versionCode: number, exp: number): string {
  return createHmac('sha256', getAuthSecret())
    .update(`${SIGN_DOMAIN}:${packageName}:${versionCode}:${exp}`)
    .digest('hex')
}

/** 生成带 exp + sig 的下载地址（相对路径） */
export function buildSignedDownloadUrl(
  packageName: string,
  versionCode: number,
  nowSec = Math.floor(Date.now() / 1000),
): string {
  const exp = nowSec + DOWNLOAD_URL_TTL_SEC
  const sig = downloadSig(packageName, versionCode, exp)
  return `/api/app/download?package=${encodeURIComponent(packageName)}&versionCode=${versionCode}&exp=${exp}&sig=${sig}`
}

export type DownloadSigResult = 'ok' | 'expired' | 'invalid'

/** 校验下载签名：绑定包名 + 版本号 + 过期时间，恒定时间比较 */
export function verifyDownloadSignature(
  packageName: string,
  versionCode: number,
  expRaw: string | null,
  sig: string | null,
  nowSec = Math.floor(Date.now() / 1000),
): DownloadSigResult {
  if (!expRaw || !sig) return 'invalid'
  if (!/^\d{1,12}$/.test(expRaw) || !/^[0-9a-f]{64}$/i.test(sig)) return 'invalid'
  const exp = Number(expRaw)
  if (!Number.isSafeInteger(exp)) return 'invalid'
  const expected = downloadSig(packageName, versionCode, exp)
  const given = Buffer.from(sig.toLowerCase(), 'hex')
  const want = Buffer.from(expected, 'hex')
  if (given.length !== want.length || !timingSafeEqual(given, want)) return 'invalid'
  if (exp < nowSec) return 'expired'
  return 'ok'
}

/**
 * 申请一个下载并发槽位。返回释放函数；名额已满返回 null。
 * 释放函数幂等，可重复调用。
 */
export function acquireDownloadSlot(ip: string): (() => void) | null {
  const store = getStore()
  const active = store.ipActive.get(ip) || 0
  if (active >= PER_IP_CONCURRENCY || store.globalActive >= GLOBAL_CONCURRENCY) return null
  store.ipActive.set(ip, active + 1)
  store.globalActive += 1
  let released = false
  const release = () => {
    if (released) return
    released = true
    clearTimeout(timer)
    const n = (store.ipActive.get(ip) || 1) - 1
    if (n <= 0) store.ipActive.delete(ip)
    else store.ipActive.set(ip, n)
    store.globalActive = Math.max(0, store.globalActive - 1)
  }
  const timer = setTimeout(release, MAX_SLOT_HOLD_MS)
  timer.unref?.()
  return release
}

function maxDownloadBps(): number {
  const raw = Number(process.env.APP_DOWNLOAD_MAX_BPS)
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_MAX_BPS
}

/**
 * 包一层响应流：读完/取消时释放并发槽位，并按单连接上限做简单节流。
 * HEAD 响应没有 body，调用方不会传进来。
 */
export function wrapDownloadResponse(res: Response, release: () => void): Response {
  if (!res.body) {
    release()
    return res
  }
  const reader = res.body.getReader()
  const maxBps = maxDownloadBps()
  const startedAt = Date.now()
  let sentBytes = 0
  let finished = false
  const finish = () => {
    if (finished) return
    finished = true
    release()
  }
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read()
        if (done) {
          controller.close()
          finish()
          return
        }
        sentBytes += value.byteLength
        if (maxBps > 0) {
          const targetMs = (sentBytes / maxBps) * 1000
          const wait = targetMs - (Date.now() - startedAt)
          if (wait > 0) await new Promise<void>((resolve) => setTimeout(resolve, wait))
        }
        if (finished) {
          // 节流等待期间客户端已断开：丢弃本块并退出
          reader.cancel().catch(() => {})
          return
        }
        controller.enqueue(value)
      } catch (err) {
        finish()
        controller.error(err)
      }
    },
    cancel(reason) {
      finish()
      return reader.cancel(reason).catch(() => {})
    },
  })
  return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers })
}
