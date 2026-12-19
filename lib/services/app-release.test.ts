/**
 * lib/services/app-release.ts 单元测试
 *
 * 守 OTA 发布服务的关键约束：
 * - 输入校验（包名/versionCode/versionName/APK 魔数/重复发布 409）
 * - 落盘文件名由服务端生成、sha256 与内容一致
 * - 删除记录时同步清理磁盘文件
 * prisma 与 logger 全部 mock，不触达真实 DB。
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'

type Row = {
  id: number
  packageName: string
  versionCode: number
  versionName: string
  fileName: string
  fileSize: number
  sha256: string
  changelog: string
  force: boolean
  createdAt: Date
}

const store = vi.hoisted(() => ({
  rows: [] as Row[],
  nextId: 1,
}))

const { prismaMock } = vi.hoisted(() => {
  const findUnique = vi.fn()
  const findFirst = vi.fn()
  const findMany = vi.fn()
  const create = vi.fn()
  const del = vi.fn()
  return {
    prismaMock: {
      appRelease: { findUnique, findFirst, findMany, create, delete: del },
    },
  }
})
vi.mock('@/lib/db', () => ({ prisma: prismaMock }))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }))

const svc = await import('./app-release')

interface FindUniqueArgs {
  where: {
    packageName_versionCode?: { packageName: string; versionCode: number }
    id?: number
  }
}

/** 最小合法 APK：zip 本地文件头魔数 PK\x03\x04 + 若干字节 */
function fakeApk(extra = 'hello') {
  return Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from(extra)])
}

let tmpDir = ''

beforeEach(async () => {
  vi.clearAllMocks()
  store.rows = []
  store.nextId = 1
  tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'holly-apk-'))
  process.env.APP_APK_DIR = tmpDir

  prismaMock.appRelease.findUnique.mockImplementation(async (args: FindUniqueArgs) => {
    const where = args.where
    if (where.packageName_versionCode) {
      const { packageName, versionCode } = where.packageName_versionCode
      return store.rows.find((r) => r.packageName === packageName && r.versionCode === versionCode) ?? null
    }
    if (where.id != null) return store.rows.find((r) => r.id === where.id) ?? null
    return null
  })
  prismaMock.appRelease.findFirst.mockImplementation(async (args: { where?: { packageName?: string } }) => {
    const where = args?.where
    const list = store.rows
      .filter((r) => !where?.packageName || r.packageName === where.packageName)
      .sort((a, b) => b.versionCode - a.versionCode)
    return list[0] ?? null
  })
  prismaMock.appRelease.findMany.mockImplementation(async (args: { where?: { packageName?: string } }) => {
    const where = args?.where
    return store.rows
      .filter((r) => !where?.packageName || r.packageName === where.packageName)
      .sort((a, b) => (a.packageName === b.packageName ? b.versionCode - a.versionCode : a.packageName.localeCompare(b.packageName)))
  })
  prismaMock.appRelease.create.mockImplementation(async (args: { data: Omit<Row, 'id' | 'createdAt'> }) => {
    const row: Row = {
      id: store.nextId++,
      ...args.data,
      createdAt: new Date('2026-12-19T00:00:00.000Z'),
    }
    store.rows.push(row)
    return row
  })
  prismaMock.appRelease.delete.mockImplementation(async (args: { where: { id: number } }) => {
    const idx = store.rows.findIndex((r) => r.id === args.where.id)
    if (idx < 0) throw new Error('not found')
    return store.rows.splice(idx, 1)[0]
  })
})

afterEach(async () => {
  delete process.env.APP_APK_DIR
  await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {})
})

describe('publishAppRelease', () => {
  it('发布成功：写文件、算 sha256、落登记行，返回带下载地址的视图', async () => {
    const data = fakeApk('payload-1')
    const view = await svc.publishAppRelease({
      packageName: 'com.tiejiang.hollymusic',
      versionCode: 10603,
      versionName: '1.6.3',
      changelog: ' 修复若干问题 ',
      force: true,
      data,
    })

    expect(view.packageName).toBe('com.tiejiang.hollymusic')
    expect(view.versionCode).toBe(10603)
    expect(view.versionName).toBe('1.6.3')
    expect(view.fileName).toBe('com.tiejiang.hollymusic-10603.apk')
    expect(view.fileSize).toBe(data.length)
    expect(view.sha256).toBe(crypto.createHash('sha256').update(data).digest('hex'))
    expect(view.changelog).toBe('修复若干问题')
    expect(view.force).toBe(true)
    expect(view.url).toBe('/api/app/download?package=com.tiejiang.hollymusic&versionCode=10603')

    const onDisk = path.join(tmpDir, view.fileName)
    expect(fs.readFileSync(onDisk).equals(data)).toBe(true)
  })

  it('非法包名 → 400', async () => {
    await expect(
      svc.publishAppRelease({ packageName: 'bad name', versionCode: 1, versionName: '1.0', data: fakeApk() })
    ).rejects.toMatchObject({ status: 400 })
    expect(prismaMock.appRelease.create).not.toHaveBeenCalled()
  })

  it('versionCode 非正整数 → 400', async () => {
    await expect(
      svc.publishAppRelease({ packageName: 'com.a.b', versionCode: 0, versionName: '1.0', data: fakeApk() })
    ).rejects.toMatchObject({ status: 400 })
    await expect(
      svc.publishAppRelease({ packageName: 'com.a.b', versionCode: 1.5, versionName: '1.0', data: fakeApk() })
    ).rejects.toMatchObject({ status: 400 })
  })

  it('缺 versionName / 空文件 / 非 zip 魔数 → 400', async () => {
    await expect(
      svc.publishAppRelease({ packageName: 'com.a.b', versionCode: 1, versionName: '  ', data: fakeApk() })
    ).rejects.toMatchObject({ status: 400 })
    await expect(
      svc.publishAppRelease({ packageName: 'com.a.b', versionCode: 1, versionName: '1.0', data: Buffer.alloc(0) })
    ).rejects.toMatchObject({ status: 400 })
    await expect(
      svc.publishAppRelease({ packageName: 'com.a.b', versionCode: 1, versionName: '1.0', data: Buffer.from('not an apk') })
    ).rejects.toMatchObject({ status: 400 })
    expect(prismaMock.appRelease.create).not.toHaveBeenCalled()
  })

  it('同包名同 versionCode 重复发布 → 409，不覆盖磁盘文件', async () => {
    await svc.publishAppRelease({ packageName: 'com.a.b', versionCode: 2, versionName: '2.0', data: fakeApk('v1') })
    const file = path.join(tmpDir, 'com.a.b-2.apk')
    const before = fs.readFileSync(file)

    await expect(
      svc.publishAppRelease({ packageName: 'com.a.b', versionCode: 2, versionName: '2.0', data: fakeApk('v2') })
    ).rejects.toMatchObject({ status: 409 })
    expect(fs.readFileSync(file).equals(before)).toBe(true)
  })

  it('不同包名互不干扰（phone / car 两条通道各发各的）', async () => {
    await svc.publishAppRelease({ packageName: 'com.tiejiang.hollymusic', versionCode: 10603, versionName: '1.6.3', data: fakeApk('p') })
    await svc.publishAppRelease({ packageName: 'com.luna.music', versionCode: 10603, versionName: '1.6.3', data: fakeApk('c') })
    const latestPhone = await svc.getLatestRelease('com.tiejiang.hollymusic')
    const latestCar = await svc.getLatestRelease('com.luna.music')
    expect(latestPhone?.fileName).toBe('com.tiejiang.hollymusic-10603.apk')
    expect(latestCar?.fileName).toBe('com.luna.music-10603.apk')
  })

  it('登记写库失败时清掉落盘文件，不留孤儿', async () => {
    prismaMock.appRelease.create.mockRejectedValueOnce(new Error('db down'))
    await expect(
      svc.publishAppRelease({ packageName: 'com.a.b', versionCode: 9, versionName: '9.0', data: fakeApk() })
    ).rejects.toThrow('db down')
    expect(fs.existsSync(path.join(tmpDir, 'com.a.b-9.apk'))).toBe(false)
  })
})

describe('deleteAppRelease / getReleaseFilePath', () => {
  it('删除记录并清理磁盘文件', async () => {
    const view = await svc.publishAppRelease({ packageName: 'com.a.b', versionCode: 1, versionName: '1.0', data: fakeApk() })
    const file = path.join(tmpDir, view.fileName)
    expect(fs.existsSync(file)).toBe(true)

    await svc.deleteAppRelease(view.id)
    expect(fs.existsSync(file)).toBe(false)
    expect(await svc.findRelease('com.a.b', 1)).toBeNull()
  })

  it('记录不存在 → 404', async () => {
    await expect(svc.deleteAppRelease(999)).rejects.toMatchObject({ status: 404 })
  })

  it('磁盘文件缺失时 getReleaseFilePath 返回 null', async () => {
    const view = await svc.publishAppRelease({ packageName: 'com.a.b', versionCode: 1, versionName: '1.0', data: fakeApk() })
    fs.unlinkSync(path.join(tmpDir, view.fileName))
    expect(await svc.getReleaseFilePath({ fileName: view.fileName })).toBeNull()
  })
})
