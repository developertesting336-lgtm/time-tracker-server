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
  timezone: 'UTC',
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

describe('GET /api/attendance/alerts & /alerts/summary', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers()
    // 2026-12-10 10:00:00 UTC (Thursday, past 09:15 grace)
    vi.setSystemTime(new Date('2026-12-10T10:00:00.000Z'))
    mockIsUsingMemoryFallback.mockReturnValue(false)
    mockQuery.mockResolvedValue({ rows: [] })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('enforces role matrix (user and manager 403; admin and super_admin 200) and 503 memory fallback', async () => {
    const app = createApp()

    for (const path of ['/api/attendance/alerts', '/api/attendance/alerts/summary']) {
      expect(
        (await request(app).get(path).set('Authorization', `Bearer ${tok(IDS.user, 'user')}`)).status
      ).toBe(403)
      expect(
        (await request(app).get(path).set('Authorization', `Bearer ${tok(IDS.manager, 'manager')}`)).status
      ).toBe(403)
      expect(
        (await request(app).get(path).set('Authorization', `Bearer ${tok(IDS.adminAll, 'admin')}`)).status
      ).toBe(200)
      expect(
        (await request(app).get(path).set('Authorization', `Bearer ${tok(IDS.superAdmin, 'super_admin')}`)).status
      ).toBe(200)
    }

    mockIsUsingMemoryFallback.mockReturnValue(true)
    expect(
      (await request(app).get('/api/attendance/alerts').set('Authorization', `Bearer ${tok(IDS.adminAll, 'admin')}`)).status
    ).toBe(503)
    expect(
      (await request(app).get('/api/attendance/alerts/summary').set('Authorization', `Bearer ${tok(IDS.adminAll, 'admin')}`)).status
    ).toBe(503)
  })

  it('today before start+grace gives no alerts; after start+grace gives not_checked_in; after end_time gives absent', async () => {
    const app = createApp()
    const emptyUserRow = {
      user_id: 'u-1',
      user_name: 'Alice',
      user_email: 'alice@example.com',
      first_qualifying_started_at: null,
      last_qualifying_ended_at: null,
      all_stopped_duration_ms: '0',
      has_open_entry: false,
      earliest_open_started_at: null
    }

    // 09:15:00 UTC -> not past start+grace -> 0 alerts
    vi.setSystemTime(new Date('2026-12-10T09:15:00.000Z'))
    mockQuery.mockResolvedValueOnce({ rows: [emptyUserRow] })
    const beforeGrace = await request(app)
      .get('/api/attendance/alerts')
      .set('Authorization', `Bearer ${tok(IDS.adminAll, 'admin')}`)
    expect(beforeGrace.status).toBe(200)
    expect(beforeGrace.body.count).toBe(0)
    expect(beforeGrace.body.items).toEqual([])

    // 09:15:01 UTC -> past start+grace -> not_checked_in
    vi.setSystemTime(new Date('2026-12-10T09:15:01.000Z'))
    mockQuery.mockResolvedValueOnce({ rows: [emptyUserRow] })
    const afterGrace = await request(app)
      .get('/api/attendance/alerts')
      .set('Authorization', `Bearer ${tok(IDS.adminAll, 'admin')}`)
    expect(afterGrace.status).toBe(200)
    expect(afterGrace.body.count).toBe(1)
    expect(afterGrace.body.items[0].reason).toBe('not_checked_in')

    // 18:00:00 UTC -> at/after end_time -> absent
    vi.setSystemTime(new Date('2026-12-10T18:00:00.000Z'))
    mockQuery.mockResolvedValueOnce({ rows: [emptyUserRow] })
    const afterEnd = await request(app)
      .get('/api/attendance/alerts')
      .set('Authorization', `Bearer ${tok(IDS.adminAll, 'admin')}`)
    expect(afterEnd.status).toBe(200)
    expect(afterEnd.body.count).toBe(1)
    expect(afterEnd.body.items[0].reason).toBe('absent')
  })

  it('past date flags absent and incomplete; excludes present/late/in_progress/off_day; sorts and pages; summary count matches', async () => {
    const app = createApp()
    const adminTok = tok(IDS.adminAll, 'admin')

    const pastRows = [
      {
        user_id: 'u-present',
        user_name: 'Present',
        user_email: 'p@example.com',
        first_qualifying_started_at: '2026-12-09T09:00:00.000Z',
        last_qualifying_ended_at: '2026-12-09T18:00:00.000Z',
        all_stopped_duration_ms: String(8 * 3600_000),
        has_open_entry: false,
        earliest_open_started_at: null
      },
      {
        user_id: 'u-late',
        user_name: 'Late',
        user_email: 'l@example.com',
        first_qualifying_started_at: '2026-12-09T09:30:00.000Z',
        last_qualifying_ended_at: '2026-12-09T18:00:00.000Z',
        all_stopped_duration_ms: String(8 * 3600_000),
        has_open_entry: false,
        earliest_open_started_at: null
      },
      {
        user_id: 'u-incomplete',
        user_name: 'Incomp',
        user_email: 'inc@example.com',
        first_qualifying_started_at: null,
        last_qualifying_ended_at: null,
        all_stopped_duration_ms: '0',
        has_open_entry: true,
        earliest_open_started_at: '2026-12-09T09:00:00.000Z'
      },
      {
        user_id: 'u-absent',
        user_name: 'Absent',
        user_email: 'abs@example.com',
        first_qualifying_started_at: null,
        last_qualifying_ended_at: null,
        all_stopped_duration_ms: '0',
        has_open_entry: false,
        earliest_open_started_at: null
      }
    ]

    mockQuery.mockResolvedValueOnce({ rows: pastRows })
    const pagedRes = await request(app)
      .get('/api/attendance/alerts?date=2026-12-09&limit=1&offset=1')
      .set('Authorization', `Bearer ${adminTok}`)
    expect(pagedRes.status).toBe(200)
    expect(pagedRes.body.count).toBe(2)
    expect(pagedRes.body.total).toBe(2)
    // Order: absent first, then incomplete -> offset 1 returns incomplete
    expect(pagedRes.body.items).toHaveLength(1)
    expect(pagedRes.body.items[0]).toMatchObject({ user_id: 'u-incomplete', reason: 'incomplete' })

    mockQuery.mockResolvedValueOnce({ rows: pastRows })
    const summaryRes = await request(app)
      .get('/api/attendance/alerts/summary?date=2026-12-09')
      .set('Authorization', `Bearer ${adminTok}`)
    expect(summaryRes.status).toBe(200)
    expect(summaryRes.body).toEqual({ date: '2026-12-09', count: 2 })

    // Off day (2026-12-06 Sunday): no alerts even with no rows
    mockQuery.mockResolvedValueOnce({ rows: [pastRows[3]] })
    const offRes = await request(app)
      .get('/api/attendance/alerts?date=2026-12-06')
      .set('Authorization', `Bearer ${adminTok}`)
    expect(offRes.status).toBe(200)
    expect(offRes.body.count).toBe(0)

    // Today in_progress gives no alert
    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          ...pastRows[2],
          earliest_open_started_at: '2026-12-10T09:00:00.000Z'
        }
      ]
    })
    const inProgRes = await request(app)
      .get('/api/attendance/alerts?date=2026-12-10')
      .set('Authorization', `Bearer ${adminTok}`)
    expect(inProgRes.status).toBe(200)
    expect(inProgRes.body.count).toBe(0)
  })

  it('applies scope condition only for assigned admins and rejects future date with 400', async () => {
    const app = createApp()

    await request(app)
      .get('/api/attendance/alerts?date=2026-12-09')
      .set('Authorization', `Bearer ${tok(IDS.adminAssigned, 'admin')}`)
    const [assignedSql] = mockQuery.mock.calls[0] as [string, unknown[]]
    expect(assignedSql).toContain('u.admin_id = $6')

    const futureRes = await request(app)
      .get('/api/attendance/alerts?date=2026-12-11')
      .set('Authorization', `Bearer ${tok(IDS.adminAll, 'admin')}`)
    expect(futureRes.status).toBe(400)
  })
})
