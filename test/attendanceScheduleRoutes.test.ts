import { beforeEach, describe, expect, it, vi } from 'vitest'
import request from 'supertest'

process.env.JWT_SECRET = 'test-secret-key-with-at-least-32-characters-long'
process.env.ENABLE_SUPER_ADMIN = 'true'

const ROLE_IDS = {
  user: '11111111-1111-4111-8111-111111111111',
  manager: '22222222-2222-4222-8222-222222222222',
  admin: '33333333-3333-4333-8333-333333333333',
  super_admin: '44444444-4444-4444-8444-444444444444'
} as const

type RoleKey = keyof typeof ROLE_IDS

const userByIdMap = new Map<string, { id: string; role: RoleKey }>(
  (Object.entries(ROLE_IDS) as Array<[RoleKey, string]>).map(([role, id]) => [id, { id, role }])
)

const mockIsUsingMemoryFallback = vi.fn(() => false)
const mockQuery = vi.fn()
const mockRecordAuditLog = vi.fn(async () => {})

vi.mock('../src/db.js', () => ({
  isUsingMemoryFallback: () => mockIsUsingMemoryFallback(),
  getPool: () => ({
    query: (...args: unknown[]) => mockQuery(...args)
  }),
  getUserById: vi.fn(async (id: string) => {
    const entry = userByIdMap.get(id)
    if (!entry) return null
    return {
      id: entry.id,
      email: `${entry.role}@example.com`,
      name: entry.role,
      role: entry.role,
      is_active: true,
      must_change_password: false,
      status: 'active',
      scope_mode: 'all'
    }
  }),
  getDeviceById: vi.fn(async (id: string) => {
    const role = id.replace('device-', '') as RoleKey
    return {
      id,
      user_id: ROLE_IDS[role] ?? ROLE_IDS.admin,
      revoked_at: null
    }
  }),
  touchDevice: vi.fn(async () => {})
}))

vi.mock('../src/services/auditService.js', () => ({
  recordAuditLog: (...args: unknown[]) => mockRecordAuditLog(...args)
}))

import { createApp } from '../src/app.js'
import { signAccessToken } from '../src/services/authService.js'

function tokenFor(role: RoleKey): string {
  return signAccessToken({
    sub: ROLE_IDS[role],
    did: `device-${role}`,
    role
  }).token
}

const VALID_PAYLOAD = {
  start_time: '09:30',
  end_time: '18:30',
  grace_minutes: 10,
  working_days: [1, 2, 3, 4, 5],
  timezone: 'Asia/Kolkata',
  standard_daily_minutes: 480,
  min_entry_seconds: 60
}

describe('attendanceRoutes schedule GET/PUT', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockIsUsingMemoryFallback.mockReturnValue(false)
    mockQuery.mockResolvedValue({ rows: [] })
  })

  it('enforces role matrix (user and manager 403; admin and super_admin 200)', async () => {
    const app = createApp()

    for (const role of ['user', 'manager'] as const) {
      const tok = tokenFor(role)
      expect(
        (await request(app).get('/api/attendance/schedule').set('Authorization', `Bearer ${tok}`)).status
      ).toBe(403)
      expect(
        (
          await request(app)
            .put('/api/attendance/schedule')
            .set('Authorization', `Bearer ${tok}`)
            .send(VALID_PAYLOAD)
        ).status
      ).toBe(403)
    }

    mockQuery.mockResolvedValue({
      rows: [
        {
          start_time: '09:30:00',
          end_time: '18:30:00',
          grace_minutes: 10,
          working_days: [1, 2, 3, 4, 5],
          timezone: 'Asia/Kolkata',
          standard_daily_minutes: 480,
          min_entry_seconds: 60,
          updated_at: new Date('2026-12-10T10:00:00.000Z')
        }
      ]
    })

    for (const role of ['admin', 'super_admin'] as const) {
      const tok = tokenFor(role)
      const getRes = await request(app)
        .get('/api/attendance/schedule')
        .set('Authorization', `Bearer ${tok}`)
      expect(getRes.status).toBe(200)
      expect(getRes.body.schedule.start_time).toBe('09:30')
      expect(getRes.body.schedule.end_time).toBe('18:30')

      const putRes = await request(app)
        .put('/api/attendance/schedule')
        .set('Authorization', `Bearer ${tok}`)
        .send(VALID_PAYLOAD)
      expect(putRes.status).toBe(200)
      expect(putRes.body.schedule.start_time).toBe('09:30')
    }
  })

  it('returns defaults when no attendance_schedules row exists', async () => {
    const app = createApp()
    const adminTok = tokenFor('admin')
    mockQuery.mockResolvedValueOnce({ rows: [] })

    const res = await request(app)
      .get('/api/attendance/schedule')
      .set('Authorization', `Bearer ${adminTok}`)
    expect(res.status).toBe(200)
    expect(res.body.schedule).toEqual({
      start_time: '09:00',
      end_time: '18:00',
      grace_minutes: 15,
      working_days: [1, 2, 3, 4, 5],
      timezone: 'Asia/Kolkata',
      standard_daily_minutes: 480,
      min_entry_seconds: 60,
      updated_at: null
    })
  })

  it('writes an audit log on PUT and returns times as HH:MM', async () => {
    const app = createApp()
    const adminTok = tokenFor('admin')
    mockQuery
      .mockResolvedValueOnce({ rows: [] }) // previous getSchedule()
      .mockResolvedValueOnce({
        rows: [
          {
            start_time: '09:30:00',
            end_time: '18:30:00',
            grace_minutes: 10,
            working_days: [1, 2, 3, 4, 5],
            timezone: 'Asia/Kolkata',
            standard_daily_minutes: 480,
            min_entry_seconds: 60,
            updated_at: new Date('2026-12-10T10:00:00.000Z')
          }
        ]
      })

    const res = await request(app)
      .put('/api/attendance/schedule')
      .set('Authorization', `Bearer ${adminTok}`)
      .send(VALID_PAYLOAD)

    expect(res.status).toBe(200)
    expect(res.body.schedule).toEqual({
      ...VALID_PAYLOAD,
      updated_at: '2026-12-10T10:00:00.000Z'
    })
    expect(mockRecordAuditLog).toHaveBeenCalledWith({
      actorId: ROLE_IDS.admin,
      action: 'attendance.schedule.update',
      targetType: 'attendance_schedule',
      targetId: '1',
      metadata: {
        old: {
          start_time: '09:00',
          end_time: '18:00',
          grace_minutes: 15,
          working_days: [1, 2, 3, 4, 5],
          timezone: 'Asia/Kolkata',
          standard_daily_minutes: 480,
          min_entry_seconds: 60,
          updated_at: null
        },
        new: {
          ...VALID_PAYLOAD,
          updated_at: '2026-12-10T10:00:00.000Z'
        }
      }
    })
  })

  it('rejects invalid payloads with 400 and clear error messages', async () => {
    const app = createApp()
    const adminTok = tokenFor('admin')

    const badCases = [
      { ...VALID_PAYLOAD, start_time: '18:00', end_time: '18:00' },
      { ...VALID_PAYLOAD, start_time: '19:00', end_time: '18:00' },
      { ...VALID_PAYLOAD, timezone: 'Mars/Olympus_Mons' },
      { ...VALID_PAYLOAD, working_days: [] },
      { ...VALID_PAYLOAD, working_days: [1, 1, 2] },
      { ...VALID_PAYLOAD, grace_minutes: -1 },
      { ...VALID_PAYLOAD, grace_minutes: 121 },
      { ...VALID_PAYLOAD, standard_daily_minutes: 29 },
      { ...VALID_PAYLOAD, standard_daily_minutes: 1441 },
      { ...VALID_PAYLOAD, min_entry_seconds: -1 },
      { ...VALID_PAYLOAD, min_entry_seconds: 3601 }
    ]

    for (const body of badCases) {
      const res = await request(app)
        .put('/api/attendance/schedule')
        .set('Authorization', `Bearer ${adminTok}`)
        .send(body)
      expect(res.status).toBe(400)
      expect(typeof res.body.error).toBe('string')
      expect(res.body.error.length).toBeGreaterThan(0)
    }
    expect(mockQuery).not.toHaveBeenCalled()
  })

  it('returns 503 when memory fallback is active', async () => {
    mockIsUsingMemoryFallback.mockReturnValue(true)
    const app = createApp()
    const adminTok = tokenFor('admin')

    expect(
      (await request(app).get('/api/attendance/schedule').set('Authorization', `Bearer ${adminTok}`)).status
    ).toBe(503)
    expect(
      (
        await request(app)
          .put('/api/attendance/schedule')
          .set('Authorization', `Bearer ${adminTok}`)
          .send(VALID_PAYLOAD)
      ).status
    ).toBe(503)
  })
})
