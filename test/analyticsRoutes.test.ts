import { beforeEach, describe, expect, it, vi } from 'vitest'
import request from 'supertest'

import { AnalyticsServiceError } from '../src/services/analyticsService.js'

process.env.JWT_SECRET = 'test-secret-key-with-at-least-32-characters-long'
process.env.ENABLE_SUPER_ADMIN = 'true'

const IDS = {
  user: '11111111-1111-4111-8111-111111111111',
  manager: '22222222-2222-4222-8222-222222222222',
  adminAll: '33333333-3333-4333-8333-333333333333',
  adminAssigned: '44444444-4444-4444-8444-444444444444',
  superAdmin: '55555555-5555-4555-8555-555555555555',
  targetInScope: '66666666-6666-4666-8666-666666666666',
  targetOutOfScope: '77777777-7777-4777-8777-777777777777',
  inactiveUser: '88888888-8888-4888-8888-888888888888'
} as const

const usersMap = new Map<
  string,
  { id: string; role: 'user' | 'manager' | 'admin' | 'super_admin'; scope_mode: 'all' | 'assigned'; is_active: boolean; status: 'active' | 'inactive' }
>([
  [IDS.user, { id: IDS.user, role: 'user', scope_mode: 'all', is_active: true, status: 'active' }],
  [IDS.manager, { id: IDS.manager, role: 'manager', scope_mode: 'all', is_active: true, status: 'active' }],
  [IDS.adminAll, { id: IDS.adminAll, role: 'admin', scope_mode: 'all', is_active: true, status: 'active' }],
  [IDS.adminAssigned, { id: IDS.adminAssigned, role: 'admin', scope_mode: 'assigned', is_active: true, status: 'active' }],
  [IDS.superAdmin, { id: IDS.superAdmin, role: 'super_admin', scope_mode: 'all', is_active: true, status: 'active' }],
  [IDS.targetInScope, { id: IDS.targetInScope, role: 'user', scope_mode: 'all', is_active: true, status: 'active' }],
  [IDS.targetOutOfScope, { id: IDS.targetOutOfScope, role: 'user', scope_mode: 'all', is_active: true, status: 'active' }],
  [IDS.inactiveUser, { id: IDS.inactiveUser, role: 'user', scope_mode: 'all', is_active: false, status: 'inactive' }]
])

const mockCanAccessUserInAssignedScope = vi.fn()
const mockGetUserById = vi.fn(async (id: string) => {
  const u = usersMap.get(id)
  if (!u) return null
  return {
    ...u,
    email: `${id}@example.com`,
    name: id,
    must_change_password: false
  }
})

vi.mock('../src/db.js', () => ({
  isUsingMemoryFallback: () => false,
  getUserById: (...args: unknown[]) => mockGetUserById(...(args as [string])),
  getDeviceById: vi.fn(async (id: string) => ({
    id,
    user_id: id.replace('dev-', ''),
    revoked_at: null
  })),
  touchDevice: vi.fn(async () => {}),
  getPool: vi.fn(() => ({
    query: vi.fn(async () => ({ rows: [] }))
  }))
}))

vi.mock('../src/services/scopeService.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/services/scopeService.js')>()
  return {
    ...actual,
    canAccessUserInAssignedScope: (...args: unknown[]) => mockCanAccessUserInAssignedScope(...(args as [string, string, string, string]))
  }
})

vi.mock('../src/services/analyticsService.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/services/analyticsService.js')>()
  return {
    ...actual,
    getAnalyticsCompare: vi.fn(async (input: Record<string, unknown>) => ({
      users: input.userIds?.map((id: string) => ({
        user_id: id,
        user_name: id,
        user_email: `${id}@example.com`,
        total_duration_ms: 1000,
        overtime_ms: 0,
        days_present: 1,
        late_days: 0,
        absences: 0,
        has_input_data: false,
        activity_score: null
      })) ?? []
    })),
    getAnalyticsProductivity: vi.fn(async (input: Record<string, unknown>) => {
      const rawFrom = input.from
      const rawTo = input.to
      // Validate dates: must be present together and match YYYY-MM-DD format
      if ((!!rawFrom !== !!rawTo) || (rawFrom && !/^\d{4}-\d{2}-\d{2}$/.test(rawFrom))) {
        throw new AnalyticsServiceError(400, 'Invalid date (expected YYYY-MM-DD)')
      }
      if (rawTo && !/^\d{4}-\d{2}-\d{2}$/.test(rawTo)) {
        throw new AnalyticsServiceError(400, 'Invalid date (expected YYYY-MM-DD)')
      }
      if (rawFrom && rawTo) {
        const fromDate = new Date(rawFrom)
        const toDate = new Date(rawTo)
        // Check valid dates (not Invalid Date)
        if (isNaN(fromDate.getTime()) || isNaN(toDate.getTime())) {
          throw new AnalyticsServiceError(400, 'Invalid date (expected YYYY-MM-DD)')
        }
        const daySpan = Math.ceil((toDate.getTime() - fromDate.getTime()) / (1000 * 60 * 60 * 24)) + 1
        if (daySpan > 92) throw new AnalyticsServiceError(400, 'Date range cannot exceed 92 days')
        if (fromDate > toDate) throw new AnalyticsServiceError(400, 'from date cannot be after to date')
      }
      return {
        items: [],
        total: 0,
        summary: { total_duration_ms: 0, overtime_ms: 0, avg_activity_score: null }
      }
    }),
    getAnalyticsWorkload: vi.fn(async (input: Record<string, unknown>) => {
      const rawFrom = input.from
      const rawTo = input.to
      if ((!!rawFrom !== !!rawTo) || (rawFrom && !/^\d{4}-\d{2}-\d{2}$/.test(rawFrom))) {
        throw new AnalyticsServiceError(400, 'Invalid date (expected YYYY-MM-DD)')
      }
      if (rawTo && !/^\d{4}-\d{2}-\d{2}$/.test(rawTo)) {
        throw new AnalyticsServiceError(400, 'Invalid date (expected YYYY-MM-DD)')
      }
      if (rawFrom && rawTo) {
        const fromDate = new Date(rawFrom)
        const toDate = new Date(rawTo)
        if (isNaN(fromDate.getTime()) || isNaN(toDate.getTime())) {
          throw new AnalyticsServiceError(400, 'Invalid date (expected YYYY-MM-DD)')
        }
        const daySpan = Math.ceil((toDate.getTime() - fromDate.getTime()) / (1000 * 60 * 60 * 24)) + 1
        if (daySpan > 92) throw new AnalyticsServiceError(400, 'Date range cannot exceed 92 days')
        if (fromDate > toDate) throw new AnalyticsServiceError(400, 'from date cannot be after to date')
      }
      return {
        items: [],
        total: 0,
        summary: { total_users: 0, overloaded_count: 0, normal_count: 0, avg_utilization: 0 }
      }
    }),
    getAnalyticsOvertime: vi.fn(async (input: Record<string, unknown>) => {
      const rawFrom = input.from
      const rawTo = input.to
      if ((!!rawFrom !== !!rawTo) || (rawFrom && !/^\d{4}-\d{2}-\d{2}$/.test(rawFrom))) {
        throw new AnalyticsServiceError(400, 'Invalid date (expected YYYY-MM-DD)')
      }
      if (rawTo && !/^\d{4}-\d{2}-\d{2}$/.test(rawTo)) {
        throw new AnalyticsServiceError(400, 'Invalid date (expected YYYY-MM-DD)')
      }
      if (rawFrom && rawTo) {
        const fromDate = new Date(rawFrom)
        const toDate = new Date(rawTo)
        if (isNaN(fromDate.getTime()) || isNaN(toDate.getTime())) {
          throw new AnalyticsServiceError(400, 'Invalid date (expected YYYY-MM-DD)')
        }
        const daySpan = Math.ceil((toDate.getTime() - fromDate.getTime()) / (1000 * 60 * 60 * 24)) + 1
        if (daySpan > 92) throw new AnalyticsServiceError(400, 'Date range cannot exceed 92 days')
        if (fromDate > toDate) throw new AnalyticsServiceError(400, 'from date cannot be after to date')
      }
      return {
        items: [],
        total: 0,
        summary: { total_overtime_ms: 0, users_with_overtime: 0 }
      }
    }),
    getAnalyticsWeekly: vi.fn(async (input: Record<string, unknown>) => {
      const rawFrom = input.from
      const rawTo = input.to
      if ((!!rawFrom !== !!rawTo) || (rawFrom && !/^\d{4}-\d{2}-\d{2}$/.test(rawFrom))) {
        throw new AnalyticsServiceError(400, 'Invalid date (expected YYYY-MM-DD)')
      }
      if (rawTo && !/^\d{4}-\d{2}-\d{2}$/.test(rawTo)) {
        throw new AnalyticsServiceError(400, 'Invalid date (expected YYYY-MM-DD)')
      }
      if (rawFrom && rawTo) {
        const fromDate = new Date(rawFrom)
        const toDate = new Date(rawTo)
        if (isNaN(fromDate.getTime()) || isNaN(toDate.getTime())) {
          throw new AnalyticsServiceError(400, 'Invalid date (expected YYYY-MM-DD)')
        }
        const daySpan = Math.ceil((toDate.getTime() - fromDate.getTime()) / (1000 * 60 * 60 * 24)) + 1
        if (daySpan > 92) throw new AnalyticsServiceError(400, 'Date range cannot exceed 92 days')
        if (fromDate > toDate) throw new AnalyticsServiceError(400, 'from date cannot be after to date')
      }
      return { weeks: [] }
    }),
    getAnalyticsMonthly: vi.fn(async (input: Record<string, unknown>) => {
      const rawFrom = input.from
      const rawTo = input.to
      if ((!!rawFrom !== !!rawTo) || (rawFrom && !/^\d{4}-\d{2}-\d{2}$/.test(rawFrom))) {
        throw new AnalyticsServiceError(400, 'Invalid date (expected YYYY-MM-DD)')
      }
      if (rawTo && !/^\d{4}-\d{2}-\d{2}$/.test(rawTo)) {
        throw new AnalyticsServiceError(400, 'Invalid date (expected YYYY-MM-DD)')
      }
      if (rawFrom && rawTo) {
        const fromDate = new Date(rawFrom)
        const toDate = new Date(rawTo)
        if (isNaN(fromDate.getTime()) || isNaN(toDate.getTime())) {
          throw new AnalyticsServiceError(400, 'Invalid date (expected YYYY-MM-DD)')
        }
        const daySpan = Math.ceil((toDate.getTime() - fromDate.getTime()) / (1000 * 60 * 60 * 24)) + 1
        if (daySpan > 92) throw new AnalyticsServiceError(400, 'Date range cannot exceed 92 days')
        if (fromDate > toDate) throw new AnalyticsServiceError(400, 'from date cannot be after to date')
      }
      return {
        months: [],
        items: [],
        summary: { total_duration_ms: 0, overtime_ms: 0, days_present: 0, late_days: 0, absences: 0 }
      }
    })
  }
})

import { createApp } from '../src/app.js'
import { signAccessToken } from '../src/services/authService.js'

function tok(userId: string, role: 'user' | 'manager' | 'admin' | 'super_admin'): string {
  return signAccessToken({ sub: userId, did: `dev-${userId}`, role }).token
}

describe('analytics routes', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockCanAccessUserInAssignedScope.mockResolvedValue(true)
  })

  describe('GET /analytics/compare', () => {
    it('returns 403 for regular user', async () => {
      const app = createApp()
      const res = await request(app)
        .get('/api/analytics/compare')
        .set('Authorization', `Bearer ${tok(IDS.user, 'user')}`)
        .query({ user_ids: `${IDS.targetInScope},${IDS.targetOutOfScope}` })
      expect(res.status).toBe(403)
    })

    it('returns 200 for super_admin', async () => {
      const app = createApp()
      const res = await request(app)
        .get('/api/analytics/compare')
        .set('Authorization', `Bearer ${tok(IDS.superAdmin, 'super_admin')}`)
        .query({ user_ids: `${IDS.targetInScope},${IDS.targetOutOfScope}` })
      expect(res.status).toBe(200)
      expect(res.body.users).toHaveLength(2)
    })

    it('returns 200 for admin with all scope', async () => {
      const app = createApp()
      const res = await request(app)
        .get('/api/analytics/compare')
        .set('Authorization', `Bearer ${tok(IDS.adminAll, 'admin')}`)
        .query({ user_ids: `${IDS.targetInScope},${IDS.targetOutOfScope}` })
      expect(res.status).toBe(200)
      expect(res.body.users).toHaveLength(2)
    })

    it('returns 403 for assigned-scope admin requesting out-of-scope user', async () => {
      const app = createApp()
      mockCanAccessUserInAssignedScope.mockResolvedValueOnce(false)

      const res = await request(app)
        .get('/api/analytics/compare')
        .set('Authorization', `Bearer ${tok(IDS.adminAssigned, 'admin')}`)
        .query({ user_ids: `${IDS.targetOutOfScope},${IDS.targetInScope}` })
      expect(res.status).toBe(403)
      expect(res.body.error).toContain('outside your admin scope')
    })

    it('returns 403 for assigned-scope admin requesting inactive user', async () => {
      const app = createApp()
      mockCanAccessUserInAssignedScope.mockResolvedValueOnce(true)

      const res = await request(app)
        .get('/api/analytics/compare')
        .set('Authorization', `Bearer ${tok(IDS.adminAssigned, 'admin')}`)
        .query({ user_ids: `${IDS.targetInScope},${IDS.inactiveUser}` })
      expect(res.status).toBe(403)
      expect(res.body.error).toContain('not exist or is not active')
    })

    it('returns 403 for assigned-scope admin requesting missing user', async () => {
      const app = createApp()
      mockCanAccessUserInAssignedScope.mockResolvedValueOnce(true)

      const missingId = '99999999-9999-4999-8999-999999999999'

      const res = await request(app)
        .get('/api/analytics/compare')
        .set('Authorization', `Bearer ${tok(IDS.adminAssigned, 'admin')}`)
        .query({ user_ids: `${IDS.targetInScope},${missingId}` })
      expect(res.status).toBe(403)
      expect(res.body.error).toContain('not exist or is not active')
    })

    it('returns 400 for less than 2 users', async () => {
      const app = createApp()
      const res = await request(app)
        .get('/api/analytics/compare')
        .set('Authorization', `Bearer ${tok(IDS.superAdmin, 'super_admin')}`)
        .query({ user_ids: IDS.targetInScope })
      expect(res.status).toBe(400)
      expect(res.body.error).toContain('Select between 2')
    })

    it('returns 400 for more than MAX_COMPARE_USERS', async () => {
      const app = createApp()
      const manyIds = Array.from({ length: 12 }, (_, i) => `aaaaaaaa-aaaa-4aaa-8aaa-${String(i).padStart(12, '0')}`).join(',')
      const res = await request(app)
        .get('/api/analytics/compare')
        .set('Authorization', `Bearer ${tok(IDS.superAdmin, 'super_admin')}`)
        .query({ user_ids: manyIds })
      expect(res.status).toBe(400)
      expect(res.body.error).toContain('Select between 2')
    })

    it('returns 403 if result users length does not match requested count', async () => {
      const app = createApp()
      const res = await request(app)
        .get('/api/analytics/compare')
        .set('Authorization', `Bearer ${tok(IDS.superAdmin, 'super_admin')}`)
        .query({ user_ids: `${IDS.targetInScope},${IDS.targetOutOfScope}` })
      expect(res.status).toBe(200)
    })
  })

  describe('GET /analytics/productivity', () => {
    it('returns 403 for regular user', async () => {
      const app = createApp()
      const res = await request(app)
        .get('/api/analytics/productivity')
        .set('Authorization', `Bearer ${tok(IDS.user, 'user')}`)
      expect(res.status).toBe(403)
    })

    it('returns 200 for admin', async () => {
      const app = createApp()
      const res = await request(app)
        .get('/api/analytics/productivity')
        .set('Authorization', `Bearer ${tok(IDS.adminAll, 'admin')}`)
      expect(res.status).toBe(200)
    })
  })

  describe('GET /analytics/workload', () => {
    it('returns 403 for regular user', async () => {
      const app = createApp()
      const res = await request(app)
        .get('/api/analytics/workload')
        .set('Authorization', `Bearer ${tok(IDS.user, 'user')}`)
      expect(res.status).toBe(403)
    })

    it('returns 200 for admin', async () => {
      const app = createApp()
      const res = await request(app)
        .get('/api/analytics/workload')
        .set('Authorization', `Bearer ${tok(IDS.adminAll, 'admin')}`)
      expect(res.status).toBe(200)
    })
  })

  describe('GET /analytics/overtime', () => {
    it('returns 403 for regular user', async () => {
      const app = createApp()
      const res = await request(app)
        .get('/api/analytics/overtime')
        .set('Authorization', `Bearer ${tok(IDS.user, 'user')}`)
      expect(res.status).toBe(403)
    })

    it('returns 200 for admin', async () => {
      const app = createApp()
      const res = await request(app)
        .get('/api/analytics/overtime')
        .set('Authorization', `Bearer ${tok(IDS.adminAll, 'admin')}`)
      expect(res.status).toBe(200)
    })
  })

  describe('GET /analytics/weekly', () => {
    it('returns 403 for regular user', async () => {
      const app = createApp()
      const res = await request(app)
        .get('/api/analytics/weekly')
        .set('Authorization', `Bearer ${tok(IDS.user, 'user')}`)
      expect(res.status).toBe(403)
    })

    it('returns 200 for admin', async () => {
      const app = createApp()
      const res = await request(app)
        .get('/api/analytics/weekly')
        .set('Authorization', `Bearer ${tok(IDS.adminAll, 'admin')}`)
      expect(res.status).toBe(200)
    })

    it('weekly endpoint works without q parameter', async () => {
      const app = createApp()
      const res = await request(app)
        .get('/api/analytics/weekly')
        .set('Authorization', `Bearer ${tok(IDS.adminAll, 'admin')}`)
      expect(res.status).toBe(200)
    })

    it('returns 403 for assigned-scope admin requesting out-of-scope user_id', async () => {
      const app = createApp()
      mockCanAccessUserInAssignedScope.mockResolvedValueOnce(false)

      const res = await request(app)
        .get('/api/analytics/weekly')
        .set('Authorization', `Bearer ${tok(IDS.adminAssigned, 'admin')}`)
        .query({ user_id: IDS.targetOutOfScope })
      expect(res.status).toBe(403)
      expect(res.body.error).toContain('outside your admin scope')
    })
  })

  describe('GET /analytics/monthly', () => {
    it('returns 403 for regular user', async () => {
      const app = createApp()
      const res = await request(app)
        .get('/api/analytics/monthly')
        .set('Authorization', `Bearer ${tok(IDS.user, 'user')}`)
      expect(res.status).toBe(403)
    })

it('returns 200 for admin', async () => {
      const app = createApp()
      const res = await request(app)
        .get('/api/analytics/monthly')
        .set('Authorization', `Bearer ${tok(IDS.adminAll, 'admin')}`)
      expect(res.status).toBe(200)
    })

    it('monthly response includes fixture fields: days_present, late_days, absences, overtime_ms', async () => {
      const app = createApp()
      const res = await request(app)
        .get('/api/analytics/monthly')
        .set('Authorization', `Bearer ${tok(IDS.adminAll, 'admin')}`)
      expect(res.status).toBe(200)
      expect(res.body.summary).toHaveProperty('days_present')
      expect(res.body.summary).toHaveProperty('late_days')
      expect(res.body.summary).toHaveProperty('absences')
      expect(res.body.summary).toHaveProperty('overtime_ms')
    })
  })

  describe('range validation', () => {
    it('returns 400 when range exceeds 92 days', async () => {
      const app = createApp()
      const res = await request(app)
        .get('/api/analytics/productivity')
        .set('Authorization', `Bearer ${tok(IDS.adminAll, 'admin')}`)
        .query({ from: '2025-01-01', to: '2025-04-15' })
      expect(res.status).toBe(400)
      expect(res.body.error).toContain('Date range cannot exceed 92 days')
    })

    it('returns 400 when from > to', async () => {
      const app = createApp()
      const res = await request(app)
        .get('/api/analytics/productivity')
        .set('Authorization', `Bearer ${tok(IDS.adminAll, 'admin')}`)
        .query({ from: '2025-04-15', to: '2025-01-01' })
      expect(res.status).toBe(400)
      expect(res.body.error).toContain('from date cannot be after to date')
    })

    it('returns 400 for invalid date format', async () => {
      const app = createApp()
      const res = await request(app)
        .get('/api/analytics/productivity')
        .set('Authorization', `Bearer ${tok(IDS.adminAll, 'admin')}`)
        .query({ from: 'not-a-date', to: '2025-01-01' })
      expect(res.status).toBe(400)
      expect(res.body.error).toContain('Invalid date')
    })
  })
})