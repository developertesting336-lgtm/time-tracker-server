import { describe, it, expect, vi, beforeEach } from 'vitest'
import request from 'supertest'

process.env.JWT_SECRET = 'test-secret-key-with-at-least-32-characters-long'

vi.mock('../src/db.js', () => ({
  isUsingMemoryFallback: vi.fn(() => false),
  getUserById: vi.fn(async (id: string) => ({
    id,
    email: 'admin@example.com',
    name: 'Admin',
    role: 'admin',
    is_active: true,
    must_change_password: false
  })),
  getDeviceById: vi.fn(async (id: string) => ({
    id,
    user_id: 'admin-1',
    revoked_at: null
  })),
  touchDevice: vi.fn(async () => {})
}))

vi.mock('../src/services/reportsService.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/services/reportsService.js')>()
  return {
    ...actual,
    getReportSummary: vi.fn(async (filter) => ({
      from: filter.from.toISOString(),
      to: filter.to.toISOString(),
      totals: {
        entry_count: 0,
        total_duration_ms: 0,
        flagged_entries_count: 0,
        input_totals: { key_count: 0, click_count: 0, mouse_active_seconds: 0 }
      },
      open_entries: { count: 0, entries: [] }
    })),
    getReportByUser: vi.fn(async (filter) => ({
      from: filter.from.toISOString(),
      to: filter.to.toISOString(),
      total: 0,
      limit: filter.limit,
      offset: filter.offset,
      items: []
    })),
    getReportByProject: vi.fn(async (filter) => ({
      from: filter.from.toISOString(),
      to: filter.to.toISOString(),
      total: 0,
      limit: filter.limit,
      offset: filter.offset,
      items: []
    })),
    getReportByDay: vi.fn(async (filter) => ({
      from: filter.from.toISOString(),
      to: filter.to.toISOString(),
      total: 0,
      limit: filter.limit,
      offset: filter.offset,
      items: []
    }))
  }
})

import { createApp } from '../src/app.js'
import { signAccessToken } from '../src/services/authService.js'

describe('reportsRoutes mounting', () => {
  const app = createApp()
  let adminToken: string

  beforeEach(() => {
    adminToken = signAccessToken({ sub: 'admin-1', role: 'admin', did: 'dev-1' }).token
  })

  it('mounts report endpoints under /api/reports/* and not directly under /api/*', async () => {
    const query = '?from=2026-05-01&to=2026-05-07'

    for (const endpoint of ['summary', 'by-user', 'by-project', 'by-day']) {
      const okRes = await request(app)
        .get(`/api/reports/${endpoint}${query}`)
        .set('Authorization', `Bearer ${adminToken}`)
      expect(okRes.status).toBe(200)

      const unmountedRes = await request(app)
        .get(`/api/${endpoint}${query}`)
        .set('Authorization', `Bearer ${adminToken}`)
      expect(unmountedRes.status).toBe(404)
    }
  })
})
