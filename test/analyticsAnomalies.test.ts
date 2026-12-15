// server/test/analyticsAnomalies.test.ts
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import request from 'supertest'
import { computeMean, computeStdDev, computeZScore, isZScoreFlagged } from '../src/services/anomalyStats.js'

const mockQuery = vi.fn()
const mockIsUsingMemoryFallback = vi.fn(() => false)
const mockCanAccessUserInAssignedScope = vi.fn(async () => true)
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

const mockGenerateText = vi.fn(async () => ({
  text: 'The employee logged more hours than their 28-day baseline. Statistical anomalies are signals, not proof of misconduct.',
  model: 'gemini-2.5-flash'
}))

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
  canAccessUserInAssignedScope: (...args: unknown[]) =>
    mockCanAccessUserInAssignedScope(...(args as [])),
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
  }
}))

vi.mock('../src/services/attendanceScheduleService.js', () => ({
  getSchedule: () => mockGetSchedule(),
  normalizeScheduleTimezone: (tz: string) => tz,
  normalizeWorkingDays: (days: number[]) => days
}))

import { analyticsRouter } from '../src/routes/analyticsRoutes.js'
import { aiRouter } from '../src/routes/aiRoutes.js'
import { resetAiQuotaForTests, setAiProviderForTests } from '../src/services/aiProvider.js'
import { clearAiAnomalyExplainCacheForTests } from '../src/services/aiAnomalyExplainService.js'

const app = express()
app.use(express.json())
app.use('/api', analyticsRouter)
app.use('/api', aiRouter)

const TARGET_USER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

function buildBaselineEntries(opts: {
  userId?: string
  activeDays: number
  baseMinutes: number
  jitterMinutes: number
  targetDate: string
  targetMinutes: number
}): Array<Record<string, unknown>> {
  const uid = opts.userId ?? TARGET_USER_ID
  const rows: Array<Record<string, unknown>> = []
  const targetMs = new Date(`${opts.targetDate}T09:00:00.000Z`).getTime()
  for (let i = 1; i <= opts.activeDays; i++) {
    const start = new Date(targetMs - i * 86_400_000)
    const min = opts.baseMinutes + (i % 2 === 0 ? opts.jitterMinutes : -opts.jitterMinutes)
    const end = new Date(start.getTime() + min * 60_000)
    rows.push({
      entry_id: `${uid}-e-${i}`,
      user_id: uid,
      local_date: start.toISOString().slice(0, 10),
      started_at: start.toISOString(),
      ended_at: end.toISOString(),
      duration_ms: min * 60_000,
      input_events: 100,
      bucket_count: 1
    })
  }
  const tStart = new Date(`${opts.targetDate}T09:00:00.000Z`)
  const tEnd = new Date(tStart.getTime() + opts.targetMinutes * 60_000)
  rows.push({
    entry_id: `${uid}-e-target`,
    user_id: uid,
    local_date: opts.targetDate,
    started_at: tStart.toISOString(),
    ended_at: tEnd.toISOString(),
    duration_ms: opts.targetMinutes * 60_000,
    input_events: 100,
    bucket_count: 1
  })
  return rows
}

describe('anomalyStats pure math', () => {
  it('computes mean, population stddev, z-score, and threshold check', () => {
    const values = [470, 490, 470, 490, 470, 490, 480]
    const mean = computeMean(values)
    expect(mean).toBe(480)
    const std = computeStdDev(values, mean)
    expect(std).toBeGreaterThan(8)
    const z = computeZScore(600, mean, std)
    expect(z).not.toBeNull()
    expect(z!).toBeGreaterThan(2)
    expect(isZScoreFlagged(z)).toBe(true)
    expect(isZScoreFlagged(1.5)).toBe(false)
    expect(computeZScore(500, 480, 0)).toBeNull()
  })
})

describe('analyticsAnomalies routes & explain', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockIsUsingMemoryFallback.mockReturnValue(false)
    mockCanAccessUserInAssignedScope.mockResolvedValue(true)
    resetAiQuotaForTests()
    clearAiAnomalyExplainCacheForTests()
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
    delete process.env.AI_QUOTA_ANOMALY_EXPLAIN
  })

  it('enforces role matrix and 503 memory fallback on GET /api/analytics/anomalies', async () => {
    currentAuthUser.role = 'user'
    const uRes = await request(app).get('/api/analytics/anomalies')
    expect(uRes.status).toBe(403)

    currentAuthUser.role = 'manager'
    const mRes = await request(app).get('/api/analytics/anomalies')
    expect(mRes.status).toBe(403)

    mockIsUsingMemoryFallback.mockReturnValue(true)
    currentAuthUser.role = 'admin'
    const memRes = await request(app).get('/api/analytics/anomalies')
    expect(memRes.status).toBe(503)
  })

  it('skips users with fewer than 7 active days and enforces >= 60m min deviation guard', async () => {
    // Case A: only 5 active days -> skipped even with huge spike
    mockQuery
      .mockResolvedValueOnce({
        rows: [
          {
            user_id: TARGET_USER_ID,
            user_name: 'Alice Secret',
            user_email: 'alice@secret.test',
            created_local_date: '2026-11-01'
          }
        ]
      })
      .mockResolvedValueOnce({
        rows: buildBaselineEntries({
          activeDays: 5,
          baseMinutes: 480,
          jitterMinutes: 10,
          targetDate: '2026-12-10',
          targetMinutes: 900
        })
      })
      .mockResolvedValueOnce({ rows: [{ cnt: 0 }] })

    const newUserRes = await request(app).get(
      '/api/analytics/anomalies?from=2026-12-10&to=2026-12-10'
    )
    expect(newUserRes.status).toBe(200)
    expect(newUserRes.body.items).toEqual([])
    expect(newUserRes.body.label).toBe('AI-generated suggestion, not proof of productivity')
    expect(newUserRes.body.disclaimer).toBe('Anomalies are statistical signals, not proof of misconduct.')

    // Verify stopped-entry filter in SQL
    const entriesSql = String(mockQuery.mock.calls[1][0])
    expect(entriesSql).toContain("t.status = 'stopped'")
    expect(entriesSql).toContain('t.ended_at IS NOT NULL')

    // Case B: 10 active days with tiny jitter (2m), +20m spike -> |z| > 2 but < 60m min deviation -> NOT flagged
    mockQuery.mockReset()
    mockQuery
      .mockResolvedValueOnce({
        rows: [
          {
            user_id: TARGET_USER_ID,
            user_name: 'Alice Secret',
            user_email: 'alice@secret.test',
            created_local_date: '2026-11-01'
          }
        ]
      })
      .mockResolvedValueOnce({
        rows: buildBaselineEntries({
          activeDays: 10,
          baseMinutes: 480,
          jitterMinutes: 2,
          targetDate: '2026-12-10',
          targetMinutes: 500
        })
      })
      .mockResolvedValueOnce({ rows: [{ cnt: 0 }] })

    const smallDevRes = await request(app).get(
      '/api/analytics/anomalies?from=2026-12-10&to=2026-12-10'
    )
    expect(smallDevRes.status).toBe(200)
    expect(smallDevRes.body.items).toEqual([])

    // Case C: 10 active days, +120m spike -> flagged as hours_spike
    mockQuery.mockReset()
    mockQuery
      .mockResolvedValueOnce({
        rows: [
          {
            user_id: TARGET_USER_ID,
            user_name: 'Alice Secret',
            user_email: 'alice@secret.test',
            created_local_date: '2026-11-01'
          }
        ]
      })
      .mockResolvedValueOnce({
        rows: buildBaselineEntries({
          activeDays: 10,
          baseMinutes: 480,
          jitterMinutes: 10,
          targetDate: '2026-12-10',
          targetMinutes: 600
        })
      })
      .mockResolvedValueOnce({ rows: [{ cnt: 0 }] })

    const spikeRes = await request(app).get(
      '/api/analytics/anomalies?from=2026-12-10&to=2026-12-10'
    )
    expect(spikeRes.status).toBe(200)
    expect(spikeRes.body.items).toHaveLength(1)
    expect(spikeRes.body.items[0].anomaly_type).toBe('hours_spike')
    expect(spikeRes.body.items[0].z_score).toBeGreaterThan(2)
  })

  it('POST /api/ai/anomalies/explain enforces scope, strips PII from LLM prompt, and consumes quota only on cache miss', async () => {
    process.env.AI_QUOTA_ANOMALY_EXPLAIN = '1'

    // Out of scope -> 403
    mockCanAccessUserInAssignedScope.mockResolvedValueOnce(false)
    const forbiddenRes = await request(app).post('/api/ai/anomalies/explain').send({
      user_id: TARGET_USER_ID,
      date: '2026-12-10',
      anomaly_type: 'hours_spike'
    })
    expect(forbiddenRes.status).toBe(403)

    // Cache miss -> calls provider, strips PII, consumes quota (1 of 1)
    mockQuery
      .mockResolvedValueOnce({
        rows: [
          {
            user_id: TARGET_USER_ID,
            user_name: 'Alice Secret',
            user_email: 'alice@secret.test',
            created_local_date: '2026-11-01'
          }
        ]
      })
      .mockResolvedValueOnce({
        rows: buildBaselineEntries({
          activeDays: 10,
          baseMinutes: 480,
          jitterMinutes: 10,
          targetDate: '2026-12-10',
          targetMinutes: 600
        })
      })
      .mockResolvedValueOnce({ rows: [{ cnt: 0 }] })

    const res1 = await request(app).post('/api/ai/anomalies/explain').send({
      user_id: TARGET_USER_ID,
      date: '2026-12-10',
      anomaly_type: 'hours_spike'
    })
    expect(res1.status).toBe(200)
    expect(res1.body.cached).toBe(false)
    expect(res1.body.label).toBe('AI-generated suggestion, not proof of productivity')
    expect(res1.body.disclaimer).toBe('Anomalies are statistical signals, not proof of misconduct.')
    expect(mockGenerateText).toHaveBeenCalledTimes(1)

    const llmCall = mockGenerateText.mock.calls[0][0] as { systemPrompt: string; userPrompt: string }
    expect(llmCall.userPrompt).not.toContain('Alice Secret')
    expect(llmCall.userPrompt).not.toContain('alice@secret.test')
    expect(llmCall.userPrompt).not.toContain(TARGET_USER_ID)
    expect(llmCall.userPrompt).toContain('the employee')

    // Cache hit -> succeeds even though quota (1) is exhausted, and does NOT call generateText again
    const res2 = await request(app).post('/api/ai/anomalies/explain').send({
      user_id: TARGET_USER_ID,
      date: '2026-12-10',
      anomaly_type: 'hours_spike'
    })
    expect(res2.status).toBe(200)
    expect(res2.body.cached).toBe(true)
    expect(mockGenerateText).toHaveBeenCalledTimes(1)
  })

  it('low_input_long_session skips missing-bucket sessions and < 5 bucketed baseline sessions, and handles mid-baseline enablement', async () => {
    const targetDate = '2026-12-10'
    const targetMs = new Date(`${targetDate}T09:00:00.000Z`).getTime()
    // 5 old sessions WITHOUT input_buckets (bucket_count=0) + 5 recent sessions WITH input_buckets (rate ~1.0/min with jitter)
    const rows: Array<Record<string, unknown>> = []
    for (let i = 1; i <= 10; i++) {
      const start = new Date(targetMs - i * 86_400_000)
      const end = new Date(start.getTime() + 180 * 60_000)
      const hasBuckets = i <= 5
      const events = hasBuckets ? (i % 2 === 0 ? 190 : 170) : 0
      rows.push({
        entry_id: `eb-${i}`,
        user_id: TARGET_USER_ID,
        local_date: start.toISOString().slice(0, 10),
        started_at: start.toISOString(),
        ended_at: end.toISOString(),
        duration_ms: 180 * 60_000,
        input_events: events,
        bucket_count: hasBuckets ? 3 : 0
      })
    }
    // Target session > 2h with NO buckets -> must NOT be flagged
    rows.push({
      entry_id: 'eb-target-nobucket',
      user_id: TARGET_USER_ID,
      local_date: targetDate,
      started_at: `${targetDate}T09:00:00.000Z`,
      ended_at: `${targetDate}T12:30:00.000Z`,
      duration_ms: 210 * 60_000,
      input_events: 0,
      bucket_count: 0
    })

    mockQuery
      .mockResolvedValueOnce({
        rows: [
          {
            user_id: TARGET_USER_ID,
            user_name: 'Alice Secret',
            user_email: 'alice@secret.test',
            created_local_date: '2026-11-01'
          }
        ]
      })
      .mockResolvedValueOnce({ rows })
      .mockResolvedValueOnce({ rows: [{ cnt: 0 }] })

    const noBucketRes = await request(app).get(
      `/api/analytics/anomalies?from=${targetDate}&to=${targetDate}`
    )
    expect(noBucketRes.status).toBe(200)
    expect(
      noBucketRes.body.items.filter((x: { anomaly_type: string }) => x.anomaly_type === 'low_input_long_session')
    ).toHaveLength(0)

    // Now target session > 2h WITH buckets and very low input (2 events in 180m) -> flagged because 5 baseline sessions had buckets
    rows[rows.length - 1] = {
      entry_id: 'eb-target-low',
      user_id: TARGET_USER_ID,
      local_date: targetDate,
      started_at: `${targetDate}T09:00:00.000Z`,
      ended_at: `${targetDate}T12:00:00.000Z`,
      duration_ms: 180 * 60_000,
      input_events: 2,
      bucket_count: 2
    }
    mockQuery.mockReset()
    mockQuery
      .mockResolvedValueOnce({
        rows: [
          {
            user_id: TARGET_USER_ID,
            user_name: 'Alice Secret',
            user_email: 'alice@secret.test',
            created_local_date: '2026-11-01'
          }
        ]
      })
      .mockResolvedValueOnce({ rows })
      .mockResolvedValueOnce({ rows: [{ cnt: 0 }] })

    const flaggedRes = await request(app).get(
      `/api/analytics/anomalies?from=${targetDate}&to=${targetDate}`
    )
    expect(flaggedRes.status).toBe(200)
    expect(
      flaggedRes.body.items.filter((x: { anomaly_type: string }) => x.anomaly_type === 'low_input_long_session')
    ).toHaveLength(1)
  })

  it('hours_spike and hours_drop skip today and non-working days', async () => {
    // 2026-12-12 is a Saturday (non-working day for working_days=[1..5])
    const saturday = '2026-12-12'
    mockQuery
      .mockResolvedValueOnce({
        rows: [
          {
            user_id: TARGET_USER_ID,
            user_name: 'Alice Secret',
            user_email: 'alice@secret.test',
            created_local_date: '2026-11-01'
          }
        ]
      })
      .mockResolvedValueOnce({
        rows: buildBaselineEntries({
          activeDays: 10,
          baseMinutes: 480,
          jitterMinutes: 10,
          targetDate: saturday,
          targetMinutes: 720
        })
      })
      .mockResolvedValueOnce({ rows: [{ cnt: 0 }] })

    const satRes = await request(app).get(
      `/api/analytics/anomalies?from=${saturday}&to=${saturday}`
    )
    expect(satRes.status).toBe(200)
    expect(
      satRes.body.items.filter(
        (x: { anomaly_type: string }) => x.anomaly_type === 'hours_spike' || x.anomaly_type === 'hours_drop'
      )
    ).toHaveLength(0)

    // Target date = today (UTC today) -> never evaluates hours_spike/hours_drop
    const todayUtc = new Date().toISOString().slice(0, 10)
    mockQuery.mockReset()
    mockQuery
      .mockResolvedValueOnce({
        rows: [
          {
            user_id: TARGET_USER_ID,
            user_name: 'Alice Secret',
            user_email: 'alice@secret.test',
            created_local_date: '2026-11-01'
          }
        ]
      })
      .mockResolvedValueOnce({
        rows: buildBaselineEntries({
          activeDays: 10,
          baseMinutes: 480,
          jitterMinutes: 10,
          targetDate: todayUtc,
          targetMinutes: 720
        })
      })
      .mockResolvedValueOnce({ rows: [{ cnt: 0 }] })

    const todayRes = await request(app).get(
      `/api/analytics/anomalies?from=${todayUtc}&to=${todayUtc}`
    )
    expect(todayRes.status).toBe(200)
    expect(
      todayRes.body.items.filter(
        (x: { anomaly_type: string }) => x.anomaly_type === 'hours_spike' || x.anomaly_type === 'hours_drop'
      )
    ).toHaveLength(0)
  })

  it('explain returns 404 without consuming quota when anomaly is not found', async () => {
    process.env.AI_QUOTA_ANOMALY_EXPLAIN = '1'
    // Return no rows for user -> anomaly not found
    mockQuery.mockResolvedValueOnce({ rows: [] })

    const notFoundRes = await request(app).post('/api/ai/anomalies/explain').send({
      user_id: TARGET_USER_ID,
      date: '2026-12-10',
      anomaly_type: 'hours_spike'
    })
    expect(notFoundRes.status).toBe(404)
    expect(mockGenerateText).not.toHaveBeenCalled()

    // Quota (1) must still be available for a subsequent valid explain
    mockQuery
      .mockResolvedValueOnce({
        rows: [
          {
            user_id: TARGET_USER_ID,
            user_name: 'Alice Secret',
            user_email: 'alice@secret.test',
            created_local_date: '2026-11-01'
          }
        ]
      })
      .mockResolvedValueOnce({
        rows: buildBaselineEntries({
          activeDays: 10,
          baseMinutes: 480,
          jitterMinutes: 10,
          targetDate: '2026-12-10',
          targetMinutes: 600
        })
      })
      .mockResolvedValueOnce({ rows: [{ cnt: 0 }] })

    const okRes = await request(app).post('/api/ai/anomalies/explain').send({
      user_id: TARGET_USER_ID,
      date: '2026-12-10',
      anomaly_type: 'hours_spike'
    })
    expect(okRes.status).toBe(200)
    expect(mockGenerateText).toHaveBeenCalledTimes(1)
  })

  it('detects anomalies across all 25 scoped users before paginating, applies assigned-admin scope, and returns total=2 on page 1 and empty on offset beyond total', async () => {
    currentAuthUser = {
      id: '44444444-4444-4444-8444-444444444444',
      email: 'scoped@example.com',
      name: 'Scoped Admin',
      role: 'admin',
      scope_mode: 'assigned',
      is_active: true
    }

    const users = Array.from({ length: 25 }, (_, i) => {
      const num = String(i + 1).padStart(2, '0')
      return {
        user_id: `00000000-0000-4000-8000-0000000000${num}`,
        user_name: `User ${num}`,
        user_email: `user${num}@example.com`,
        created_local_date: '2026-11-01'
      }
    })

    // Only users 22 and 25 (would be page 3 if paginated by user with limit=10) are anomalous
    const entries = [
      ...buildBaselineEntries({
        userId: users[21].user_id,
        activeDays: 10,
        baseMinutes: 480,
        jitterMinutes: 10,
        targetDate: '2026-12-10',
        targetMinutes: 600
      }),
      ...buildBaselineEntries({
        userId: users[24].user_id,
        activeDays: 10,
        baseMinutes: 480,
        jitterMinutes: 10,
        targetDate: '2026-12-10',
        targetMinutes: 660
      })
    ]

    mockQuery
      .mockResolvedValueOnce({ rows: users })
      .mockResolvedValueOnce({ rows: entries })
      .mockResolvedValueOnce({ rows: [{ cnt: 0 }] })

    const page1Res = await request(app).get(
      '/api/analytics/anomalies?from=2026-12-10&to=2026-12-10&limit=10&offset=0'
    )
    expect(page1Res.status).toBe(200)
    expect(page1Res.body.total).toBe(2)
    expect(page1Res.body.items).toHaveLength(2)
    // User 25 has larger spike (660m vs 600m -> higher |z_score|), so sorted first
    expect(page1Res.body.items[0].user_id).toBe(users[24].user_id)
    expect(page1Res.body.items[1].user_id).toBe(users[21].user_id)

    // Assigned-admin scope condition applied on users query
    const usersSql = String(mockQuery.mock.calls[0][0])
    expect(usersSql).toContain('u.id = $1')

    // Offset beyond total returns empty items with total === 2
    mockQuery.mockReset()
    mockQuery
      .mockResolvedValueOnce({ rows: users })
      .mockResolvedValueOnce({ rows: entries })
      .mockResolvedValueOnce({ rows: [{ cnt: 0 }] })

    const beyondRes = await request(app).get(
      '/api/analytics/anomalies?from=2026-12-10&to=2026-12-10&limit=10&offset=20'
    )
    expect(beyondRes.status).toBe(200)
    expect(beyondRes.body.total).toBe(2)
    expect(beyondRes.body.items).toEqual([])
  })
})
