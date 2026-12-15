// server/test/managementReport.test.ts
import { beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import request from 'supertest'

const mockIsUsingMemoryFallback = vi.fn(() => false)
const mockGetPool = vi.fn(() => ({ query: vi.fn() }))

let currentAuthUser = {
  id: '33333333-3333-4333-8333-333333333333',
  email: 'admin@example.com',
  name: 'Admin',
  role: 'admin' as 'super_admin' | 'admin' | 'manager' | 'user',
  scope_mode: 'all' as 'all' | 'assigned',
  is_active: true
}

const mockGetAnalyticsProductivity = vi.fn()
const mockGetAnalyticsMonthly = vi.fn()
const mockGetAnalyticsWorkload = vi.fn()
const mockGetAnalyticsApps = vi.fn()
const mockGetEmployeeProjectBreakdown = vi.fn()
const mockGetAnalyticsAnomalies = vi.fn()

vi.mock('../src/db.js', () => ({
  getPool: () => (mockIsUsingMemoryFallback() ? null : mockGetPool()),
  isUsingMemoryFallback: () => mockIsUsingMemoryFallback(),
  getUserById: vi.fn(async () => null)
}))

vi.mock('../src/middleware/auth.js', () => ({
  requireAuth: (req: express.Request, _res: express.Response, next: express.NextFunction) => {
    ;(req as express.Request & { user?: typeof currentAuthUser }).user = currentAuthUser
    next()
  },
  requireRole: (...roles: string[]) => {
    return (req: express.Request, res: express.Response, next: express.NextFunction) => {
      const user = (req as express.Request & { user?: typeof currentAuthUser }).user
      if (!user || !roles.includes(user.role)) {
        res.status(403).json({ error: 'Forbidden' })
        return
      }
      next()
    }
  }
}))

vi.mock('../src/services/analyticsService.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/services/analyticsService.js')>()
  return {
    ...actual,
    loadNormalizedSchedule: vi.fn(async () => ({
      schedule: {
        id: 1,
        start_time: '09:00',
        end_time: '18:00',
        grace_minutes: 15,
        working_days: [1, 2, 3, 4, 5],
        timezone: 'UTC',
        standard_daily_minutes: 480,
        min_entry_seconds: 60,
        updated_by: null,
        updated_at: '2026-12-01T00:00:00.000Z'
      },
      calcSchedule: {
        start_time: '09:00',
        end_time: '18:00',
        grace_minutes: 15,
        standard_daily_minutes: 480,
        min_entry_seconds: 60,
        timezone: 'UTC'
      },
      nowLocal: { date: '2026-12-15', seconds: 43200 }
    })),
    getAnalyticsProductivity: (...args: unknown[]) => mockGetAnalyticsProductivity(...args),
    getAnalyticsMonthly: (...args: unknown[]) => mockGetAnalyticsMonthly(...args),
    getAnalyticsWorkload: (...args: unknown[]) => mockGetAnalyticsWorkload(...args),
    getAnalyticsApps: (...args: unknown[]) => mockGetAnalyticsApps(...args)
  }
})

vi.mock('../src/services/projectBreakdownService.js', () => ({
  getEmployeeProjectBreakdown: (...args: unknown[]) => mockGetEmployeeProjectBreakdown(...args)
}))

vi.mock('../src/services/analyticsAnomalyService.js', () => ({
  getAnalyticsAnomalies: (...args: unknown[]) => mockGetAnalyticsAnomalies(...args)
}))

import { analyticsRouter } from '../src/routes/analyticsRoutes.js'

const app = express()
app.use(express.json())
app.use('/api', analyticsRouter)

function seedDefaultMockResponses(): void {
  mockGetAnalyticsProductivity.mockResolvedValue({
    from: '2026-12-01',
    to: '2026-12-10',
    timezone: 'UTC',
    activity_score_label: 'Informational',
    total: 2,
    limit: 100,
    offset: 0,
    summary: { total_duration_ms: 600_000, overtime_ms: 60_000, avg_activity_score: null },
    items: [
      {
        user_id: 'u1',
        user_name: 'Alice',
        user_email: 'a@x.test',
        total_duration_ms: 400_000,
        entries_count: 4,
        active_days: 2,
        overtime_ms: 60_000,
        has_input_data: false,
        activity_score: null
      },
      {
        user_id: 'u2',
        user_name: 'Bob',
        user_email: 'b@x.test',
        total_duration_ms: 200_000,
        entries_count: 2,
        active_days: 1,
        overtime_ms: 0,
        has_input_data: false,
        activity_score: null
      }
    ]
  })

  mockGetAnalyticsMonthly.mockResolvedValue({
    from: '2026-12-01',
    to: '2026-12-10',
    timezone: 'UTC',
    total: 2,
    limit: 100,
    offset: 0,
    months: [],
    items: [
      { user_id: 'u1', user_name: 'Alice', user_email: 'a@x.test', total_duration_ms: 400_000, overtime_ms: 60_000, days_present: 5, late_days: 1, absences: 0 },
      { user_id: 'u2', user_name: 'Bob', user_email: 'b@x.test', total_duration_ms: 200_000, overtime_ms: 0, days_present: 3, late_days: 0, absences: 2 }
    ],
    summary: { total_duration_ms: 600_000, overtime_ms: 60_000, days_present: 8, late_days: 1, absences: 2 }
  })

  mockGetAnalyticsWorkload.mockResolvedValue({
    from: '2026-12-01',
    to: '2026-12-10',
    timezone: 'UTC',
    overload_threshold_pct: 110,
    total: 2,
    limit: 100,
    offset: 0,
    summary: { total_users: 2, overloaded_count: 1, normal_count: 1, avg_utilization: 90 },
    items: [
      { user_id: 'u1', user_name: 'Alice', user_email: 'a@x.test', total_duration_ms: 400_000, expected_ms: 300_000, utilization_pct: 133.3, status: 'overloaded' },
      { user_id: 'u2', user_name: 'Bob', user_email: 'b@x.test', total_duration_ms: 200_000, expected_ms: 400_000, utilization_pct: 50, status: 'normal' }
    ]
  })

  mockGetAnalyticsApps.mockResolvedValue({
    from: '2026-12-01',
    to: '2026-12-10',
    timezone: 'UTC',
    label: 'Suggested categories, not proof of productivity',
    total: 2,
    limit: 100,
    offset: 0,
    items: [
      { user_id: 'u1', user_name: 'Alice', user_email: 'a@x.test', productive_ms: 300_000, neutral_ms: 50_000, unproductive_ms: 10_000, unclassified_ms: 40_000, total_segment_ms: 400_000 },
      { user_id: 'u2', user_name: 'Bob', user_email: 'b@x.test', productive_ms: 100_000, neutral_ms: 50_000, unproductive_ms: 50_000, unclassified_ms: 0, total_segment_ms: 200_000 }
    ]
  })

  mockGetEmployeeProjectBreakdown.mockResolvedValue({
    from: '2026-12-01T00:00:00.000Z',
    to: '2026-12-10T23:59:59.999Z',
    total: 2,
    limit: 100,
    offset: 0,
    grand_total_duration_ms: 600_000,
    grand_open_entries_count: 0,
    items: [
      { user_id: 'u1', user_name: 'Alice', user_email: 'a@x.test', project_id: 'p1', project_name: 'Alpha', entry_count: 3, open_entries_count: 0, total_duration_ms: 400_000 },
      { user_id: 'u2', user_name: 'Bob', user_email: 'b@x.test', project_id: 'p1', project_name: 'Alpha', entry_count: 2, open_entries_count: 0, total_duration_ms: 200_000 }
    ]
  })

  mockGetAnalyticsAnomalies.mockResolvedValue({
    from: '2026-12-01',
    to: '2026-12-10',
    timezone: 'UTC',
    label: 'AI-generated suggestion, not proof of productivity',
    disclaimer: 'Anomalies are statistical signals, not proof of misconduct.',
    total: 1,
    limit: 100,
    offset: 0,
    items: [
      {
        user_id: 'u1',
        user_name: 'Alice',
        user_email: 'a@x.test',
        date: '2026-12-09',
        anomaly_type: 'hours_spike',
        z_score: 2.5,
        baseline_value: 480,
        observed_value: 600,
        unit: 'minutes',
        description: 'Spike'
      }
    ]
  })
}

describe('GET /api/analytics/management-report', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockIsUsingMemoryFallback.mockReturnValue(false)
    currentAuthUser = {
      id: '33333333-3333-4333-8333-333333333333',
      email: 'admin@example.com',
      name: 'Admin',
      role: 'admin',
      scope_mode: 'all',
      is_active: true
    }
    seedDefaultMockResponses()
  })

  it('enforces role matrix, 503 memory fallback, and 400 range validation', async () => {
    currentAuthUser.role = 'user'
    expect((await request(app).get('/api/analytics/management-report')).status).toBe(403)

    currentAuthUser.role = 'manager'
    expect((await request(app).get('/api/analytics/management-report')).status).toBe(403)

    mockIsUsingMemoryFallback.mockReturnValue(true)
    currentAuthUser.role = 'admin'
    expect((await request(app).get('/api/analytics/management-report')).status).toBe(503)

    mockIsUsingMemoryFallback.mockReturnValue(false)
    expect(
      (await request(app).get('/api/analytics/management-report?from=2026-12-01')).status
    ).toBe(400)
    expect(
      (
        await request(app).get(
          '/api/analytics/management-report?from=2026-01-01&to=2026-06-01'
        )
      ).status
    ).toBe(400)
  })

  it('composes all sections with required labels and forwards assigned-admin scope to every service', async () => {
    currentAuthUser = {
      id: '44444444-4444-4444-8444-444444444444',
      email: 'scoped@example.com',
      name: 'Scoped Admin',
      role: 'admin',
      scope_mode: 'assigned',
      is_active: true
    }

    const res = await request(app).get(
      '/api/analytics/management-report?from=2026-12-01&to=2026-12-10'
    )
    expect(res.status).toBe(200)
    expect(res.body.labels).toEqual({
      app_categories: 'Suggested categories, not proof of productivity',
      anomalies: 'Anomalies are statistical signals, not proof of misconduct.'
    })
    expect(res.body.totals).toEqual({
      active_users: 2,
      total_duration_ms: 600_000,
      overtime_ms: 60_000,
      entries_count: 6
    })
    expect(res.body.attendance).toEqual({ days_present: 8, late_days: 1, absences: 2 })
    expect(res.body.workload.overloaded_count).toBe(1)
    expect(res.body.workload.top_by_hours).toHaveLength(2)
    expect(res.body.app_categories.productive_ms).toBe(400_000)
    expect(res.body.top_projects).toEqual([
      { project_id: 'p1', project_name: 'Alpha', total_duration_ms: 600_000, entry_count: 5 }
    ])
    expect(res.body.anomalies.total_flagged).toBe(1)
    expect(res.body.anomalies.by_type.hours_spike).toBe(1)

    const expectedScope = {
      viewerId: '44444444-4444-4444-8444-444444444444',
      viewerRole: 'admin',
      viewerScopeMode: 'assigned'
    }
    expect(mockGetAnalyticsProductivity).toHaveBeenCalledWith(expect.objectContaining(expectedScope))
    expect(mockGetAnalyticsMonthly).toHaveBeenCalledWith(expect.objectContaining(expectedScope))
    expect(mockGetAnalyticsWorkload).toHaveBeenCalledWith(expect.objectContaining(expectedScope))
    expect(mockGetAnalyticsApps).toHaveBeenCalledWith(expect.objectContaining(expectedScope))
    expect(mockGetEmployeeProjectBreakdown).toHaveBeenCalledWith(
      expect.objectContaining(expectedScope)
    )
    expect(mockGetAnalyticsAnomalies).toHaveBeenCalledWith(expect.objectContaining(expectedScope))
  })
})
