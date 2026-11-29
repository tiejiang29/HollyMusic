import { beforeEach, describe, expect, it, vi } from 'vitest'

const { configState, readFileMock, writeFileMock, renameMock, unlinkMock, reloadMock, removeCompositeMembersMock } = vi.hoisted(() => ({
  configState: { value: { sources: [] as Array<{ path: string; name?: string; priority?: number; pt?: string[]; enabled?: boolean }> } },
  readFileMock: vi.fn(),
  writeFileMock: vi.fn(),
  renameMock: vi.fn(),
  unlinkMock: vi.fn(),
  reloadMock: vi.fn(async () => {}),
  removeCompositeMembersMock: vi.fn(async () => ({ removed: 0, enabled: true })),
}))

vi.mock('fs/promises', () => ({
  default: {
    readFile: readFileMock,
    writeFile: writeFileMock,
    rename: renameMock,
    unlink: unlinkMock,
  },
}))
vi.mock('fs', () => ({ default: { existsSync: vi.fn(() => true) } }))
vi.mock('@/lib/music-source-manager', () => ({ musicSourceManager: { reload: reloadMock } }))
vi.mock('@/lib/services/composite-source', () => ({ removeCompositeMembersForSource: removeCompositeMembersMock }))
vi.mock('@/lib/logger', () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock('@/lib/server/url-guard', () => ({ isPublicIp: () => true }))
vi.mock('@/lib/server/source-health', () => ({ sourceHealth: {} }))
vi.mock('@/lib/server/download-utils', () => ({ sanitizeFilename: (value: string) => value }))
vi.mock('@/lib/server/git-blob-sha', () => ({ gitBlobSha: () => 'blob' }))

const { removeSource, replaceSourceEntry } = await import('./source-manager-service')

beforeEach(() => {
  configState.value = { sources: [] }
  readFileMock.mockReset().mockImplementation(async () => JSON.stringify(configState.value))
  writeFileMock.mockReset().mockResolvedValue(undefined)
  renameMock.mockReset().mockResolvedValue(undefined)
  unlinkMock.mockReset().mockResolvedValue(undefined)
  reloadMock.mockClear()
  removeCompositeMembersMock.mockReset().mockResolvedValue({ removed: 1, enabled: true })
})

describe('删源同步清理复合成员', () => {
  it('普通删除按配置显示名清理成员', async () => {
    configState.value = { sources: [{ path: 'custom-sources/a.js', name: '源A' }] }

    await removeSource('custom-sources/a.js')

    expect(removeCompositeMembersMock).toHaveBeenCalledWith('源A')
    expect(unlinkMock).toHaveBeenCalledWith(expect.stringContaining('custom-sources/a.js'))
  })

  it('没有显示名时按 path 清理', async () => {
    configState.value = { sources: [{ path: 'custom-sources/a.js' }] }

    await removeSource('custom-sources/a.js')

    expect(removeCompositeMembersMock).toHaveBeenCalledWith('custom-sources/a.js')
  })

  it('同名替换保留复合成员', async () => {
    configState.value = { sources: [
      { path: 'custom-sources/old.js', name: '同名源', priority: 3 },
      { path: 'custom-sources/new.js', name: '同名源' },
    ] }

    await replaceSourceEntry({ oldPath: 'custom-sources/old.js', newPath: 'custom-sources/new.js' })

    expect(removeCompositeMembersMock).not.toHaveBeenCalled()
  })

  it('不同名替换清理旧显示名成员', async () => {
    configState.value = { sources: [
      { path: 'custom-sources/old.js', name: '旧名', priority: 3 },
      { path: 'custom-sources/new.js', name: '新名' },
    ] }

    await replaceSourceEntry({ oldPath: 'custom-sources/old.js', newPath: 'custom-sources/new.js' })

    expect(removeCompositeMembersMock).toHaveBeenCalledWith('旧名')
  })
})
