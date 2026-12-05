import { beforeEach, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

const { findMany, getMusicInfoMapByIds } = vi.hoisted(() => ({
  findMany: vi.fn(),
  getMusicInfoMapByIds: vi.fn(),
}))

vi.mock('@/lib/db', () => ({
  prisma: {
    librarySong: { findMany, count: vi.fn(async () => 23), groupBy: vi.fn(async () => []) },
  },
  getMusicInfoMapByIds,
}))
vi.mock('@/lib/services/user-context', () => ({ requireUser: vi.fn(async () => ({})) }))
vi.mock('@/lib/services/music-library', () => ({ getLibraryStats: vi.fn(async () => ({})) }))
vi.mock('@/lib/logger', () => ({ logger: { warn: vi.fn(), error: vi.fn() } }))

import { GET } from './route'

const rows = ['kw-1', 'tx-2', 'kw-1', 'wy-missing', '', 'invalid'].map((uid, id) => ({ id, uid }))

beforeEach(() => {
  findMany.mockReset().mockResolvedValue(rows)
  getMusicInfoMapByIds.mockReset()
})

function getLibrary() {
  return GET(new NextRequest('http://localhost/api/library?page=2&pageSize=10'))
}

it('loads covers in one batch and preserves page order and empty covers', async () => {
  getMusicInfoMapByIds.mockResolvedValue(new Map([
    ['kw-1', { img: 'kw-cover' }],
    ['tx-2', { img: 'tx-cover' }],
  ]))

  const response = await getLibrary()

  expect(response.status).toBe(200)
  expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ skip: 10, take: 10 }))
  expect(getMusicInfoMapByIds).toHaveBeenCalledTimes(1)
  expect(getMusicInfoMapByIds).toHaveBeenCalledWith(rows.map(row => row.uid))
  expect((await response.json()).data).toMatchObject({
    page: 2,
    pageSize: 10,
    total: 23,
    list: rows.map((row, i) => ({ ...row, img: ['kw-cover', 'tx-cover', 'kw-cover'][i] ?? '' })),
  })
})

it('returns the page with empty covers when the cover lookup fails', async () => {
  getMusicInfoMapByIds.mockRejectedValue(new Error('cover lookup failed'))

  const response = await getLibrary()

  expect(response.status).toBe(200)
  expect((await response.json()).data.list).toEqual(rows.map(row => ({ ...row, img: '' })))
})
