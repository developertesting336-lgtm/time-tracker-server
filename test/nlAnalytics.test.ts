// server/test/nlAnalytics.test.ts
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import request from 'supertest'
import { NlPlanSchema } from '../src/types.js'

const mockQuery = vi.fn()
const mockIsUsingMemoryFallback = vi.fn(() => false)
const mockGetSchedule = vi.fn(async () => ({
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
}))

const mockGenerateText = vi.fn()

let currentAuthUser = {
  id: '33333333-3333-4333-8333-333333333333',
  email: 'admin@example.com',
  name: 'Admin',
  role: 'admin' as 'super_admin' | 'admin' | 'manager' | 'user',
  scope_mode: 'all' as 'all' | 'assigned',
  is_active: true
}

vi.mock('../src/db.js', () => ({
  getPool: () => (mockIsUsingMemoryFallback() ? null : { query: mockQuery }),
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

vi.mock('../src/services/scopeService.js', () => ({
  canAccessUserInAssignedScope: vi.fn(async () => true),
  appendAssignedUserScopeCondition: (
    conditions: string[],
    params: unknown[],
    userIdCol: string,
    adminIdCol: string,
    viewerId: string,
    viewerRole: string,
    viewerScopeMode: string
  ) => {
    if (viewerRole === 'admin' && viewerScopeMode === 'assigned') {
      const idx = params.length + 1
      params.push(viewerId)
      conditions.push(`(${userIdCol} = $${idx} OR ${adminIdCol} = $${idx})`)
    }
  },
  appendProjectScopeCondition: (
    conditions: string[],
    params: unknown[],
    projectAlias: string,
    viewerId: string,
    viewerRole: string,
    viewerScopeMode: string
  ) => {
    if (viewerRole === 'admin' && viewerScopeMode === 'assigned') {
      const idx = params.length + 1
      params.push(viewerId)
      conditions.push(`(${projectAlias}.created_by = $${idx})`)
    }
  }
}))

vi.mock('../src/services/attendanceScheduleService.js', () => ({
  getSchedule: () => mockGetSchedule(),
  normalizeScheduleTimezone: (tz: string) => tz,
  normalizeWorkingDays: (days: number[]) => days
}))

import { aiRouter } from '../src/routes/aiRoutes.js'
import { resetAiQuotaForTests, setAiProviderForTests } from '../src/services/aiProvider.js'
import {
  NL_PLAN_SYSTEM_PROMPT,
  clearNlAnalyticsCacheForTests
} from '../src/services/nlAnalyticsService.js'

const app = express()
app.use(express.json())
app.use('/api', aiRouter)

describe('NlPlanSchema strict validation & prompt rules', () => {
  it('rejects invalid scopes, metrics, group_by, periods, limits, and extra keys', () => {
    expect(
      NlPlanSchema.safeParse({ scope: 'in_app', metric: 'drop_table', group_by: 'user' }).success
    ).toBe(false)
    expect(
      NlPlanSchema.safeParse({ scope: 'in_app', metric: 'overtime', group_by: 'team' }).success
    ).toBe(false)
    expect(
      NlPlanSchema.safeParse({ scope: 'in_app', metric: 'overtime', group_by: 'user', period: 'last_year' }).success
    ).toBe(false)
    expect(
      NlPlanSchema.safeParse({ scope: 'in_app', metric: 'overtime', group_by: 'user', limit: 25 }).success
    ).toBe(false)
    expect(
      NlPlanSchema.safeParse({ scope: 'in_app', metric: 'overtime', group_by: 'user', sql: 'SELECT 1' }).success
    ).toBe(false)
    expect(
      NlPlanSchema.safeParse({
        scope: 'in_app',
        metric: 'app_duration',
        group_by: 'app',
        period: 'last_30_days',
        sort: 'desc',
        limit: 5
      }).success
    ).toBe(true)
  })

  it('system prompt contains metric definitions and the never-pick-nearest rule', () => {
    expect(NL_PLAN_SYSTEM_PROMPT).toContain('app_duration: time per app NAME')
    expect(NL_PLAN_SYSTEM_PROMPT).toContain('productive_time: per-employee productive category totals, NOT app names')
    expect(NL_PLAN_SYSTEM_PROMPT).toContain('Never pick the nearest combo')
  })
})

describe('POST /api/ai/analytics/query', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockQuery.mockReset()
    mockGenerateText.mockReset()
    mockIsUsingMemoryFallback.mockReturnValue(false)
    resetAiQuotaForTests()
    clearNlAnalyticsCacheForTests()
    setAiProviderForTests({ generateText: mockGenerateText })
    currentAuthUser = {
      id: '33333333-3333-4333-8333-333333333333',
      email: 'admin@example.com',
      name: 'Admin',
      role: 'admin',
      scope_mode: 'all',
      is_active: true
    }
  })

  afterEach(() => {
    setAiProviderForTests(null)
    delete process.env.AI_QUOTA_NL_ANALYTICS
  })

  it('enforces role matrix and 503 memory fallback', async () => {
    currentAuthUser.role = 'user'
    expect(
      (await request(app).post('/api/ai/analytics/query').send({ question: 'top overtime' })).status
    ).toBe(403)

    currentAuthUser.role = 'manager'
    expect(
      (await request(app).post('/api/ai/analytics/query').send({ question: 'top overtime' })).status
    ).toBe(403)

    mockIsUsingMemoryFallback.mockReturnValue(true)
    currentAuthUser.role = 'admin'
    expect(
      (await request(app).post('/api/ai/analytics/query').send({ question: 'top overtime' })).status
    ).toBe(503)
  })

  it('returns cannot_compute with 3 suggestions and zero DB calls for invalid combo or unsupported', async () => {
    mockGenerateText.mockResolvedValueOnce({
      text: JSON.stringify({
        scope: 'in_app',
        metric: 'overtime',
        group_by: 'app',
        period: 'this_month',
        sort: 'desc',
        limit: 5
      }),
      model: 'gemini-2.5-flash'
    })

    const res = await request(app).post('/api/ai/analytics/query').send({
      question: 'Which app had the most overtime?'
    })
    expect(res.status).toBe(200)
    expect(res.body.status).toBe('cannot_compute')
    expect(res.body.suggestions).toHaveLength(3)
    expect(res.body.rows).toEqual([])
    expect(res.body.label).toBe('AI-generated suggestion, not proof of productivity')
    expect(mockQuery).not.toHaveBeenCalled()
  })

  it('returns off_topic with zero DB calls for unrelated questions', async () => {
    mockGenerateText.mockResolvedValueOnce({
      text: JSON.stringify({
        scope: 'off_topic',
        metric: 'unsupported',
        group_by: 'none',
        period: 'this_month',
        sort: 'desc',
        limit: 5
      }),
      model: 'gemini-2.5-flash'
    })

    const res = await request(app).post('/api/ai/analytics/query').send({
      question: 'What is the weather in Tokyo?'
    })
    expect(res.status).toBe(200)
    expect(res.body.status).toBe('off_topic')
    expect(res.body.answer).toBe('I can only answer questions about your time-tracking data.')
    expect(res.body.rows).toEqual([])
    expect(mockQuery).not.toHaveBeenCalled()
  })

  it('applies assigned scope, formats Showing prefix, sends zero row data to LLM, and consumes quota only on cache miss', async () => {
    process.env.AI_QUOTA_NL_ANALYTICS = '1'
    currentAuthUser = {
      id: '44444444-4444-4444-8444-444444444444',
      email: 'scoped@example.com',
      name: 'Scoped Admin',
      role: 'admin',
      scope_mode: 'assigned',
      is_active: true
    }

    mockGenerateText.mockResolvedValueOnce({
      text: JSON.stringify({
        scope: 'in_app',
        metric: 'overtime',
        group_by: 'user',
        period: 'this_month',
        sort: 'desc',
        limit: 5
      }),
      model: 'gemini-2.5-flash'
    })

    mockQuery
      .mockResolvedValueOnce({ rows: [{ cnt: '2' }] })
      .mockResolvedValueOnce({
        rows: [
          { user_id: 'u1', user_name: 'Alice', user_email: 'alice@example.com' },
          { user_id: 'u2', user_name: 'Bob', user_email: 'bob@example.com' }
        ]
      })
      .mockResolvedValueOnce({
        rows: [
          {
            user_id: 'u1',
            local_date: '2026-12-03',
            first_qualifying_started_at: '2026-12-03T09:00:00.000Z',
            last_qualifying_ended_at: '2026-12-03T21:20:00.000Z',
            all_stopped_duration_ms: (480 + 260) * 60_000
          },
          {
            user_id: 'u2',
            local_date: '2026-12-03',
            first_qualifying_started_at: '2026-12-03T09:00:00.000Z',
            last_qualifying_ended_at: '2026-12-03T18:10:00.000Z',
            all_stopped_duration_ms: (480 + 70) * 60_000
          }
        ]
      })

    const res1 = await request(app).post('/api/ai/analytics/query').send({
      question: 'Who worked the most overtime this month?'
    })
    expect(res1.status).toBe(200)
    expect(res1.body.status).toBe('ok')
    expect(res1.body.cached).toBe(false)
    expect(res1.body.answer).toBe(
      'Showing: overtime by user for this_month. 1. Alice 4h 20m, 2. Bob 1h 10m.'
    )

    const countSql = String(mockQuery.mock.calls[0][0])
    expect(countSql).toContain('u.id = $1 OR u.admin_id = $1')

    const llmPrompt = mockGenerateText.mock.calls[0][0] as { userPrompt: string }
    expect(llmPrompt.userPrompt).not.toContain('Alice')

    const res2 = await request(app).post('/api/ai/analytics/query').send({
      question: 'Who worked the most overtime this month?'
    })
    expect(res2.status).toBe(200)
    expect(res2.body.cached).toBe(true)
    expect(mockGenerateText).toHaveBeenCalledTimes(1)
  })

  it('workload_overloaded (utilization|user) fetches MAX_ANALYTICS_LIMIT (100) and returns only overloaded rows', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-10T12:00:00.000Z'))
    try {
      mockGenerateText.mockResolvedValueOnce({
        text: JSON.stringify({
          scope: 'in_app',
          metric: 'utilization',
          group_by: 'user',
          period: 'last_7_days',
          sort: 'desc',
          limit: 5
        }),
        model: 'gemini-2.5-flash'
      })

      mockQuery
        .mockResolvedValueOnce({ rows: [{ cnt: '6' }] })
        .mockResolvedValueOnce({
          rows: [
            { user_id: 'u1', user_name: 'Normal 1', user_email: 'n1@x.test', created_local_date: '2026-11-01', total_duration_ms: 2000 * 60_000 },
            { user_id: 'u2', user_name: 'Normal 2', user_email: 'n2@x.test', created_local_date: '2026-11-01', total_duration_ms: 1900 * 60_000 },
            { user_id: 'u3', user_name: 'Normal 3', user_email: 'n3@x.test', created_local_date: '2026-11-01', total_duration_ms: 1800 * 60_000 },
            { user_id: 'u4', user_name: 'Normal 4', user_email: 'n4@x.test', created_local_date: '2026-11-01', total_duration_ms: 1700 * 60_000 },
            { user_id: 'u5', user_name: 'Normal 5', user_email: 'n5@x.test', created_local_date: '2026-11-01', total_duration_ms: 1600 * 60_000 },
            { user_id: 'u6', user_name: 'Overloaded Six', user_email: 'o6@x.test', created_local_date: '2026-12-10', total_duration_ms: 700 * 60_000 }
          ]
        })

      const res = await request(app).post('/api/ai/analytics/query').send({
        question: 'Who is overloaded last 7 days?'
      })
      expect(res.status).toBe(200)
      expect(res.body.status).toBe('ok')
      expect(res.body.rows).toHaveLength(1)
      expect(res.body.rows[0].user_name).toBe('Overloaded Six')
      expect(res.body.answer).toContain('Showing: utilization by user for last_7_days.')

      const workloadQueryParams = mockQuery.mock.calls[1][1] as unknown[]
      expect(workloadQueryParams[workloadQueryParams.length - 2]).toBe(100)
    } finally {
      vi.useRealTimers()
    }
  })

  it('absences|user sorts by absences desc before slicing and appends Showing N of M employees', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-10T20:00:00.000Z'))
    try {
      mockGenerateText.mockResolvedValueOnce({
        text: JSON.stringify({
          scope: 'in_app',
          metric: 'absences',
          group_by: 'user',
          period: 'last_7_days',
          sort: 'desc',
          limit: 1
        }),
        model: 'gemini-2.5-flash'
      })

      mockQuery
        .mockResolvedValueOnce({ rows: [{ cnt: '10' }] })
        .mockResolvedValueOnce({
          rows: [
            { user_id: 'u1', user_name: 'Alice HighHours', user_email: 'a@x.test', created_local_date: '2026-11-01', total_duration_ms: 2400 * 60_000 },
            { user_id: 'u2', user_name: 'Bob Absent', user_email: 'b@x.test', created_local_date: '2026-11-01', total_duration_ms: 960 * 60_000 }
          ]
        })
        .mockResolvedValueOnce({
          rows: [
            { user_id: 'u1', local_date: '2026-12-04', first_qualifying_started_at: '2026-12-04T09:00:00.000Z', last_qualifying_ended_at: '2026-12-04T17:00:00.000Z', all_stopped_duration_ms: 480 * 60_000 },
            { user_id: 'u1', local_date: '2026-12-07', first_qualifying_started_at: '2026-12-07T09:00:00.000Z', last_qualifying_ended_at: '2026-12-07T17:00:00.000Z', all_stopped_duration_ms: 480 * 60_000 },
            { user_id: 'u1', local_date: '2026-12-08', first_qualifying_started_at: '2026-12-08T09:00:00.000Z', last_qualifying_ended_at: '2026-12-08T17:00:00.000Z', all_stopped_duration_ms: 480 * 60_000 },
            { user_id: 'u1', local_date: '2026-12-09', first_qualifying_started_at: '2026-12-09T09:00:00.000Z', last_qualifying_ended_at: '2026-12-09T17:00:00.000Z', all_stopped_duration_ms: 480 * 60_000 },
            { user_id: 'u1', local_date: '2026-12-10', first_qualifying_started_at: '2026-12-10T09:00:00.000Z', last_qualifying_ended_at: '2026-12-10T17:00:00.000Z', all_stopped_duration_ms: 480 * 60_000 },
            { user_id: 'u2', local_date: '2026-12-04', first_qualifying_started_at: '2026-12-04T09:00:00.000Z', last_qualifying_ended_at: '2026-12-04T17:00:00.000Z', all_stopped_duration_ms: 480 * 60_000 },
            { user_id: 'u2', local_date: '2026-12-07', first_qualifying_started_at: '2026-12-07T09:00:00.000Z', last_qualifying_ended_at: '2026-12-07T17:00:00.000Z', all_stopped_duration_ms: 480 * 60_000 }
          ]
        })

      const res = await request(app).post('/api/ai/analytics/query').send({
        question: 'Who was absent last 7 days?'
      })
      expect(res.status).toBe(200)
      expect(res.body.rows).toHaveLength(1)
      expect(res.body.rows[0].user_name).toBe('Bob Absent')
      expect(res.body.answer).toContain('Showing 1 of 10 employees.')
    } finally {
      vi.useRealTimers()
    }
  })

  it('supports app_duration|app, productive_time|user, tracked_hours|project, and assigned-scoped active_users|none', async () => {
    // 1) app_duration|app
    mockGenerateText.mockResolvedValueOnce({
      text: JSON.stringify({
        scope: 'in_app',
        metric: 'app_duration',
        group_by: 'app',
        period: 'last_30_days',
        sort: 'desc',
        limit: 5
      }),
      model: 'gemini-2.5-flash'
    })
    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          app_name: 'Code',
          normalized_app: 'code',
          category: 'productive',
          rule_exists: true,
          total_ms: 120 * 60_000,
          updated_at: '2026-12-01T00:00:00.000Z'
        }
      ]
    })
    const appRes = await request(app).post('/api/ai/analytics/query').send({
      question: 'Which apps had the most time?'
    })
    expect(appRes.status).toBe(200)
    expect(appRes.body.status).toBe('ok')
    expect(appRes.body.answer).toContain('Showing: app_duration by app for last 90 days. 1. Code 2h.')

    // 2) active_users|none with assigned-scope admin
    currentAuthUser = {
      id: '44444444-4444-4444-8444-444444444444',
      email: 'scoped@example.com',
      name: 'Scoped Admin',
      role: 'admin',
      scope_mode: 'assigned',
      is_active: true
    }
    mockGenerateText.mockResolvedValueOnce({
      text: JSON.stringify({
        scope: 'in_app',
        metric: 'active_users',
        group_by: 'none',
        period: 'today',
        sort: 'desc',
        limit: 5
      }),
      model: 'gemini-2.5-flash'
    })
    mockQuery
      .mockResolvedValueOnce({ rows: [{ cnt: '4' }] })
      .mockResolvedValueOnce({ rows: [] })

    const activeRes = await request(app).post('/api/ai/analytics/query').send({
      question: 'How many active employees are there?'
    })
    expect(activeRes.status).toBe(200)
    expect(activeRes.body.rows).toEqual([{ active_users: 4 }])
    expect(activeRes.body.answer).toContain('4 active employees.')
    expect(String(mockQuery.mock.calls[1][0])).toContain('u.id = $1 OR u.admin_id = $1')

    // 3) productive_time|user
    mockGenerateText.mockResolvedValueOnce({
      text: JSON.stringify({
        scope: 'in_app',
        metric: 'productive_time',
        group_by: 'user',
        period: 'this_week',
        sort: 'desc',
        limit: 5
      }),
      model: 'gemini-2.5-flash'
    })
    mockQuery
      .mockResolvedValueOnce({ rows: [{ cnt: '1' }] })
      .mockResolvedValueOnce({
        rows: [{ user_id: 'u1', user_name: 'Alice', user_email: 'a@x.test' }]
      })
      .mockResolvedValueOnce({
        rows: [
          {
            user_id: 'u1',
            productive_ms: 180 * 60_000,
            neutral_ms: 0,
            unproductive_ms: 0,
            unclassified_ms: 0
          }
        ]
      })
    const prodRes = await request(app).post('/api/ai/analytics/query').send({
      question: 'Who had the most productive time this week?'
    })
    expect(prodRes.status).toBe(200)
    expect(prodRes.body.answer).toContain('Showing: productive_time by user for this_week. 1. Alice 3h.')

    // 4) tracked_hours|project
    mockGenerateText.mockResolvedValueOnce({
      text: JSON.stringify({
        scope: 'in_app',
        metric: 'tracked_hours',
        group_by: 'project',
        period: 'this_month',
        sort: 'desc',
        limit: 5
      }),
      model: 'gemini-2.5-flash'
    })
    mockQuery
      .mockResolvedValueOnce({
        rows: [{ total: '1', grand_total_duration_ms: 240 * 60_000, grand_open_entries_count: 0 }]
      })
      .mockResolvedValueOnce({
        rows: [
          {
            user_id: 'u1',
            user_name: 'Alice',
            user_email: 'a@x.test',
            project_id: 'p1',
            project_name: 'Alpha',
            entry_count: 2,
            open_entries_count: 0,
            total_duration_ms: 240 * 60_000
          }
        ]
      })
    const projRes = await request(app).post('/api/ai/analytics/query').send({
      question: 'Which project had the most hours this month?'
    })
    expect(projRes.status).toBe(200)
    expect(projRes.body.answer).toContain('Showing: tracked_hours by project for this_month. 1. Alpha 4h.')

    // 5) tracked_hours|project paginates across multiple pages without undercounting (total = 101)
    mockGenerateText.mockResolvedValueOnce({
      text: JSON.stringify({
        scope: 'in_app',
        metric: 'tracked_hours',
        group_by: 'project',
        period: 'this_month',
        sort: 'desc',
        limit: 5
      }),
      model: 'gemini-2.5-flash'
    })
    const page1Rows = Array.from({ length: 100 }, (_, i) => ({
      user_id: `u-${i}`,
      user_name: `User ${i}`,
      user_email: `u${i}@x.test`,
      project_id: 'p1',
      project_name: 'Alpha',
      entry_count: 1,
      open_entries_count: 0,
      total_duration_ms: 60 * 60_000
    }))
    mockQuery
      .mockResolvedValueOnce({
        rows: [{ total: '101', grand_total_duration_ms: 101 * 60 * 60_000, grand_open_entries_count: 0 }]
      })
      .mockResolvedValueOnce({ rows: page1Rows })
      .mockResolvedValueOnce({
        rows: [{ total: '101', grand_total_duration_ms: 101 * 60 * 60_000, grand_open_entries_count: 0 }]
      })
      .mockResolvedValueOnce({
        rows: [
          {
            user_id: 'u-100',
            user_name: 'User 100',
            user_email: 'u100@x.test',
            project_id: 'p1',
            project_name: 'Alpha',
            entry_count: 1,
            open_entries_count: 0,
            total_duration_ms: 60 * 60_000
          }
        ]
      })

    const multiPageProjRes = await request(app).post('/api/ai/analytics/query').send({
      question: 'Which project had the most hours across all pages?'
    })
    expect(multiPageProjRes.status).toBe(200)
    expect(multiPageProjRes.body.answer).toContain(
      'Showing: tracked_hours by project for this_month. 1. Alpha 101h.'
    )
    expect(multiPageProjRes.body.rows[0].entry_count).toBe(101)
  })
})
