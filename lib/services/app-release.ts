/**
 * 安卓客户端 OTA 发布服务。
 *
 * 发布记录按 **包名分通道**（phone=com.tiejiang.hollymusic / car=com.luna.music）：
 * 客户端带上自己的 applicationId + versionCode 来问，服务端只返回该包名下的最新一条。
 * APK 文件落在 APP_APK_DIR（默认 data/apk/，Docker 里是持久化卷 /app/data/apk），
 * 数据库只存元数据 + sha256，客户端下载后据此校验。
 */

import crypto from 'crypto'
import fsp from 'fs/promises'
import path from 'path'
import { prisma } from '@/lib/db'
import { logger } from '@/lib/logger'
import type { AppRelease } from '@/lib/generated/prisma'

export const APK_MIME = 'application/vnd.android.package-archive'
/** 单包上限：APK 目前 ~25MB，留足余量但挡住误传大文件 */
export const MAX_APK_BYTES = 200 * 1024 * 1024

export function getApkDir(): string {
  return process.env.APP_APK_DIR?.trim() || path.resolve(process.cwd(), 'data/apk')
}

export class AppReleaseError extends Error {
  status: number
  constructor(message: string, status = 400) {
    super(message)
    this.name = 'AppReleaseError'
    this.status = status
  }
}

export interface AppReleaseView {
  id: number
  packageName: string
  versionCode: number
  versionName: string
  fileName: string
  fileSize: number
  sha256: string
  changelog: string
  force: boolean
  createdAt: string
  /** 下载地址（相对路径，客户端按自己配置的服务器地址拼） */
  url: string
}

export interface PublishAppReleaseInput {
  packageName: string
  versionCode: number
  versionName: string
  changelog?: string
  force?: boolean
  data: Buffer
}

/** 安卓包名：至少两段、字母开头、字母数字下划线 */
const PACKAGE_RE = /^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z][a-zA-Z0-9_]*)+$/

export function isValidPackageName(pkg: string): boolean {
  return PACKAGE_RE.test(pkg)
}

export function toReleaseView(r: AppRelease): AppReleaseView {
  return {
    id: r.id,
    packageName: r.packageName,
    versionCode: r.versionCode,
    versionName: r.versionName,
    fileName: r.fileName,
    fileSize: r.fileSize,
    sha256: r.sha256,
    changelog: r.changelog,
    force: r.force,
    createdAt: r.createdAt instanceof Date ? r.createdAt.toISOString() : String(r.createdAt),
    url: `/api/app/download?package=${encodeURIComponent(r.packageName)}&versionCode=${r.versionCode}`,
  }
}

/** 发布列表（可按包名过滤），新版本在前 */
export async function listAppReleases(packageName?: string): Promise<AppReleaseView[]> {
  const rows = await prisma.appRelease.findMany({
    where: packageName ? { packageName } : undefined,
    orderBy: [{ packageName: 'asc' }, { versionCode: 'desc' }],
  })
  return rows.map(toReleaseView)
}

/** 某包名通道的最新版本（versionCode 最大）；没有发布过返回 null */
export async function getLatestRelease(packageName: string): Promise<AppRelease | null> {
  return prisma.appRelease.findFirst({
    where: { packageName },
    orderBy: { versionCode: 'desc' },
  })
}

/** update 接口的短缓存：latest 变化很少，30 秒足够，避免每次启动检查都打 DB */
const LATEST_CACHE_TTL_MS = 30_000
const LATEST_CACHE_KEY = '__hollyAppReleaseLatestCache__'

interface LatestCacheEntry {
  at: number
  value: AppRelease | null
}

function latestCache(): Map<string, LatestCacheEntry> {
  const g = globalThis as unknown as Record<string, unknown>
  let cache = g[LATEST_CACHE_KEY] as Map<string, LatestCacheEntry> | undefined
  if (!cache) {
    cache = new Map<string, LatestCacheEntry>()
    g[LATEST_CACHE_KEY] = cache
  }
  return cache
}

/** 带 30 秒内存缓存的 getLatestRelease；发布/删除时同步失效 */
export async function getLatestReleaseCached(packageName: string, now = Date.now()): Promise<AppRelease | null> {
  const cache = latestCache()
  const hit = cache.get(packageName)
  if (hit && now - hit.at < LATEST_CACHE_TTL_MS) return hit.value
  const value = await getLatestRelease(packageName)
  cache.set(packageName, { at: now, value })
  if (cache.size > 100) {
    for (const [k, v] of cache) {
      if (now - v.at >= LATEST_CACHE_TTL_MS) cache.delete(k)
    }
  }
  return value
}

/** 测试用：清空 latest 缓存 */
export function _resetLatestReleaseCache(): void {
  latestCache().clear()
}

/** 按包名 + versionCode 精确取一条（下载接口用） */
export async function findRelease(packageName: string, versionCode: number): Promise<AppRelease | null> {
  return prisma.appRelease.findUnique({
    where: { packageName_versionCode: { packageName, versionCode } },
  })
}

/**
 * 发布一个 APK：校验 → 落盘 → 写登记行。
 * 同包名同 versionCode 已存在时拒绝（409），要重发先删旧记录。
 */
export async function publishAppRelease(input: PublishAppReleaseInput): Promise<AppReleaseView> {
  const packageName = (input.packageName || '').trim()
  if (!isValidPackageName(packageName)) {
    throw new AppReleaseError('包名格式不合法（例如 com.tiejiang.hollymusic）')
  }
  const versionCode = Number(input.versionCode)
  if (!Number.isInteger(versionCode) || versionCode <= 0) {
    throw new AppReleaseError('versionCode 必须是正整数')
  }
  const versionName = (input.versionName || '').trim()
  if (!versionName) throw new AppReleaseError('缺少 versionName')

  const data = input.data
  if (!data || data.length === 0) throw new AppReleaseError('缺少安装包文件')
  if (data.length > MAX_APK_BYTES) {
    throw new AppReleaseError(`安装包过大（上限 ${Math.round(MAX_APK_BYTES / 1024 / 1024)}MB）`, 413)
  }
  // APK 是 zip 容器，首部必须是本地文件头 PK\x03\x04；挡住传错文件/空壳
  if (data.length < 4 || data[0] !== 0x50 || data[1] !== 0x4b || data[2] !== 0x03 || data[3] !== 0x04) {
    throw new AppReleaseError('文件不是有效的 APK（应为 zip 容器）')
  }

  const exists = await findRelease(packageName, versionCode)
  if (exists) {
    throw new AppReleaseError(`该包名已发布过 versionCode=${versionCode}（${exists.versionName}）`, 409)
  }

  const fileName = `${packageName}-${versionCode}.apk`
  const dir = getApkDir()
  await fsp.mkdir(dir, { recursive: true })
  const filePath = path.join(dir, fileName)
  await fsp.writeFile(filePath, data)
  const sha256 = crypto.createHash('sha256').update(data).digest('hex')

  try {
    const created = await prisma.appRelease.create({
      data: {
        packageName,
        versionCode,
        versionName,
        fileName,
        fileSize: data.length,
        sha256,
        changelog: (input.changelog ?? '').trim(),
        force: !!input.force,
      },
    })
    logger.info(
      `[app-release] 发布 ${packageName} v${versionName} (${versionCode}) ` +
      `${(data.length / 1024 / 1024).toFixed(1)}MB sha256=${sha256.slice(0, 12)}…`
    )
    latestCache().delete(packageName)
    return toReleaseView(created)
  } catch (e) {
    // 登记失败（如并发撞唯一键）→ 清掉落盘文件，不留孤儿
    await fsp.unlink(filePath).catch(() => {})
    throw e
  }
}

/** 删除一条发布记录，并尽力删掉磁盘上的 APK */
export async function deleteAppRelease(id: number): Promise<boolean> {
  const row = await prisma.appRelease.findUnique({ where: { id } })
  if (!row) throw new AppReleaseError('找不到该发布记录', 404)
  await prisma.appRelease.delete({ where: { id } })
  latestCache().delete(row.packageName)
  await fsp.unlink(path.join(getApkDir(), path.basename(row.fileName))).catch(() => {})
  logger.info(`[app-release] 删除 ${row.packageName} v${row.versionName} (${row.versionCode})`)
  return true
}

/** 取某条发布对应的磁盘文件路径；文件缺失返回 null */
export async function getReleaseFilePath(release: Pick<AppRelease, 'fileName'>): Promise<string | null> {
  const filePath = path.join(getApkDir(), path.basename(release.fileName))
  try {
    const st = await fsp.stat(filePath)
    return st.isFile() ? filePath : null
  } catch {
    return null
  }
}
