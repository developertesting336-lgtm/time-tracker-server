import fs from 'node:fs'
import path from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import request from 'supertest'

process.env.JWT_SECRET = 'test-secret-key-with-at-least-32-characters-long'
process.env.ENABLE_SUPER_ADMIN = 'true'

const IDS = {
  user: '11111111-1111-4111-8111-111111111111',
  manager: '22222222-2222-4222-8222-222222222222',
  adminAll: '33333333-3333-4333-8333-333333333333',
  adminAssigned: '44444444-4444-4444-8444-444444444444',
  superAdmin: '55555555-5555-4555-8555-555555555555'
} as const

const usersMap = new Map<
  string,
  { id: string; role: 'user' | 'manager' | 'admin' | 'super_admin'; scope_mode: 'all' | 'assigned' }
>([
  [IDS.user, { id: IDS.user, role: 'user', scope_mode: 'all' }],
  [IDS.manager, { id: IDS.manager, role: 'manager', scope_mode: 'all' }],
  [IDS.adminAll, { id: IDS.adminAll, role: 'admin', scope_mode: 'all' }],
  [IDS.adminAssigned, { id: IDS.adminAssigned, role: 'admin', scope_mode: 'assigned' }],
  [IDS.superAdmin, { id: IDS.superAdmin, role: 'super_admin', scope_mode: 'all' }]
])

const mockQuery = vi.fn()
const mockGetSchedule = vi.fn(async () => ({
  start_time: '09:00',
  end_time: '18:00',
  grace_minutes: 15,
  working_days: [1, 2, 3, 4, 5],
  timezone: 'Asia/Kolkata',
  standard_daily_minutes: 480,
  min_entry_seconds: 60,
  updated_at: null
}))

vi.mock('../src/db.js', () => ({
  isUsingMemoryFallback: () => false,
  getPool: () => ({
    query: (...args: unknown[]) => mockQuery(...args)
  }),
  getUserById: vi.fn(async (id: string) => {
    const u = usersMap.get(id)
    if (!u) return null
    return {
      ...u,
      email: `${id}@example.com`,
      name: id,
      is_active: true,
      must_change_password: false,
      status: 'active'
    }
  }),
  getDeviceById: vi.fn(async (id: string) => ({
    id,
    user_id: id.replace('dev-', ''),
    revoked_at: null
  })),
  touchDevice: vi.fn(async () => {})
}))

vi.mock('../src/services/attendanceScheduleService.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/services/attendanceScheduleService.js')>()
  return {
    ...actual,
    getSchedule: () => mockGetSchedule()
  }
})

import { createApp } from '../src/app.js'
import { signAccessToken } from '../src/services/authService.js'
import { APPS_ANALYTICS_LABEL } from '../src/services/analyticsService.js'

function tok(id: string, role: 'user' | 'manager' | 'admin' | 'super_admin'): string {
  return signAccessToken({ sub: id, did: `dev-${id}`, role }).token
}

describe('GET /api/analytics/apps', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockQuery.mockReset()
  })

  it('enforces role matrix (user and manager 403; admin and super_admin 200)', async () => {
    const app = createApp()

    expect(
      (await request(app).get('/api/analytics/apps').set('Authorization', `Bearer ${tok(IDS.user, 'user')}`))
        .status
    ).toBe(403)
    expect(
      (
        await request(app)
          .get('/api/analytics/apps')
          .set('Authorization', `Bearer ${tok(IDS.manager, 'manager')}`)
      ).status
    ).toBe(403)

    mockQuery
      .mockResolvedValueOnce({ rows: [{ cnt: '0' }] })
      .mockResolvedValueOnce({ rows: [] })
    expect(
      (
        await request(app)
          .get('/api/analytics/apps')
          .set('Authorization', `Bearer ${tok(IDS.adminAll, 'admin')}`)
      ).status
    ).toBe(200)

    mockQuery
      .mockResolvedValueOnce({ rows: [{ cnt: '0' }] })
      .mockResolvedValueOnce({ rows: [] })
    expect(
      (
        await request(app)
          .get('/api/analytics/apps')
          .set('Authorization', `Bearer ${tok(IDS.superAdmin, 'super_admin')}`)
      ).status
    ).toBe(200)
  })

  it('rejects partial from/to and > 92 days with 400', async () => {
    const app = createApp()
    const adminTok = tok(IDS.adminAll, 'admin')

    expect(
      (
        await request(app)
          .get('/api/analytics/apps?from=2026-04-01')
          .set('Authorization', `Bearer ${adminTok}`)
      ).status
    ).toBe(400)

    expect(
      (
        await request(app)
          .get('/api/analytics/apps?from=2026-01-01&to=2026-06-01')
          .set('Authorization', `Bearer ${adminTok}`)
      ).status
    ).toBe(400)
  })

  it('paginates users first, applies assigned scope, merges overlapping segments, separates unclassified from neutral, and omits window_title', async () => {
    const app = createApp()
    mockQuery
      .mockResolvedValueOnce({ rows: [{ cnt: '1' }] })
      .mockResolvedValueOnce({
        rows: [{ user_id: IDS.user, user_name: 'Alice', user_email: 'alice@example.com' }]
      })
      .mockResolvedValueOnce({
        rows: [
          {
            user_id: IDS.user,
            productive_ms: '3600000',
            neutral_ms: '1200000',
            unproductive_ms: '600000',
            unclassified_ms: '300000'
          }
        ]
      })

    const res = await request(app)
      .get('/api/analytics/apps?from=2026-04-01&to=2026-04-10&limit=10&offset=0')
      .set('Authorization', `Bearer ${tok(IDS.adminAssigned, 'admin')}`)

    expect(res.status).toBe(200)
    expect(res.body.label).toBe(APPS_ANALYTICS_LABEL)
    expect(res.body.items[0]).toEqual({
      user_id: IDS.user,
      user_name: 'Alice',
      user_email: 'alice@example.com',
      productive_ms: 3_600_000,
      neutral_ms: 1_200_000,
      unproductive_ms: 600_000,
      unclassified_ms: 300_000,
      total_segment_ms: 5_700_000
    })

    // Query 2: paged users first with assigned scope
    const usersSql = String(mockQuery.mock.calls[1][0])
    expect(usersSql).toContain('u.id = $1 OR u.admin_id = $1')
    expect(usersSql).toContain('LIMIT $2 OFFSET $3')

    // Query 3: segment aggregation merges overlaps, filters stopped entries, applies browser precedence, never selects window_title
    const aggSql = String(mockQuery.mock.calls[2][0])
    expect(aggSql).toContain("t.status = 'stopped'")
    expect(aggSql).toContain('t.ended_at IS NOT NULL')
    expect(aggSql).toContain('MAX(seg_end) OVER')
    expect(aggSql).toContain("WHEN m.normalized_app = ANY($4::text[]) THEN 'neutral'")
    expect(aggSql).toContain('FILTER (WHERE effective_category IS NULL)')
    expect(aggSql).not.toContain('window_title')
  })

  it('schema-aware check: every activity_segments, time_entries, users, and rules column in getAnalyticsApps exists in migrations', () => {
    const migrationsSrc = fs.readFileSync(
      path.resolve(__dirname, '../src/migrations/index.ts'),
      'utf8'
    )
    const analyticsSrc = fs.readFileSync(
      path.resolve(__dirname, '../src/services/analyticsService.ts'),
      'utf8'
    )
    const fnStart = analyticsSrc.indexOf('export async function getAnalyticsApps')
    expect(fnStart).toBeGreaterThan(-1)
    const fnSrc = analyticsSrc.slice(fnStart)
    const sqlText = Array.from(fnSrc.matchAll(/`([\s\S]*?)`/g))
      .map((m) => m[1])
      .join('\n')

    const allowedByAlias: Record<string, Set<string>> = {
      s: new Set(['app_name', 'started_at', 'ended_at', 'entry_id']),
      t: new Set(['id', 'user_id', 'status', 'ended_at']),
      u: new Set(['id', 'name', 'email', 'admin_id', 'is_active', 'status']),
      r: new Set(['target_type', 'target_value', 'category'])
    }

    for (const [alias, cols] of Object.entries(allowedByAlias)) {
      for (const col of cols) {
        expect(migrationsSrc).toMatch(new RegExp(`\\b${col}\\b`))
      }
      const refs = Array.from(
        sqlText.matchAll(new RegExp(`\\b${alias}\\.([a-z_]+)\\b`, 'g'))
      ).map((m) => m[1])
      expect(refs.length).toBeGreaterThan(0)
      for (const r of refs) {
        expect(cols.has(r)).toBe(true)
      }
    }
  })
})
