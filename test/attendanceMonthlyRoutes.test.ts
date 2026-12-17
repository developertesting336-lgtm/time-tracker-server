import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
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

const mockIsUsingMemoryFallback = vi.fn(() => false)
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

vi.mock('../src/services/attendanceScheduleService.js', async () => {
  const actual = await vi.importActual<typeof import('../src/services/attendanceScheduleService.js')>(
    '../src/services/attendanceScheduleService.js'
  )
  return {
    ...actual,
    getSchedule: () => mockGetSchedule(),
    updateSchedule: vi.fn()
  }
})

import { createApp } from '../src/app.js'
import { signAccessToken } from '../src/services/authService.js'

function tok(id: string, role: 'user' | 'manager' | 'admin' | 'super_admin'): string {
  return signAccessToken({ sub: id, did: `dev-${id}`, role }).token
}

describe('GET /api/attendance/monthly', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers()
    // 2026-12-10 15:30 IST (Thursday)
    vi.setSystemTime(new Date('2026-12-10T10:00:00.000Z'))
    mockIsUsingMemoryFallback.mockReturnValue(false)
    mockQuery.mockResolvedValue({ rows: [{ total: '0' }] })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('enforces role matrix (user and manager 403; admin and super_admin 200) and 503 memory fallback', async () => {
    const app = createApp()
    mockQuery
      .mockResolvedValueOnce({ rows: [{ total: '0' }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ total: '0' }] })
      .mockResolvedValueOnce({ rows: [] })

    expect(
      (await request(app).get('/api/attendance/monthly').set('Authorization', `Bearer ${tok(IDS.user, 'user')}`)).status
    ).toBe(403)
    expect(
      (await request(app).get('/api/attendance/monthly').set('Authorization', `Bearer ${tok(IDS.manager, 'manager')}`)).status
    ).toBe(403)
    expect(
      (await request(app).get('/api/attendance/monthly').set('Authorization', `Bearer ${tok(IDS.adminAll, 'admin')}`)).status
    ).toBe(200)
    expect(
      (await request(app).get('/api/attendance/monthly').set('Authorization', `Bearer ${tok(IDS.superAdmin, 'super_admin')}`)).status
    ).toBe(200)

    mockIsUsingMemoryFallback.mockReturnValue(true)
    expect(
      (await request(app).get('/api/attendance/monthly').set('Authorization', `Bearer ${tok(IDS.adminAll, 'admin')}`)).status
    ).toBe(503)
  })

  it('defaults to current month in schedule timezone and rejects invalid/future months with 400', async () => {
    const app = createApp()
    // 2026-11-30T20:00:00Z = 2026-12-01 01:30 IST
    vi.setSystemTime(new Date('2026-11-30T20:00:00.000Z'))
    const adminTok = tok(IDS.adminAll, 'admin')

    mockQuery
      .mockResolvedValueOnce({ rows: [{ total: '0' }] })
      .mockResolvedValueOnce({ rows: [] })

    const res = await request(app)
      .get('/api/attendance/monthly')
      .set('Authorization', `Bearer ${adminTok}`)
    expect(res.status).toBe(200)
    expect(res.body.month).toBe('2026-12')
    expect(res.body.from).toBe('2026-12-01')
    expect(res.body.to).toBe('2026-12-31')
    expect(res.body.items).toEqual([])

    expect(
      (
        await request(app)
          .get('/api/attendance/monthly?month=2027-01')
          .set('Authorization', `Bearer ${adminTok}`)
      ).status
    ).toBe(400)
    expect(
      (
        await request(app)
          .get('/api/attendance/monthly?month=2026-13')
          .set('Authorization', `Bearer ${adminTok}`)
      ).status
    ).toBe(400)
  })

  it('pages users before aggregate query, passes only page IDs, and applies scope only for assigned admins', async () => {
    const app = createApp()

    mockQuery
      .mockResolvedValueOnce({ rows: [{ total: '3' }] })
      .mockResolvedValueOnce({
        rows: [
          {
            user_id: 'u-page-1',
            user_name: 'Alice',
            user_email: 'alice@example.com',
            created_local_date: '2026-01-01'
          }
        ]
      })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] }) // leave
      .mockResolvedValueOnce({ rows: [] }) // holidays

    const assignedRes = await request(app)
      .get('/api/attendance/monthly?month=2026-02&limit=1&offset=1')
      .set('Authorization', `Bearer ${tok(IDS.adminAssigned, 'admin')}`)
    expect(assignedRes.status).toBe(200)
    expect(assignedRes.body.total).toBe(3)
    expect(assignedRes.body.from).toBe('2026-02-01')
    expect(assignedRes.body.to).toBe('2026-02-28')
    // 2026-02 has 20 Mon-Fri working days
    expect(assignedRes.body.items[0].working_days).toBe(20)
    expect(assignedRes.body.items[0].absences).toBe(20)

    const [countSql] = mockQuery.mock.calls[0] as [string, unknown[]]
    expect(countSql).toContain('u.admin_id = $3')

    const [aggSql, aggParams] = mockQuery.mock.calls[2] as [string, unknown[]]
    expect(aggSql).toContain('t.user_id = ANY($1::uuid[])')
    expect(aggParams[0]).toEqual(['u-page-1'])

    // Scope 'all' admin has no u.admin_id filter
    mockQuery
      .mockResolvedValueOnce({ rows: [{ total: '0' }] })
      .mockResolvedValueOnce({ rows: [] })
    await request(app)
      .get('/api/attendance/monthly?month=2026-01')
      .set('Authorization', `Bearer ${tok(IDS.adminAll, 'admin')}`)
    const [allCountSql] = mockQuery.mock.calls[5] as [string, unknown[]]
    expect(allCountSql).not.toContain('u.admin_id =')
  })

  it('computes mid-month creation, today before end_time, late, early, absent, overtime, and off-day hours accurately', async () => {
    const app = createApp()
    const adminTok = tok(IDS.adminAll, 'admin')

    // System time: 2026-12-10 15:30 IST (Thursday, before 18:00 end_time)
    // User created 2026-12-05 (Saturday). Working days up to 2026-12-10: Mon 7, Tue 8, Wed 9, Thu 10 (4 working days).
    // Off days: Sat 5, Sun 6.
    mockQuery
      .mockResolvedValueOnce({ rows: [{ total: '1' }] })
      .mockResolvedValueOnce({
        rows: [
          {
            user_id: 'u-mid',
            user_name: 'Mid Month',
            user_email: 'mid@example.com',
            created_local_date: '2026-12-05'
          }
        ]
      })
      .mockResolvedValueOnce({
        rows: [
          // Sun Dec 6 (off_day): 2h work -> goes to total_duration_ms and off_day_ms, NOT overtime_ms
          {
            user_id: 'u-mid',
            local_date: '2026-12-06',
            first_qualifying_started_at: '2026-12-06T04:30:00.000Z',
            last_qualifying_ended_at: '2026-12-06T06:30:00.000Z',
            all_stopped_duration_ms: String(2 * 3600_000),
            has_open_entry: false,
            earliest_open_started_at: null
          },
          // Mon Dec 7: Late (09:30 IST = 04:00Z) + Overtime (9h)
          {
            user_id: 'u-mid',
            local_date: '2026-12-07',
            first_qualifying_started_at: '2026-12-07T04:00:00.000Z',
            last_qualifying_ended_at: '2026-12-07T13:00:00.000Z',
            all_stopped_duration_ms: String(9 * 3600_000),
            has_open_entry: false,
            earliest_open_started_at: null
          },
          // Tue Dec 8: Early departure (09:00 IST = 03:30Z, 17:00 IST = 11:30Z), 7h
          {
            user_id: 'u-mid',
            local_date: '2026-12-08',
            first_qualifying_started_at: '2026-12-08T03:30:00.000Z',
            last_qualifying_ended_at: '2026-12-08T11:30:00.000Z',
            all_stopped_duration_ms: String(7 * 3600_000),
            has_open_entry: false,
            earliest_open_started_at: null
          }
          // Wed Dec 9: no rows -> absent
          // Thu Dec 10 (today before 18:00): no rows -> not_checked_in (NOT absent)
        ]
      })
      .mockResolvedValueOnce({ rows: [] }) // leave
      .mockResolvedValueOnce({ rows: [] }) // holidays

    const res = await request(app)
      .get('/api/attendance/monthly?month=2026-12')
      .set('Authorization', `Bearer ${adminTok}`)

    expect(res.status).toBe(200)
    expect(res.body.from).toBe('2026-12-01')
    expect(res.body.to).toBe('2026-12-31')
    expect(res.body.items[0]).toEqual({
      user_id: 'u-mid',
      user_name: 'Mid Month',
      user_email: 'mid@example.com',
      working_days: 4,
      days_present: 2,
      late_days: 1,
      early_departures: 1,
      absences: 1,
      incomplete_days: 0,
      total_duration_ms: 18 * 3600_000,
      overtime_ms: 1 * 3600_000,
      off_day_ms: 2 * 3600_000,
      leave_days: {
        casual: 0,
        sick: 0,
        paid: 0,
        unpaid: 0,
        total: 0
      },
      unpaid_leave_days: 0
    })
  })

  it('handles DST month (America/New_York, 2026-03) with accurate UTC bounds and spring-forward day grouping', async () => {
    mockGetSchedule.mockResolvedValueOnce({
      start_time: '09:00',
      end_time: '18:00',
      grace_minutes: 15,
      working_days: [1, 2, 3, 4, 5],
      timezone: 'America/New_York',
      standard_daily_minutes: 480,
      min_entry_seconds: 60,
      updated_at: null
    })
    const app = createApp()
    const adminTok = tok(IDS.adminAll, 'admin')

    mockQuery
      .mockResolvedValueOnce({ rows: [{ total: '1' }] })
      .mockResolvedValueOnce({
        rows: [
          {
            user_id: 'u-ny',
            user_name: 'NY User',
            user_email: 'ny@example.com',
            created_local_date: '2026-01-01'
          }
        ]
      })
      .mockResolvedValueOnce({
        rows: [
          // 2026-03-08 (Sunday, DST spring-forward): 03:00 EDT = 07:00Z, 2h off-day work
          {
            user_id: 'u-ny',
            local_date: '2026-03-08',
            first_qualifying_started_at: '2026-03-08T07:00:00.000Z',
            last_qualifying_ended_at: '2026-03-08T09:00:00.000Z',
            all_stopped_duration_ms: String(2 * 3600_000),
            has_open_entry: false,
            earliest_open_started_at: null
          },
          // 2026-03-09 (Monday, EDT UTC-4): 09:00 EDT = 13:00Z, 18:00 EDT = 22:00Z
          {
            user_id: 'u-ny',
            local_date: '2026-03-09',
            first_qualifying_started_at: '2026-03-09T13:00:00.000Z',
            last_qualifying_ended_at: '2026-03-09T22:00:00.000Z',
            all_stopped_duration_ms: String(8 * 3600_000),
            has_open_entry: false,
            earliest_open_started_at: null
          }
        ]
      })
      .mockResolvedValueOnce({ rows: [] }) // leave
      .mockResolvedValueOnce({ rows: [] }) // holidays

    const res = await request(app)
      .get('/api/attendance/monthly?month=2026-03')
      .set('Authorization', `Bearer ${adminTok}`)

    expect(res.status).toBe(200)
    expect(res.body.from).toBe('2026-03-01')
    expect(res.body.to).toBe('2026-03-31')

    // Verify UTC bounds of America/New_York March 2026 (EST UTC-5 start -> EDT UTC-4 end)
    const [, aggParams] = mockQuery.mock.calls[2] as [string, unknown[]]
    expect((aggParams[1] as Date).toISOString()).toBe('2026-03-01T05:00:00.000Z')
    expect((aggParams[2] as Date).toISOString()).toBe('2026-04-01T03:59:59.999Z')
    expect(aggParams[3]).toBe('America/New_York')

    expect(res.body.items[0]).toMatchObject({
      working_days: 22,
      days_present: 1,
      late_days: 0,
      early_departures: 0,
      absences: 21,
      off_day_ms: 2 * 3600_000,
      total_duration_ms: 10 * 3600_000
    })
  })
})
