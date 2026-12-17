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

describe('GET /api/attendance/daily', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers()
    // 2026-12-10T10:00:00Z = 2026-12-10 15:30 IST (Thursday)
    vi.setSystemTime(new Date('2026-12-10T10:00:00.000Z'))
    mockIsUsingMemoryFallback.mockReturnValue(false)
    mockQuery.mockResolvedValue({ rows: [] })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('enforces role matrix (user and manager 403; admin and super_admin 200)', async () => {
    const app = createApp()

    expect(
      (await request(app).get('/api/attendance/daily').set('Authorization', `Bearer ${tok(IDS.user, 'user')}`)).status
    ).toBe(403)
    expect(
      (await request(app).get('/api/attendance/daily').set('Authorization', `Bearer ${tok(IDS.manager, 'manager')}`)).status
    ).toBe(403)
    expect(
      (await request(app).get('/api/attendance/daily').set('Authorization', `Bearer ${tok(IDS.adminAll, 'admin')}`)).status
    ).toBe(200)
    expect(
      (await request(app).get('/api/attendance/daily').set('Authorization', `Bearer ${tok(IDS.superAdmin, 'super_admin')}`)).status
    ).toBe(200)
  })

  it('defaults to today in schedule timezone, rejects future and malformed dates with 400, and returns empty items when no rows', async () => {
    const app = createApp()

    // At 2026-12-10T20:00:00Z it is 2026-12-11 01:30 IST in Asia/Kolkata
    vi.setSystemTime(new Date('2026-12-10T20:00:00.000Z'))
    const adminTok = tok(IDS.adminAll, 'admin')
    const defRes = await request(app)
      .get('/api/attendance/daily')
      .set('Authorization', `Bearer ${adminTok}`)
    expect(defRes.status).toBe(200)
    expect(defRes.body.date).toBe('2026-12-11')
    expect(defRes.body.items).toEqual([])
    expect(defRes.body.total).toBe(0)

    const futureRes = await request(app)
      .get('/api/attendance/daily?date=2026-12-12')
      .set('Authorization', `Bearer ${adminTok}`)
    expect(futureRes.status).toBe(400)

    const badRes = await request(app)
      .get('/api/attendance/daily?date=2026-02-30')
      .set('Authorization', `Bearer ${adminTok}`)
    expect(badRes.status).toBe(400)
  })

  it('includes UTC bounds, min-entry filter, created_at filter, and assigned-admin scope only for assigned admins', async () => {
    const app = createApp()

    await request(app)
      .get('/api/attendance/daily?date=2026-12-09')
      .set('Authorization', `Bearer ${tok(IDS.adminAll, 'admin')}`)

    const [allSql, allParams] = mockQuery.mock.calls[0] as [string, unknown[]]
    expect(allSql).toContain('t.started_at >= $1')
    expect(allSql).toContain('t.started_at <= $2')
    expect(allSql).toContain('t.duration_ms >= $3')
    expect(allSql).toContain('(u.created_at AT TIME ZONE $4)::date <= $5::date')
    expect(allSql).not.toContain('u.admin_id =')
    expect(allParams[2]).toBe(60_000)

    await request(app)
      .get('/api/attendance/daily?date=2026-12-09')
      .set('Authorization', `Bearer ${tok(IDS.adminAssigned, 'admin')}`)

    const [assignedSql, assignedParams] = mockQuery.mock.calls[1] as [string, unknown[]]
    expect(assignedSql).toContain('u.admin_id = $6')
    expect(assignedParams[5]).toBe(IDS.adminAssigned)
  })

  it('computes summary counts over all scoped users before status filter and paging, and sorts check-ins nulls last', async () => {
    const app = createApp()
    const adminTok = tok(IDS.adminAll, 'admin')

    // Past working day: 2026-12-09 (Wednesday)
    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          user_id: 'u-absent',
          user_name: 'Alice',
          user_email: 'alice@example.com',
          first_qualifying_started_at: null,
          last_qualifying_ended_at: null,
          all_stopped_duration_ms: '0',
          has_open_entry: false,
          earliest_open_started_at: null
        },
        {
          user_id: 'u-late-1',
          user_name: 'Zara',
          user_email: 'zara@example.com',
          // 09:30 IST = 04:00Z
          first_qualifying_started_at: '2026-12-09T04:00:00.000Z',
          last_qualifying_ended_at: '2026-12-09T13:00:00.000Z',
          all_stopped_duration_ms: String(8 * 3600_000),
          has_open_entry: false,
          earliest_open_started_at: null
        },
        {
          user_id: 'u-late-2',
          user_name: 'Bob',
          user_email: 'bob@example.com',
          // 09:20 IST = 03:50Z (earlier check-in than Zara)
          first_qualifying_started_at: '2026-12-09T03:50:00.000Z',
          last_qualifying_ended_at: '2026-12-09T13:00:00.000Z',
          all_stopped_duration_ms: String(8 * 3600_000),
          has_open_entry: false,
          earliest_open_started_at: null
        }
      ]
    })

    // Filter status=late with limit=1&offset=1
    const res = await request(app)
      .get('/api/attendance/daily?date=2026-12-09&status=late&limit=1&offset=1')
      .set('Authorization', `Bearer ${adminTok}`)

    expect(res.status).toBe(200)
    // Summary covers all 3 scoped users (2 late, 1 absent), ignoring status filter & paging
    expect(res.body.summary).toEqual({
      present: 0,
      late: 2,
      early_departure: 0,
      late_early: 0,
      absent: 1,
      not_checked_in: 0,
      in_progress: 0,
      incomplete: 0,
      off_day: 0,
      holiday: 0,
      on_leave: 0,
      half_day_leave: 0,
      early_arrival: 0,
      checked_in: 2,
      total: 3
    })
    // Filtered total is 2; offset=1 limit=1 returns Zara (Bob is 03:50Z, Zara is 04:00Z)
    expect(res.body.total).toBe(2)
    expect(res.body.items).toHaveLength(1)
    expect(res.body.items[0].user_id).toBe('u-late-1')
  })

  it('buckets near-midnight IST timestamps into the IST local day and returns ISO-8601 Z timestamps', async () => {
    // 2026-12-10T19:00:00.000Z is 2026-12-11 00:30:00 IST (Asia/Kolkata, +05:30)
    // 2026-12-11T12:45:00.000Z is 2026-12-11 18:15:00 IST
    vi.setSystemTime(new Date('2026-12-11T14:00:00.000Z'))
    const app = createApp()
    const adminTok = tok(IDS.adminAll, 'admin')
    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          user_id: IDS.user,
          user_name: 'IST Midnight User',
          user_email: 'ist@example.com',
          first_qualifying_started_at: '2026-12-10T19:00:00.000Z',
          last_qualifying_ended_at: '2026-12-11T12:45:00.000Z',
          all_stopped_duration_ms: String(9 * 3600_000),
          has_open_entry: false,
          earliest_open_started_at: null
        }
      ]
    })

    const res = await request(app)
      .get('/api/attendance/daily?date=2026-12-11')
      .set('Authorization', `Bearer ${adminTok}`)

    expect(res.status).toBe(200)
    expect(res.body.date).toBe('2026-12-11')
    expect(res.body.items).toHaveLength(1)
    expect(res.body.items[0].first_check_in).toBe('2026-12-10T19:00:00.000Z')
    expect(res.body.items[0].last_check_out).toBe('2026-12-11T12:45:00.000Z')
    expect(res.body.items[0].status).toBe('present')

    // Verify the UTC range passed to PostgreSQL spans 2026-12-11 00:00 IST to 23:59:59.999 IST
    const [, params] = mockQuery.mock.calls[0]
    expect((params[0] as Date).toISOString()).toBe('2026-12-10T18:30:00.000Z')
    expect((params[1] as Date).toISOString()).toBe('2026-12-11T18:29:59.999Z')
  })

  it('includes users of all four roles (super_admin, admin, manager, user/employee) without a role filter', async () => {
    const app = createApp()
    const adminTok = tok(IDS.adminAll, 'admin')

    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          user_id: IDS.superAdmin,
          user_name: 'Super Admin',
          user_email: 'super@example.com',
          first_qualifying_started_at: '2026-12-10T03:30:00.000Z',
          last_qualifying_ended_at: '2026-12-10T12:30:00.000Z',
          all_stopped_duration_ms: String(8 * 3600_000),
          has_open_entry: false,
          earliest_open_started_at: null
        },
        {
          user_id: IDS.adminAll,
          user_name: 'Admin User',
          user_email: 'admin@example.com',
          first_qualifying_started_at: '2026-12-10T03:35:00.000Z',
          last_qualifying_ended_at: '2026-12-10T12:35:00.000Z',
          all_stopped_duration_ms: String(8 * 3600_000),
          has_open_entry: false,
          earliest_open_started_at: null
        },
        {
          user_id: IDS.manager,
          user_name: 'Manager User',
          user_email: 'manager@example.com',
          first_qualifying_started_at: '2026-12-10T03:40:00.000Z',
          last_qualifying_ended_at: '2026-12-10T12:40:00.000Z',
          all_stopped_duration_ms: String(8 * 3600_000),
          has_open_entry: false,
          earliest_open_started_at: null
        },
        {
          user_id: IDS.user,
          user_name: 'Employee User',
          user_email: 'employee@example.com',
          first_qualifying_started_at: '2026-12-10T03:45:00.000Z',
          last_qualifying_ended_at: '2026-12-10T12:45:00.000Z',
          all_stopped_duration_ms: String(8 * 3600_000),
          has_open_entry: false,
          earliest_open_started_at: null
        }
      ]
    })

    const res = await request(app)
      .get('/api/attendance/daily?date=2026-12-10')
      .set('Authorization', `Bearer ${adminTok}`)

    expect(res.status).toBe(200)
    expect(res.body.total).toBe(4)
    expect(res.body.items.map((i: { user_id: string }) => i.user_id)).toEqual([
      IDS.superAdmin,
      IDS.adminAll,
      IDS.manager,
      IDS.user
    ])

    const [sql] = mockQuery.mock.calls[0]
    expect(sql).not.toMatch(/u\.role\s+IN/i)
  })

  it('computes early_arrival_minutes and summary.early_arrival with string working_days and Asia/Calcutta', async () => {
    // 2026-12-10 is Thursday (ISO weekday 4)
    vi.setSystemTime(new Date('2026-12-10T14:00:00.000Z'))
    mockGetSchedule.mockResolvedValueOnce({
      start_time: '09:00',
      end_time: '18:00',
      grace_minutes: 15,
      working_days: ['1', '2', '3', '4', '5'] as unknown as number[],
      timezone: 'Asia/Calcutta',
      standard_daily_minutes: 480,
      min_entry_seconds: 60,
      updated_at: null
    })

    const app = createApp()
    const adminTok = tok(IDS.adminAll, 'admin')

    // 08:00 IST = 02:30Z, 10:00 IST = 04:30Z, 18:15 IST = 12:45Z
    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          user_id: IDS.user,
          user_name: 'Early User 1',
          user_email: 'early1@example.com',
          first_qualifying_started_at: '2026-12-10T02:30:00.000Z',
          last_qualifying_ended_at: '2026-12-10T12:45:00.000Z',
          all_stopped_duration_ms: String(9 * 3600_000),
          has_open_entry: false,
          earliest_open_started_at: null
        },
        {
          user_id: IDS.manager,
          user_name: 'Early User 2',
          user_email: 'early2@example.com',
          first_qualifying_started_at: '2026-12-10T02:30:00.000Z',
          last_qualifying_ended_at: '2026-12-10T12:45:00.000Z',
          all_stopped_duration_ms: String(9 * 3600_000),
          has_open_entry: false,
          earliest_open_started_at: null
        },
        {
          user_id: IDS.adminAll,
          user_name: 'Late User',
          user_email: 'late@example.com',
          first_qualifying_started_at: '2026-12-10T04:30:00.000Z',
          last_qualifying_ended_at: '2026-12-10T12:45:00.000Z',
          all_stopped_duration_ms: String(8 * 3600_000),
          has_open_entry: false,
          earliest_open_started_at: null
        }
      ]
    })

    const res = await request(app)
      .get('/api/attendance/daily?date=2026-12-10')
      .set('Authorization', `Bearer ${adminTok}`)

    expect(res.status).toBe(200)
    expect(res.body.schedule.timezone).toBe('Asia/Kolkata')
    expect(res.body.summary.early_arrival).toBe(2)
    expect(res.body.summary.late).toBe(1)
    expect(res.body.summary.present).toBe(2)

    const early1 = res.body.items.find((i: { user_id: string }) => i.user_id === IDS.user)
    const lateUser = res.body.items.find((i: { user_id: string }) => i.user_id === IDS.adminAll)
    expect(early1.early_arrival_minutes).toBe(60)
    expect(early1.status).toBe('present')
    expect(early1.is_late).toBe(false)
    expect(lateUser.early_arrival_minutes).toBe(0)
    expect(lateUser.status).toBe('late')
    expect(lateUser.is_late).toBe(true)
  })

  it('returns early_arrival_minutes 0 on Saturday off-day and 60 with in_progress when timer is running', async () => {
    const app = createApp()
    const adminTok = tok(IDS.adminAll, 'admin')

    // 2026-12-05 is Saturday (off_day)
    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          user_id: IDS.user,
          user_name: 'Saturday User',
          user_email: 'sat@example.com',
          first_qualifying_started_at: '2026-12-05T02:30:00.000Z',
          last_qualifying_ended_at: '2026-12-05T10:30:00.000Z',
          all_stopped_duration_ms: String(8 * 3600_000),
          has_open_entry: false,
          earliest_open_started_at: null
        }
      ]
    })

    const satRes = await request(app)
      .get('/api/attendance/daily?date=2026-12-05')
      .set('Authorization', `Bearer ${adminTok}`)

    expect(satRes.status).toBe(200)
    expect(satRes.body.summary.early_arrival).toBe(0)
    expect(satRes.body.items[0].status).toBe('off_day')
    expect(satRes.body.items[0].early_arrival_minutes).toBe(0)

    // 2026-12-10 (today) with running timer started at 08:00 IST (02:30Z)
    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          user_id: IDS.user,
          user_name: 'Running Early User',
          user_email: 'run@example.com',
          first_qualifying_started_at: null,
          last_qualifying_ended_at: null,
          all_stopped_duration_ms: '0',
          has_open_entry: true,
          earliest_open_started_at: '2026-12-10T02:30:00.000Z'
        }
      ]
    })

    const runRes = await request(app)
      .get('/api/attendance/daily?date=2026-12-10')
      .set('Authorization', `Bearer ${adminTok}`)

    expect(runRes.status).toBe(200)
    expect(runRes.body.summary.early_arrival).toBe(1)
    expect(runRes.body.items[0].status).toBe('in_progress')
    expect(runRes.body.items[0].early_arrival_minutes).toBe(60)
  })

  it('computes late_minutes for 10:00, 09:16, 09:15, 09:10, 08:00 IST, Saturday, and running timer at 10:00 IST', async () => {
    vi.setSystemTime(new Date('2026-12-10T14:00:00.000Z'))
    const app = createApp()
    const adminTok = tok(IDS.adminAll, 'admin')

    // Thursday 2026-12-10 (09:00–18:00 IST, grace 15):
    // 10:00 IST = 04:30Z, 09:16 IST = 03:46Z, 09:15 IST = 03:45Z, 09:10 IST = 03:40Z, 08:00 IST = 02:30Z
    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          user_id: IDS.superAdmin,
          user_name: 'Late 10:00',
          user_email: 'late1000@example.com',
          first_qualifying_started_at: '2026-12-10T04:30:00.000Z',
          last_qualifying_ended_at: '2026-12-10T12:45:00.000Z',
          all_stopped_duration_ms: String(8 * 3600_000),
          has_open_entry: false,
          earliest_open_started_at: null
        },
        {
          user_id: IDS.adminAll,
          user_name: 'Late 09:16',
          user_email: 'late0916@example.com',
          first_qualifying_started_at: '2026-12-10T03:46:00.000Z',
          last_qualifying_ended_at: '2026-12-10T12:45:00.000Z',
          all_stopped_duration_ms: String(8 * 3600_000),
          has_open_entry: false,
          earliest_open_started_at: null
        },
        {
          user_id: IDS.adminAssigned,
          user_name: 'Grace Edge 09:15',
          user_email: 'edge0915@example.com',
          first_qualifying_started_at: '2026-12-10T03:45:00.000Z',
          last_qualifying_ended_at: '2026-12-10T12:45:00.000Z',
          all_stopped_duration_ms: String(8 * 3600_000),
          has_open_entry: false,
          earliest_open_started_at: null
        },
        {
          user_id: IDS.manager,
          user_name: 'Inside Grace 09:10',
          user_email: 'grace0910@example.com',
          first_qualifying_started_at: '2026-12-10T03:40:00.000Z',
          last_qualifying_ended_at: '2026-12-10T12:45:00.000Z',
          all_stopped_duration_ms: String(8 * 3600_000),
          has_open_entry: false,
          earliest_open_started_at: null
        },
        {
          user_id: IDS.user,
          user_name: 'Early 08:00',
          user_email: 'early0800@example.com',
          first_qualifying_started_at: '2026-12-10T02:30:00.000Z',
          last_qualifying_ended_at: '2026-12-10T12:45:00.000Z',
          all_stopped_duration_ms: String(9 * 3600_000),
          has_open_entry: false,
          earliest_open_started_at: null
        }
      ]
    })

    const res = await request(app)
      .get('/api/attendance/daily?date=2026-12-10')
      .set('Authorization', `Bearer ${adminTok}`)

    expect(res.status).toBe(200)
    const byId = new Map(res.body.items.map((i: { user_id: string }) => [i.user_id, i]))
    expect(byId.get(IDS.superAdmin)).toMatchObject({ status: 'late', late_minutes: 60 })
    expect(byId.get(IDS.adminAll)).toMatchObject({ status: 'late', late_minutes: 16 })
    expect(byId.get(IDS.adminAssigned)).toMatchObject({ status: 'present', late_minutes: 0 })
    expect(byId.get(IDS.manager)).toMatchObject({ status: 'present', late_minutes: 0 })
    expect(byId.get(IDS.user)).toMatchObject({ status: 'present', late_minutes: 0 })

    // Saturday 2026-12-05 check-in at 10:00 IST -> off_day, late_minutes 0
    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          user_id: IDS.user,
          user_name: 'Sat Late',
          user_email: 'satlate@example.com',
          first_qualifying_started_at: '2026-12-05T04:30:00.000Z',
          last_qualifying_ended_at: '2026-12-05T12:45:00.000Z',
          all_stopped_duration_ms: String(8 * 3600_000),
          has_open_entry: false,
          earliest_open_started_at: null
        }
      ]
    })
    const satRes = await request(app)
      .get('/api/attendance/daily?date=2026-12-05')
      .set('Authorization', `Bearer ${adminTok}`)
    expect(satRes.status).toBe(200)
    expect(satRes.body.items[0]).toMatchObject({ status: 'off_day', late_minutes: 0 })

    // Running timer at 10:00 IST (today) -> status in_progress, late_minutes 60
    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          user_id: IDS.user,
          user_name: 'Running Late',
          user_email: 'runlate@example.com',
          first_qualifying_started_at: null,
          last_qualifying_ended_at: null,
          all_stopped_duration_ms: '0',
          has_open_entry: true,
          earliest_open_started_at: '2026-12-10T04:30:00.000Z'
        }
      ]
    })
    const runRes = await request(app)
      .get('/api/attendance/daily?date=2026-12-10')
      .set('Authorization', `Bearer ${adminTok}`)
    expect(runRes.status).toBe(200)
    expect(runRes.body.items[0]).toMatchObject({ status: 'in_progress', late_minutes: 60 })
  })

  it('counts checked_in across present, late and running-timer users, and excludes absent and off_day', async () => {
    vi.setSystemTime(new Date('2026-12-10T14:00:00.000Z'))
    const app = createApp()
    const adminTok = tok(IDS.adminAll, 'admin')

    // Thursday 2026-12-10: two 08:00 IST (present), one 10:00 IST (late), one no timer (absent)
    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          user_id: IDS.user,
          user_name: 'Present 1',
          user_email: 'p1@example.com',
          first_qualifying_started_at: '2026-12-10T02:30:00.000Z',
          last_qualifying_ended_at: '2026-12-10T12:45:00.000Z',
          all_stopped_duration_ms: String(9 * 3600_000),
          has_open_entry: false,
          earliest_open_started_at: null
        },
        {
          user_id: IDS.manager,
          user_name: 'Present 2',
          user_email: 'p2@example.com',
          first_qualifying_started_at: '2026-12-10T02:30:00.000Z',
          last_qualifying_ended_at: '2026-12-10T12:45:00.000Z',
          all_stopped_duration_ms: String(9 * 3600_000),
          has_open_entry: false,
          earliest_open_started_at: null
        },
        {
          user_id: IDS.adminAll,
          user_name: 'Late 10:00',
          user_email: 'late@example.com',
          first_qualifying_started_at: '2026-12-10T04:30:00.000Z',
          last_qualifying_ended_at: '2026-12-10T12:45:00.000Z',
          all_stopped_duration_ms: String(8 * 3600_000),
          has_open_entry: false,
          earliest_open_started_at: null
        },
        {
          user_id: IDS.superAdmin,
          user_name: 'No Timer',
          user_email: 'none@example.com',
          first_qualifying_started_at: null,
          last_qualifying_ended_at: null,
          all_stopped_duration_ms: '0',
          has_open_entry: false,
          earliest_open_started_at: null
        }
      ]
    })

    const res = await request(app)
      .get('/api/attendance/daily?date=2026-12-10')
      .set('Authorization', `Bearer ${adminTok}`)
    expect(res.status).toBe(200)
    expect(res.body.summary).toMatchObject({
      checked_in: 3,
      present: 2,
      late: 1,
      absent: 1,
      total: 4
    })

    // Running timer at 10:00 IST -> status in_progress, counts in checked_in
    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          user_id: IDS.user,
          user_name: 'Running 10:00',
          user_email: 'run10@example.com',
          first_qualifying_started_at: null,
          last_qualifying_ended_at: null,
          all_stopped_duration_ms: '0',
          has_open_entry: true,
          earliest_open_started_at: '2026-12-10T04:30:00.000Z'
        }
      ]
    })
    const runRes = await request(app)
      .get('/api/attendance/daily?date=2026-12-10')
      .set('Authorization', `Bearer ${adminTok}`)
    expect(runRes.status).toBe(200)
    expect(runRes.body.summary).toMatchObject({
      checked_in: 1,
      in_progress: 1,
      total: 1
    })

    // Saturday with check-in -> off_day, checked_in 0, total 1
    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          user_id: IDS.user,
          user_name: 'Sat Checkin',
          user_email: 'sat@example.com',
          first_qualifying_started_at: '2026-12-05T02:30:00.000Z',
          last_qualifying_ended_at: '2026-12-05T10:30:00.000Z',
          all_stopped_duration_ms: String(8 * 3600_000),
          has_open_entry: false,
          earliest_open_started_at: null
        }
      ]
    })
    const satRes = await request(app)
      .get('/api/attendance/daily?date=2026-12-05')
      .set('Authorization', `Bearer ${adminTok}`)
    expect(satRes.status).toBe(200)
    expect(satRes.body.summary).toMatchObject({
      checked_in: 0,
      off_day: 1,
      total: 1
    })
  })
})
