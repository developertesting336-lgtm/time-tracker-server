import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import request from 'supertest'

process.env.JWT_SECRET = 'test-secret-key-with-at-least-32-characters-long'
process.env.ENABLE_SUPER_ADMIN = 'true'

const IDS = {
  user: '11111111-1111-4111-8111-111111111111',
  outOfScopeUser: '66666666-6666-4666-8666-666666666666',
  adminAll: '33333333-3333-4333-8333-333333333333',
  adminAssigned: '44444444-4444-4444-8444-444444444444',
  superAdmin: '55555555-5555-4555-8555-555555555555'
} as const

const usersMap = new Map<
  string,
  { id: string; role: 'user' | 'admin' | 'super_admin'; scope_mode: 'all' | 'assigned' }
>([
  [IDS.user, { id: IDS.user, role: 'user', scope_mode: 'all' }],
  [IDS.outOfScopeUser, { id: IDS.outOfScopeUser, role: 'user', scope_mode: 'all' }],
  [IDS.adminAll, { id: IDS.adminAll, role: 'admin', scope_mode: 'all' }],
  [IDS.adminAssigned, { id: IDS.adminAssigned, role: 'admin', scope_mode: 'assigned' }],
  [IDS.superAdmin, { id: IDS.superAdmin, role: 'super_admin', scope_mode: 'all' }]
])

const mockIsUsingMemoryFallback = vi.fn(() => false)
const mockQuery = vi.fn()
const mockRecordAuditLog = vi.fn(async () => {})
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
  isUsingMemoryFallback: () => mockIsUsingMemoryFallback(),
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

vi.mock('../src/services/auditService.js', () => ({
  recordAuditLog: (...args: unknown[]) => mockRecordAuditLog(...args)
}))

vi.mock('../src/services/attendanceScheduleService.js', async () => {
  const actual = await vi.importActual<typeof import('../src/services/attendanceScheduleService.js')>(
    '../src/services/attendanceScheduleService.js'
  )
  return {
    ...actual,
    getSchedule: () => mockGetSchedule()
  }
})

import { createApp } from '../src/app.js'
import { signAccessToken } from '../src/services/authService.js'

function tok(id: string, role: 'user' | 'admin' | 'super_admin'): string {
  return signAccessToken({ sub: id, did: `dev-${id}`, role }).token
}

describe('activityCategoryRoutes', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-10T10:00:00.000Z'))
    mockIsUsingMemoryFallback.mockReturnValue(false)
    mockQuery.mockResolvedValue({ rows: [], rowCount: 0 })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('enforces role matrix and assigned-scope rules across GET/PUT categories and summary', async () => {
    const app = createApp()
    const userTok = tok(IDS.user, 'user')
    const adminAllTok = tok(IDS.adminAll, 'admin')
    const adminAssignedTok = tok(IDS.adminAssigned, 'admin')
    const superTok = tok(IDS.superAdmin, 'super_admin')

    // user gets 403 on all 3 endpoints
    expect(
      (await request(app).get('/api/activity/categories').set('Authorization', `Bearer ${userTok}`)).status
    ).toBe(403)
    expect(
      (
        await request(app)
          .put('/api/activity/categories')
          .set('Authorization', `Bearer ${userTok}`)
          .send({ target_value: 'Code', category: 'productive' })
      ).status
    ).toBe(403)
    expect(
      (
        await request(app)
          .get(`/api/activity/users/${IDS.user}/summary`)
          .set('Authorization', `Bearer ${userTok}`)
      ).status
    ).toBe(403)

    // admin (both all and assigned) gets 403 on PUT /categories (super_admin only)
    expect(
      (
        await request(app)
          .put('/api/activity/categories')
          .set('Authorization', `Bearer ${adminAllTok}`)
          .send({ target_value: 'Code', category: 'productive' })
      ).status
    ).toBe(403)

    expect(
      (
        await request(app)
          .put('/api/activity/categories')
          .set('Authorization', `Bearer ${adminAssignedTok}`)
          .send({ target_value: 'Code', category: 'productive' })
      ).status
    ).toBe(403)

    // assigned-scope admin gets 200 on GET /categories with scope filter + stopped entries + 90 days + saved_rules in SQL
    mockQuery.mockResolvedValueOnce({ rows: [] })
    const scopedCats = await request(app)
      .get('/api/activity/categories')
      .set('Authorization', `Bearer ${adminAssignedTok}`)
    expect(scopedCats.status).toBe(200)
    const [catSql, catParams] = mockQuery.mock.calls[0]
    expect(catSql).toContain("INTERVAL '90 days'")
    expect(catSql).toContain('saved_rules')
    expect(catSql).toContain("t.status = 'stopped'")
    expect(catSql).toContain('t.ended_at IS NOT NULL')
    expect(catSql).toContain('t.user_id = $1 OR u.admin_id = $1')
    expect(catParams).toEqual([IDS.adminAssigned])

    // assigned-scope admin gets 403 for out-of-scope user summary
    mockQuery.mockResolvedValueOnce({ rows: [], rowCount: 0 })
    const outRes = await request(app)
      .get(`/api/activity/users/${IDS.outOfScopeUser}/summary`)
      .set('Authorization', `Bearer ${adminAssignedTok}`)
    expect(outRes.status).toBe(403)

    // admin(all) and super_admin get 200 on summary and categories
    mockQuery.mockResolvedValueOnce({ rows: [] })
    expect(
      (
        await request(app)
          .get(`/api/activity/users/${IDS.user}/summary`)
          .set('Authorization', `Bearer ${adminAllTok}`)
      ).status
    ).toBe(200)

    mockQuery.mockResolvedValueOnce({ rows: [] })
    expect(
      (
        await request(app)
          .get(`/api/activity/users/${IDS.user}/summary`)
          .set('Authorization', `Bearer ${superTok}`)
      ).status
    ).toBe(200)
  })

  it('rejects partial from/to and date ranges over 92 days with 400', async () => {
    const app = createApp()
    const adminTok = tok(IDS.adminAll, 'admin')

    const onlyFrom = await request(app)
      .get(`/api/activity/users/${IDS.user}/summary?from=2026-12-01`)
      .set('Authorization', `Bearer ${adminTok}`)
    expect(onlyFrom.status).toBe(400)

    const tooLong = await request(app)
      .get(`/api/activity/users/${IDS.user}/summary?from=2026-01-01&to=2026-06-01`)
      .set('Authorization', `Bearer ${adminTok}`)
    expect(tooLong.status).toBe(400)
  })

  it('keeps unruled apps unclassified (nullable category, rule_exists=false), filters stopped entries, and allows super_admin PUT', async () => {
    const app = createApp()
    const adminTok = tok(IDS.adminAll, 'admin')
    const superTok = tok(IDS.superAdmin, 'super_admin')

    // 1. Unruled app has category: null, rule_exists: false -> unclassified_ms (not neutral_ms)
    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          app_name: 'Code',
          normalized_app: 'code',
          category: null,
          rule_exists: false,
          total_ms: '3600000'
        },
        {
          app_name: 'YouTube',
          normalized_app: 'youtube',
          category: 'neutral',
          rule_exists: true,
          total_ms: '1800000'
        }
      ]
    })

    const initialRes = await request(app)
      .get(`/api/activity/users/${IDS.user}/summary?from=2026-12-10&to=2026-12-10`)
      .set('Authorization', `Bearer ${adminTok}`)

    expect(initialRes.status).toBe(200)
    const [summarySql] = mockQuery.mock.calls[0]
    expect(summarySql).toContain("t.status = 'stopped'")
    expect(summarySql).toContain('t.ended_at IS NOT NULL')
    expect(typeof initialRes.body.apps[0].total_ms).toBe('number')
    expect(initialRes.body.apps[0].total_ms).toBe(3_600_000)
    expect(initialRes.body.apps[0].category).toBeNull()
    expect(initialRes.body.apps[0].rule_exists).toBe(false)
    expect(initialRes.body.apps[1].rule_exists).toBe(true)
    expect(initialRes.body.category_totals).toEqual({
      productive_ms: 0,
      neutral_ms: 1_800_000,
      unclassified_ms: 3_600_000,
      unproductive_ms: 0
    })

    // 2. super_admin PUT /categories to mark Code productive
    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          id: 'rule-1',
          target_type: 'app',
          target_value: 'code',
          category: 'productive',
          updated_at: new Date('2026-12-10T10:00:00.000Z')
        }
      ]
    })
    const putRes = await request(app)
      .put('/api/activity/categories')
      .set('Authorization', `Bearer ${superTok}`)
      .send({ target_value: 'Code', category: 'productive' })
    expect(putRes.status).toBe(200)
    expect(putRes.body.rule.target_value).toBe('code')
    expect(putRes.body.rule.category).toBe('productive')

    // 3. Summary after category change reflects updated category_totals
    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          app_name: 'Code',
          normalized_app: 'code',
          category: 'productive',
          rule_exists: true,
          total_ms: '3600000'
        },
        {
          app_name: 'YouTube',
          normalized_app: 'youtube',
          category: 'unproductive',
          rule_exists: true,
          total_ms: '1800000'
        }
      ]
    })
    const updatedRes = await request(app)
      .get(`/api/activity/users/${IDS.user}/summary?from=2026-12-10&to=2026-12-10`)
      .set('Authorization', `Bearer ${adminTok}`)
    expect(updatedRes.status).toBe(200)
    expect(updatedRes.body.category_totals).toEqual({
      productive_ms: 3_600_000,
      neutral_ms: 0,
      unclassified_ms: 0,
      unproductive_ms: 1_800_000
    })

    // 4. super_admin reset to neutral via PUT with category: 'neutral'
    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          id: 'rule-1',
          target_type: 'app',
          target_value: 'code',
          category: 'neutral',
          updated_at: new Date('2026-12-10T10:05:00.000Z')
        }
      ]
    })
    const resetRes = await request(app)
      .put('/api/activity/categories')
      .set('Authorization', `Bearer ${superTok}`)
      .send({ target_value: 'Code', category: 'neutral' })
    expect(resetRes.status).toBe(200)
    expect(resetRes.body.rule.category).toBe('neutral')
  })
})
