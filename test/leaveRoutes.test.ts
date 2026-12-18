import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import request from 'supertest'

const mockQuery = vi.fn()
const mockClientQuery = vi.fn()
const mockClientRelease = vi.fn()
const mockIsUsingMemoryFallback = vi.fn(() => false)
const mockCanAccessUserInAssignedScope = vi.fn(async () => true)
const mockRecordAuditLog = vi.fn(async () => {})
const mockLoadNormalizedSchedule = vi.fn(async () => ({
  schedule: {
    id: 1,
    start_time: '09:00',
    end_time: '18:00',
    grace_minutes: 15,
    working_days: [1, 2, 3, 4, 5],
    timezone: 'Asia/Kolkata',
    standard_daily_minutes: 480,
    min_entry_seconds: 60,
    updated_by: null,
    updated_at: '2026-12-01T00:00:00.000Z'
  },
  nowLocal: { date: '2026-12-16', seconds: 36000 }
}))

let currentAuthUser = {
  id: '11111111-1111-4111-8111-111111111111',
  email: 'user@example.com',
  name: 'Employee One',
  role: 'user' as 'super_admin' | 'admin' | 'manager' | 'user',
  scope_mode: 'all' as 'all' | 'assigned',
  is_active: true
}

vi.mock('../src/db.js', () => ({
  getPool: () =>
    mockIsUsingMemoryFallback()
      ? null
      : {
          query: mockQuery,
          connect: async () => ({
            query: mockClientQuery,
            release: mockClientRelease
          })
        },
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
      const ok =
        user &&
        (roles.includes(user.role) || (user.role === 'super_admin' && roles.includes('admin')))
      if (!ok) {
        res.status(403).json({ error: 'Forbidden' })
        return
      }
      next()
    }
  }
}))

vi.mock('../src/services/notificationService.js', () => ({
  createNotifications: vi.fn(async () => []),
  emitAfterCommit: vi.fn(async () => {}),
  getLeaveAppliedApproverIds: vi.fn(async () => []),
  getAllActiveUserIds: vi.fn(async () => [])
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

vi.mock('../src/services/auditService.js', () => ({
  recordAuditLog: (...args: unknown[]) => mockRecordAuditLog(...(args as []))
}))

vi.mock('../src/services/analyticsService.js', () => ({
  loadNormalizedSchedule: () => mockLoadNormalizedSchedule()
}))

import { leaveRouter } from '../src/routes/leaveRoutes.js'

const app = express()
app.use(express.json())
app.use('/api', leaveRouter)

const CASUAL_TYPE_ID = '22222222-2222-4222-8222-222222222222'
const SICK_TYPE_ID = '33333333-3333-4333-8333-333333333333'
const REQ_ID = '44444444-4444-4444-8444-444444444444'

function resetClientMock(): void {
  mockClientQuery.mockReset()
  mockClientQuery.mockResolvedValue({ rows: [] })
}

function assertNoSensitiveAuditMetadata(): void {
  const sensitiveTokens = [
    'Private medical detail',
    'Sensitive reason',
    'Private reason text',
    'Secret approve note',
    'Secret reject note',
    'Need a day off',
    'Personal',
    'Flu',
    'New Year trip',
    'Re-apply'
  ]
  for (const call of mockRecordAuditLog.mock.calls) {
    const payload = call[0] as { action?: string; metadata?: Record<string, unknown> } | undefined
    const meta = payload?.metadata ?? {}
    expect(Object.keys(meta)).not.toContain('reason')
    expect(Object.keys(meta)).not.toContain('review_note')
    expect(Object.keys(meta)).not.toContain('note')
    if (payload?.action !== 'leave.balance.adjust') {
      expect(Object.keys(meta)).not.toContain('adjustment_note')
    }
    const serialized = JSON.stringify(meta)
    for (const token of sensitiveTokens) {
      expect(serialized).not.toContain(token)
    }
  }
}

describe('leaveRoutes', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetClientMock()
    mockIsUsingMemoryFallback.mockReturnValue(false)
    mockCanAccessUserInAssignedScope.mockResolvedValue(true)
    currentAuthUser = {
      id: '11111111-1111-4111-8111-111111111111',
      email: 'user@example.com',
      name: 'Employee One',
      role: 'user',
      scope_mode: 'all',
      is_active: true
    }
  })

  afterEach(() => {
    assertNoSensitiveAuditMetadata()
  })

  it('returns 503 when running in memory fallback mode', async () => {
    mockIsUsingMemoryFallback.mockReturnValue(true)
    const res = await request(app).get('/api/leave/types')
    expect(res.status).toBe(503)
  })

  it.each([
    { label: 'POST approve', method: 'post' as const, path: `/api/leave/requests/${REQ_ID}/approve`, body: {} },
    { label: 'POST reject', method: 'post' as const, path: `/api/leave/requests/${REQ_ID}/reject`, body: {} },
    {
      label: 'PUT policies',
      method: 'put' as const,
      path: `/api/leave/policies/${CASUAL_TYPE_ID}`,
      body: {
        yearly_quota: 12,
        allow_half_day: true,
        max_consecutive_days: null,
        min_notice_days: 0,
        carry_forward_max: 5,
        reason_required: true
      }
    },
    { label: 'POST allocate', method: 'post' as const, path: '/api/leave/balances/allocate', body: { year: 2026 } },
    {
      label: 'POST adjust',
      method: 'post' as const,
      path: '/api/leave/balances/adjust',
      body: {
        user_id: '99999999-9999-4999-8999-999999999999',
        leave_type_id: CASUAL_TYPE_ID,
        year: 2026,
        adjustment_delta: 1
      }
    },
    { label: 'POST rollover', method: 'post' as const, path: '/api/leave/balances/rollover', body: { from_year: 2026, to_year: 2027 } },
    { label: 'POST holidays', method: 'post' as const, path: '/api/holidays', body: { holiday_date: '2026-12-25', name: 'Xmas' } },
    { label: 'DELETE holidays', method: 'delete' as const, path: `/api/holidays/${REQ_ID}`, body: undefined }
  ])('returns 403 for manager on mutating route: $label', async ({ method, path, body }) => {
    currentAuthUser.role = 'manager'
    const req = body !== undefined ? request(app)[method](path).send(body) : request(app)[method](path)
    const res = await req
    expect(res.status).toBe(403)
  })

  it.each([
    { label: 'GET /api/leave/requests', method: 'get' as const, path: '/api/leave/requests', body: undefined },
    { label: 'GET /api/leave/balances', method: 'get' as const, path: '/api/leave/balances', body: undefined },
    { label: 'GET /api/leave/team-balances', method: 'get' as const, path: '/api/leave/team-balances', body: undefined },
    { label: 'POST approve', method: 'post' as const, path: `/api/leave/requests/${REQ_ID}/approve`, body: {} },
    { label: 'POST reject', method: 'post' as const, path: `/api/leave/requests/${REQ_ID}/reject`, body: {} },
    { label: 'POST allocate', method: 'post' as const, path: '/api/leave/balances/allocate', body: { year: 2026 } },
    { label: 'POST rollover', method: 'post' as const, path: '/api/leave/balances/rollover', body: { from_year: 2026, to_year: 2027 } },
    { label: 'POST holidays', method: 'post' as const, path: '/api/holidays', body: { holiday_date: '2026-12-25', name: 'Xmas' } },
    { label: 'DELETE holidays', method: 'delete' as const, path: `/api/holidays/${REQ_ID}`, body: undefined }
  ])('returns 403 for user on admin route: $label', async ({ method, path, body }) => {
    currentAuthUser.role = 'user'
    const req = body !== undefined ? request(app)[method](path).send(body) : request(app)[method](path)
    const res = await req
    expect(res.status).toBe(403)
  })

  it('omits reason from manager team requests and from calendar responses', async () => {
    currentAuthUser.role = 'manager'
    mockQuery
      .mockResolvedValueOnce({ rows: [{ cnt: '1' }] })
      .mockResolvedValueOnce({
        rows: [
          {
            id: REQ_ID,
            user_id: '99999999-9999-4999-8999-999999999999',
            user_name: 'Other User',
            user_email: 'other@example.com',
            leave_type_id: CASUAL_TYPE_ID,
            leave_code: 'casual',
            leave_name: 'Casual Leave',
            start_date: '2026-12-18',
            end_date: '2026-12-18',
            start_half: 'full',
            end_half: 'full',
            total_days: '1.0',
            reason: 'Private medical detail',
            status: 'pending',
            reviewed_by: null,
            reviewed_at: null,
            review_note: null,
            created_at: '2026-12-16T00:00:00.000Z'
          }
        ]
      })

    const listRes = await request(app).get('/api/leave/requests')
    expect(listRes.status).toBe(200)
    expect(listRes.body.items.length).toBeGreaterThan(0)
    expect('reason' in listRes.body.items[0]).toBe(false)
    expect(listRes.body.items[0].reason).toBeUndefined()

    mockQuery
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({
        rows: [
          {
            leave_date: '2026-12-18',
            user_id: '99999999-9999-4999-8999-999999999999',
            user_name: 'Other User',
            leave_code: 'casual',
            day_fraction: '1.0',
            half_slot: 'full',
            status: 'approved'
          }
        ]
      })

    const calRes = await request(app).get('/api/leave/calendar?from=2026-12-01&to=2026-12-31')
    expect(calRes.status).toBe(200)
    expect(calRes.body.leaves.length).toBeGreaterThan(0)
    expect('reason' in calRes.body.leaves[0]).toBe(false)
    expect(calRes.body.leaves[0].reason).toBeUndefined()
  })

  it('rejects past dates for casual leave and enforces 7-day backdate limit for sick leave', async () => {
    // Casual leave on past date (today is 2026-12-16)
    mockClientQuery
      .mockResolvedValueOnce({}) // BEGIN
      .mockResolvedValueOnce({}) // advisory lock
      .mockResolvedValueOnce({
        rows: [
          {
            id: CASUAL_TYPE_ID,
            code: 'casual',
            name: 'Casual Leave',
            yearly_quota: 12,
            allow_half_day: true,
            max_consecutive_days: null,
            min_notice_days: 0,
            reason_required: true
          }
        ]
      })

    const pastCasual = await request(app).post('/api/leave/requests').send({
      leave_type_id: CASUAL_TYPE_ID,
      start_date: '2026-12-15',
      end_date: '2026-12-15',
      reason: 'Personal'
    })
    expect(pastCasual.status).toBe(400)
    expect(pastCasual.body.error).toMatch(/past date/i)
    expect(mockClientRelease).toHaveBeenCalled()

    // Sick leave 8 days ago -> rejected
    resetClientMock()
    mockClientQuery
      .mockResolvedValueOnce({}) // BEGIN
      .mockResolvedValueOnce({}) // advisory lock
      .mockResolvedValueOnce({
        rows: [
          {
            id: SICK_TYPE_ID,
            code: 'sick',
            name: 'Sick Leave',
            yearly_quota: 10,
            allow_half_day: true,
            max_consecutive_days: null,
            min_notice_days: 3, // ignored for sick leave
            reason_required: true
          }
        ]
      })

    const tooOldSick = await request(app).post('/api/leave/requests').send({
      leave_type_id: SICK_TYPE_ID,
      start_date: '2026-12-08',
      end_date: '2026-12-08',
      reason: 'Flu'
    })
    expect(tooOldSick.status).toBe(400)
    expect(tooOldSick.body.error).toMatch(/backdated more than 7 days/i)
  })

  it('rejects cross-year request if later year has no balance allocation', async () => {
    // 2026-12-31 (Thu) to 2027-01-01 (Fri)
    mockClientQuery
      .mockResolvedValueOnce({}) // BEGIN
      .mockResolvedValueOnce({}) // advisory lock
      .mockResolvedValueOnce({
        rows: [
          {
            id: CASUAL_TYPE_ID,
            code: 'casual',
            name: 'Casual Leave',
            yearly_quota: 12,
            allow_half_day: true,
            max_consecutive_days: null,
            min_notice_days: 0,
            reason_required: true
          }
        ]
      })
      .mockResolvedValueOnce({ rows: [] }) // holidays
      .mockResolvedValueOnce({}) // INSERT 2026 balance
      .mockResolvedValueOnce({
        rows: [{ id: 'b-2026', allocated: 12, carried_forward: 0, adjustment: 0 }]
      })
      .mockResolvedValueOnce({ rows: [{ used_days: 0 }] }) // 2026 usage
      .mockResolvedValueOnce({ rows: [] }) // 2027 balance missing

    const res = await request(app).post('/api/leave/requests').send({
      leave_type_id: CASUAL_TYPE_ID,
      start_date: '2026-12-31',
      end_date: '2027-01-01',
      reason: 'New Year trip'
    })
    expect(res.status).toBe(400)
    expect(res.body.error).toMatch(/No leave allocation found for year 2027/i)
  })

  it('rejects overlapping pending/approved days with 409, and allows re-applying when prior request was rejected/cancelled', async () => {
    mockClientQuery
      .mockResolvedValueOnce({}) // BEGIN
      .mockResolvedValueOnce({}) // advisory lock
      .mockResolvedValueOnce({
        rows: [
          {
            id: CASUAL_TYPE_ID,
            code: 'casual',
            name: 'Casual Leave',
            yearly_quota: 12,
            allow_half_day: true,
            max_consecutive_days: null,
            min_notice_days: 0,
            reason_required: true
          }
        ]
      })
      .mockResolvedValueOnce({ rows: [] }) // holidays
      .mockResolvedValueOnce({}) // upsert balance
      .mockResolvedValueOnce({
        rows: [{ id: 'b-2026', allocated: 12, carried_forward: 0, adjustment: 0 }]
      })
      .mockResolvedValueOnce({ rows: [{ used_days: 1 }] })
      .mockResolvedValueOnce({
        rows: [{ leave_date: '2026-12-18', day_fraction: '1.0', half_slot: 'full' }]
      })

    const overlapRes = await request(app).post('/api/leave/requests').send({
      leave_type_id: CASUAL_TYPE_ID,
      start_date: '2026-12-18',
      end_date: '2026-12-18',
      reason: 'Private'
    })
    expect(overlapRes.status).toBe(409)
    // Verify overlap SQL filters to pending/approved only (ignoring rejected/cancelled)
    const overlapSql = String(
      mockClientQuery.mock.calls.find((c) => String(c[0]).includes('FROM leave_request_days d'))?.[0]
    )
    expect(overlapSql).toContain("r.status IN ('pending', 'approved')")

    // Re-apply when overlap query returns empty (rejected/cancelled ignored)
    resetClientMock()
    mockClientQuery
      .mockResolvedValueOnce({}) // BEGIN
      .mockResolvedValueOnce({}) // advisory lock
      .mockResolvedValueOnce({
        rows: [
          {
            id: CASUAL_TYPE_ID,
            code: 'casual',
            name: 'Casual Leave',
            yearly_quota: 12,
            allow_half_day: true,
            max_consecutive_days: null,
            min_notice_days: 0,
            reason_required: true
          }
        ]
      })
      .mockResolvedValueOnce({ rows: [] }) // holidays
      .mockResolvedValueOnce({}) // upsert balance
      .mockResolvedValueOnce({
        rows: [{ id: 'b-2026', allocated: 12, carried_forward: 0, adjustment: 0 }]
      })
      .mockResolvedValueOnce({ rows: [{ used_days: 0 }] })
      .mockResolvedValueOnce({ rows: [] }) // no pending/approved overlap
      .mockResolvedValueOnce({ rows: [{ id: REQ_ID }] }) // insert request
      .mockResolvedValueOnce({}) // insert day
      .mockResolvedValueOnce({}) // COMMIT
    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          id: REQ_ID,
          user_id: currentAuthUser.id,
          user_name: 'Employee One',
          user_email: 'user@example.com',
          leave_type_id: CASUAL_TYPE_ID,
          leave_code: 'casual',
          leave_name: 'Casual Leave',
          start_date: '2026-12-18',
          end_date: '2026-12-18',
          start_half: 'full',
          end_half: 'full',
          total_days: '1.0',
          reason: 'Re-apply',
          status: 'pending',
          reviewed_by: null,
          reviewed_at: null,
          review_note: null,
          created_at: '2026-12-16T00:00:00.000Z'
        }
      ]
    })

    const okRes = await request(app).post('/api/leave/requests').send({
      leave_type_id: CASUAL_TYPE_ID,
      start_date: '2026-12-18',
      end_date: '2026-12-18',
      reason: 'Re-apply'
    })
    expect(okRes.status).toBe(201)
  })

  it('returns 409 on double approve, approve-after-cancel, and when recomputed days exceed balance; enforces assigned scope and keeps reasons out of audit metadata', async () => {
    currentAuthUser = {
      id: '55555555-5555-4555-8555-555555555555',
      email: 'admin@example.com',
      name: 'Scoped Admin',
      role: 'admin',
      scope_mode: 'assigned',
      is_active: true
    }

    // 1. Out-of-scope -> 403
    mockCanAccessUserInAssignedScope.mockResolvedValueOnce(false)
    mockClientQuery
      .mockResolvedValueOnce({}) // BEGIN
      .mockResolvedValueOnce({ rows: [{ user_id: '99999999-9999-4999-8999-999999999999' }] })
      .mockResolvedValueOnce({}) // advisory lock
      .mockResolvedValueOnce({
        rows: [
          {
            id: REQ_ID,
            user_id: '99999999-9999-4999-8999-999999999999',
            leave_type_id: CASUAL_TYPE_ID,
            start_date: '2026-12-18',
            end_date: '2026-12-18',
            start_half: 'full',
            end_half: 'full',
            total_days: '1.0',
            status: 'pending',
            code: 'casual',
            yearly_quota: 12
          }
        ]
      })
    const scopeRes = await request(app).post(`/api/leave/requests/${REQ_ID}/approve`).send({})
    expect(scopeRes.status).toBe(403)

    // 2. Approve-after-cancel / double approve -> 409
    mockCanAccessUserInAssignedScope.mockResolvedValueOnce(true)
    resetClientMock()
    mockClientQuery
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({ rows: [{ user_id: '11111111-1111-4111-8111-111111111111' }] })
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({
        rows: [
          {
            id: REQ_ID,
            user_id: '11111111-1111-4111-8111-111111111111',
            leave_type_id: CASUAL_TYPE_ID,
            start_date: '2026-12-18',
            end_date: '2026-12-18',
            start_half: 'full',
            end_half: 'full',
            total_days: '1.0',
            status: 'cancelled',
            code: 'casual',
            yearly_quota: 12
          }
        ]
      })
    const staleRes = await request(app).post(`/api/leave/requests/${REQ_ID}/approve`).send({})
    expect(staleRes.status).toBe(409)

    // 3. Recomputed days exceed balance -> 409
    mockCanAccessUserInAssignedScope.mockResolvedValueOnce(true)
    resetClientMock()
    mockClientQuery
      .mockResolvedValueOnce({}) // BEGIN
      .mockResolvedValueOnce({ rows: [{ user_id: '11111111-1111-4111-8111-111111111111' }] })
      .mockResolvedValueOnce({}) // advisory lock
      .mockResolvedValueOnce({
        rows: [
          {
            id: REQ_ID,
            user_id: '11111111-1111-4111-8111-111111111111',
            leave_type_id: CASUAL_TYPE_ID,
            start_date: '2026-12-17',
            end_date: '2026-12-18',
            start_half: 'full',
            end_half: 'full',
            total_days: '1.0', // previously 1 day, now 2 working days
            status: 'pending',
            code: 'casual',
            yearly_quota: 1
          }
        ]
      })
      .mockResolvedValueOnce({ rows: [] }) // holidays removed -> now 2 days
      .mockResolvedValueOnce({}) // upsert balance
      .mockResolvedValueOnce({
        rows: [{ id: 'b-1', allocated: 1, carried_forward: 0, adjustment: 0 }]
      })
      .mockResolvedValueOnce({ rows: [{ used_days: 0 }] })
    const exceedRes = await request(app).post(`/api/leave/requests/${REQ_ID}/approve`).send({})
    expect(exceedRes.status).toBe(409)
    expect(exceedRes.body.error).toMatch(/Insufficient leave balance/i)

    // 4. Admin cancels approved past request -> 200 + audit log without reason
    mockCanAccessUserInAssignedScope.mockResolvedValueOnce(true)
    resetClientMock()
    mockClientQuery
      .mockResolvedValueOnce({}) // BEGIN
      .mockResolvedValueOnce({ rows: [{ user_id: '11111111-1111-4111-8111-111111111111' }] })
      .mockResolvedValueOnce({}) // advisory lock
      .mockResolvedValueOnce({
        rows: [
          {
            id: REQ_ID,
            user_id: '11111111-1111-4111-8111-111111111111',
            leave_type_id: CASUAL_TYPE_ID,
            start_date: '2026-12-10',
            end_date: '2026-12-10',
            total_days: '1.0',
            status: 'approved'
          }
        ]
      })
      .mockResolvedValueOnce({ rows: [{ id: REQ_ID }] }) // UPDATE
      .mockResolvedValueOnce({}) // COMMIT
    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          id: REQ_ID,
          user_id: '11111111-1111-4111-8111-111111111111',
          user_name: 'Employee One',
          user_email: 'user@example.com',
          leave_type_id: CASUAL_TYPE_ID,
          leave_code: 'casual',
          leave_name: 'Casual Leave',
          start_date: '2026-12-10',
          end_date: '2026-12-10',
          start_half: 'full',
          end_half: 'full',
          total_days: '1.0',
          reason: 'Sensitive reason',
          status: 'cancelled',
          reviewed_by: null,
          reviewed_at: null,
          review_note: null,
          created_at: '2026-12-01T00:00:00.000Z'
        }
      ]
    })

    const cancelRes = await request(app).post(`/api/leave/requests/${REQ_ID}/cancel`).send({})
    expect(cancelRes.status).toBe(200)
    expect(mockRecordAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'leave.cancel',
        targetId: REQ_ID
      })
    )
    const auditMeta = JSON.stringify(mockRecordAuditLog.mock.calls[0][0])
    expect(auditMeta).not.toContain('Sensitive reason')
  })

  it('rejects applyLeave with 400 when balance is insufficient', async () => {
    mockClientQuery
      .mockResolvedValueOnce({}) // BEGIN
      .mockResolvedValueOnce({}) // advisory lock
      .mockResolvedValueOnce({
        rows: [
          {
            id: CASUAL_TYPE_ID,
            code: 'casual',
            name: 'Casual Leave',
            yearly_quota: 2,
            allow_half_day: true,
            max_consecutive_days: null,
            min_notice_days: 0,
            reason_required: true
          }
        ]
      })
      .mockResolvedValueOnce({ rows: [] }) // holidays
      .mockResolvedValueOnce({}) // upsert balance
      .mockResolvedValueOnce({
        rows: [{ id: 'b-2026', allocated: 2, carried_forward: 0, adjustment: 0 }]
      })
      .mockResolvedValueOnce({ rows: [{ used_days: 2 }] }) // already used 2 of 2

    const res = await request(app).post('/api/leave/requests').send({
      leave_type_id: CASUAL_TYPE_ID,
      start_date: '2026-12-18',
      end_date: '2026-12-18',
      reason: 'Need a day off'
    })
    expect(res.status).toBe(400)
    expect(res.body.error).toMatch(/Insufficient leave balance/i)
  })

  const setupScopedRolloverMocks = () => {
    currentAuthUser = {
      id: '55555555-5555-4555-8555-555555555555',
      email: 'admin@example.com',
      name: 'Scoped Admin',
      role: 'admin',
      scope_mode: 'assigned',
      is_active: true
    }
    resetClientMock()
    mockClientQuery
      .mockResolvedValueOnce({}) // BEGIN
      .mockResolvedValueOnce({ rows: [{ id: '11111111-1111-4111-8111-111111111111' }] }) // scoped users
      .mockResolvedValueOnce({ rowCount: 2 }) // INSERT ... ON CONFLICT DO UPDATE
      .mockResolvedValueOnce({}) // COMMIT
  }

  const getRolloverInsertSql = (): string =>
    String(
      mockClientQuery.mock.calls.find((c) =>
        String(c[0]).includes('INSERT INTO leave_balances')
      )?.[0]
    )

  it('rolls over balances capped by carry_forward_max', async () => {
    setupScopedRolloverMocks()
    const res = await request(app)
      .post('/api/leave/balances/rollover')
      .send({ from_year: 2026, to_year: 2027 })
    expect(res.status).toBe(200)
    const sql = getRolloverInsertSql()
    expect(sql).toContain('LEAST(')
    expect(sql).toContain('lp.carry_forward_max')
    expect(sql).toContain('lp.carry_forward_max > 0')
  })

  it('creates missing to_year balance row during rollover', async () => {
    setupScopedRolloverMocks()
    const res = await request(app)
      .post('/api/leave/balances/rollover')
      .send({ from_year: 2026, to_year: 2027 })
    expect(res.status).toBe(200)
    const sql = getRolloverInsertSql()
    expect(sql).toContain('INSERT INTO leave_balances (user_id, leave_type_id, year, allocated, carried_forward, adjustment, updated_by)')
    expect(sql).toContain('SELECT user_id, leave_type_id, $3, yearly_quota, cf_amount, 0, $4')
  })

  it('runs rollover idempotently on a second execution', async () => {
    setupScopedRolloverMocks()
    const first = await request(app)
      .post('/api/leave/balances/rollover')
      .send({ from_year: 2026, to_year: 2027 })
    expect(first.status).toBe(200)
    expect(first.body.rolled_over_count).toBe(2)

    const sql = getRolloverInsertSql()
    expect(sql).toContain('ON CONFLICT (user_id, leave_type_id, year)')
    expect(sql).toContain('DO UPDATE SET')
    expect(sql).toContain('carried_forward = EXCLUDED.carried_forward')

    setupScopedRolloverMocks()
    const second = await request(app)
      .post('/api/leave/balances/rollover')
      .send({ from_year: 2026, to_year: 2027 })
    expect(second.status).toBe(200)
    expect(second.body.rolled_over_count).toBe(2)
    expect(mockRecordAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'leave.balance.rollover'
      })
    )
  })

  it('excludes unpaid leave from rollover', async () => {
    setupScopedRolloverMocks()
    const res = await request(app)
      .post('/api/leave/balances/rollover')
      .send({ from_year: 2026, to_year: 2027 })
    expect(res.status).toBe(200)
    expect(getRolloverInsertSql()).toContain("lt.code <> 'unpaid'")
  })

  it('enforces assigned-admin scope during rollover', async () => {
    setupScopedRolloverMocks()
    const res = await request(app)
      .post('/api/leave/balances/rollover')
      .send({ from_year: 2026, to_year: 2027 })
    expect(res.status).toBe(200)
    const userScopeCall = mockClientQuery.mock.calls.find((c) =>
      String(c[0]).includes('FROM users u WHERE')
    )
    expect(String(userScopeCall?.[0])).toContain('u.admin_id =')
  })

  it('enforces assigned scope on allocate and adjust, and keeps reason/review_note out of approve/reject/adjust audit logs', async () => {
    currentAuthUser = {
      id: '55555555-5555-4555-8555-555555555555',
      email: 'admin@example.com',
      name: 'Scoped Admin',
      role: 'admin',
      scope_mode: 'assigned',
      is_active: true
    }

    // 1. allocate applies assigned scope in SQL
    resetClientMock()
    mockClientQuery
      .mockResolvedValueOnce({}) // BEGIN
      .mockResolvedValueOnce({ rows: [{ id: '11111111-1111-4111-8111-111111111111' }] }) // users
      .mockResolvedValueOnce({ rows: [{ id: CASUAL_TYPE_ID, yearly_quota: 12 }] }) // types
      .mockResolvedValueOnce({ rowCount: 1 }) // upsert balance
      .mockResolvedValueOnce({}) // COMMIT
    const allocRes = await request(app)
      .post('/api/leave/balances/allocate')
      .send({ year: 2026 })
    expect(allocRes.status).toBe(200)
    const allocUsersSql = String(
      mockClientQuery.mock.calls.find((c) => String(c[0]).includes('FROM users u WHERE'))?.[0]
    )
    expect(allocUsersSql).toContain('u.admin_id =')

    // 2. adjust rejects out-of-scope user with 403
    mockCanAccessUserInAssignedScope.mockResolvedValueOnce(false)
    const adjOutRes = await request(app)
      .post('/api/leave/balances/adjust')
      .send({
        user_id: '99999999-9999-4999-8999-999999999999',
        leave_type_id: CASUAL_TYPE_ID,
        year: 2026,
        adjustment_delta: 2
      })
    expect(adjOutRes.status).toBe(403)

    // 3. approve + reject audit logs omit reason and review_note
    mockCanAccessUserInAssignedScope.mockResolvedValue(true)
    resetClientMock()
    mockClientQuery
      .mockResolvedValueOnce({}) // BEGIN
      .mockResolvedValueOnce({ rows: [{ user_id: '11111111-1111-4111-8111-111111111111' }] })
      .mockResolvedValueOnce({}) // advisory lock
      .mockResolvedValueOnce({
        rows: [
          {
            id: REQ_ID,
            user_id: '11111111-1111-4111-8111-111111111111',
            leave_type_id: CASUAL_TYPE_ID,
            start_date: '2026-12-18',
            end_date: '2026-12-18',
            start_half: 'full',
            end_half: 'full',
            total_days: '1.0',
            status: 'pending',
            code: 'casual',
            yearly_quota: 12
          }
        ]
      })
      .mockResolvedValueOnce({ rows: [] }) // holidays
      .mockResolvedValueOnce({}) // upsert balance
      .mockResolvedValueOnce({
        rows: [{ id: 'b-2026', allocated: 12, carried_forward: 0, adjustment: 0 }]
      })
      .mockResolvedValueOnce({ rows: [{ used_days: 0 }] })
      .mockResolvedValueOnce({ rows: [] }) // overlaps
      .mockResolvedValueOnce({ rows: [{ id: REQ_ID }] }) // UPDATE
      .mockResolvedValueOnce({}) // COMMIT
    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          id: REQ_ID,
          user_id: '11111111-1111-4111-8111-111111111111',
          user_name: 'Employee One',
          user_email: 'user@example.com',
          leave_type_id: CASUAL_TYPE_ID,
          leave_code: 'casual',
          leave_name: 'Casual Leave',
          start_date: '2026-12-18',
          end_date: '2026-12-18',
          start_half: 'full',
          end_half: 'full',
          total_days: '1.0',
          reason: 'Private reason text',
          status: 'approved',
          reviewed_by: currentAuthUser.id,
          reviewed_at: '2026-12-16T00:00:00.000Z',
          review_note: 'Secret approve note',
          created_at: '2026-12-01T00:00:00.000Z'
        }
      ]
    })

    mockRecordAuditLog.mockClear()
    const approveRes = await request(app)
      .post(`/api/leave/requests/${REQ_ID}/approve`)
      .send({ note: 'Secret approve note' })
    expect(approveRes.status).toBe(200)
    const approveAudit = JSON.stringify(mockRecordAuditLog.mock.calls[0][0])
    expect(approveAudit).not.toContain('Secret approve note')
    expect(approveAudit).not.toContain('review_note')
    expect(approveAudit).not.toContain('reason')

    resetClientMock()
    mockClientQuery
      .mockResolvedValueOnce({}) // BEGIN
      .mockResolvedValueOnce({
        rows: [
          {
            id: REQ_ID,
            user_id: '11111111-1111-4111-8111-111111111111',
            leave_type_id: CASUAL_TYPE_ID,
            start_date: '2026-12-18',
            end_date: '2026-12-18',
            total_days: '1.0',
            status: 'pending'
          }
        ]
      })
      .mockResolvedValueOnce({ rows: [{ id: REQ_ID }] }) // UPDATE
      .mockResolvedValueOnce({}) // COMMIT
    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          id: REQ_ID,
          user_id: '11111111-1111-4111-8111-111111111111',
          user_name: 'Employee One',
          user_email: 'user@example.com',
          leave_type_id: CASUAL_TYPE_ID,
          leave_code: 'casual',
          leave_name: 'Casual Leave',
          start_date: '2026-12-18',
          end_date: '2026-12-18',
          start_half: 'full',
          end_half: 'full',
          total_days: '1.0',
          reason: 'Private reason text',
          status: 'rejected',
          reviewed_by: currentAuthUser.id,
          reviewed_at: '2026-12-16T00:00:00.000Z',
          review_note: 'Secret reject note',
          created_at: '2026-12-01T00:00:00.000Z'
        }
      ]
    })

    mockRecordAuditLog.mockClear()
    const rejectRes = await request(app)
      .post(`/api/leave/requests/${REQ_ID}/reject`)
      .send({ note: 'Secret reject note' })
    expect(rejectRes.status).toBe(200)
    const rejectAudit = JSON.stringify(mockRecordAuditLog.mock.calls[0][0])
    expect(rejectAudit).not.toContain('Secret reject note')
    expect(rejectAudit).not.toContain('review_note')
    expect(rejectAudit).not.toContain('reason')
  })

  it.each(['user', 'manager'] as const)(
    'returns 403 when %s attempts to cancel another user request',
    async (role) => {
      currentAuthUser.role = role
      resetClientMock()
      mockClientQuery
        .mockResolvedValueOnce({}) // BEGIN
        .mockResolvedValueOnce({
          rows: [{ user_id: '99999999-9999-4999-8999-999999999999' }]
        }) // owner lookup
        .mockResolvedValueOnce({}) // advisory lock
        .mockResolvedValueOnce({
          rows: [
            {
              id: REQ_ID,
              user_id: '99999999-9999-4999-8999-999999999999',
              leave_type_id: CASUAL_TYPE_ID,
              start_date: '2026-12-20',
              end_date: '2026-12-20',
              total_days: '1.0',
              status: 'pending'
            }
          ]
        })

      const res = await request(app).post(`/api/leave/requests/${REQ_ID}/cancel`).send({})
      expect(res.status).toBe(403)
    }
  )

  it('POST /api/leave/preview is read-only (no locks/writes) and returns days, balance impact, and inline errors', async () => {
    mockQuery
      .mockResolvedValueOnce({
        rows: [
          {
            id: CASUAL_TYPE_ID,
            code: 'casual',
            name: 'Casual Leave',
            yearly_quota: 12,
            allow_half_day: true,
            max_consecutive_days: null,
            min_notice_days: 0
          }
        ]
      }) // policy lookup
      .mockResolvedValueOnce({ rows: [] }) // holidays
      .mockResolvedValueOnce({
        rows: [{ id: 'b-2026', allocated: 12, carried_forward: 0, adjustment: 0 }]
      }) // balance lookup (no FOR UPDATE)
      .mockResolvedValueOnce({ rows: [{ used_days: 2 }] }) // usage
      .mockResolvedValueOnce({ rows: [] }) // overlaps

    const res = await request(app).post('/api/leave/preview').send({
      leave_type_id: CASUAL_TYPE_ID,
      start_date: '2026-12-17',
      end_date: '2026-12-18',
      start_half: 'second_half',
      end_half: 'full'
    })
    expect(res.status).toBe(200)
    expect(res.body).toEqual({
      days: [
        { date: '2026-12-17', fraction: 0.5 },
        { date: '2026-12-18', fraction: 1.0 }
      ],
      total_days: 1.5,
      per_year_balance_impact: [
        {
          year: 2026,
          requested_days: 1.5,
          remaining_before: 10,
          remaining_after: 8.5
        }
      ],
      errors: []
    })
    // Ensure no transaction / lock / insert was executed
    expect(mockClientQuery).not.toHaveBeenCalled()
    for (const call of mockQuery.mock.calls) {
      const sql = String(call[0])
      expect(sql).not.toContain('FOR UPDATE')
      expect(sql).not.toContain('INSERT INTO')
      expect(sql).not.toContain('pg_advisory_xact_lock')
    }
  })

  it('rejects user cancelling a past approved request with 409', async () => {
    currentAuthUser.role = 'user'
    resetClientMock()
    mockClientQuery
      .mockResolvedValueOnce({}) // BEGIN
      .mockResolvedValueOnce({ rows: [{ user_id: currentAuthUser.id }] }) // owner lookup
      .mockResolvedValueOnce({}) // advisory lock
      .mockResolvedValueOnce({
        rows: [
          {
            id: REQ_ID,
            user_id: currentAuthUser.id,
            leave_type_id: CASUAL_TYPE_ID,
            start_date: '2026-12-10', // past relative to mocked today 2026-12-16
            end_date: '2026-12-10',
            total_days: '1.0',
            status: 'approved'
          }
        ]
      })

    const res = await request(app).post(`/api/leave/requests/${REQ_ID}/cancel`).send({})
    expect(res.status).toBe(409)
    expect(res.body.error).toMatch(/future approved/i)
  })

  it('supports dry_run allocation preview with scope filter and skips/reports out-of-scope user_ids on commit', async () => {
    currentAuthUser = {
      id: '55555555-5555-4555-8555-555555555555',
      email: 'admin@example.com',
      name: 'Scoped Admin',
      role: 'admin',
      scope_mode: 'assigned',
      is_active: true
    }

    // 1. dry_run: true uses pool.query with scope filter and performs no writes or audit logs
    mockQuery
      .mockResolvedValueOnce({ rows: [{ id: '11111111-1111-4111-8111-111111111111' }] }) // 1 in-scope user
      .mockResolvedValueOnce({
        rows: [
          { id: CASUAL_TYPE_ID, yearly_quota: 12 },
          { id: SICK_TYPE_ID, yearly_quota: 10 }
        ]
      })

    const previewRes = await request(app)
      .post('/api/leave/balances/allocate')
      .send({
        year: 2026,
        user_ids: [
          '11111111-1111-4111-8111-111111111111',
          '99999999-9999-4999-8999-999999999999' // out of scope
        ],
        dry_run: true
      })
    expect(previewRes.status).toBe(200)
    expect(previewRes.body).toEqual({
      dry_run: true,
      user_count: 1,
      leave_types_count: 2,
      estimated_rows: 2,
      skipped_out_of_scope_count: 1,
      skipped_below_committed: [],
      updated_count: 0
    })
    expect(mockClientQuery).not.toHaveBeenCalled()
    expect(mockRecordAuditLog).not.toHaveBeenCalled()

    // 2. Commit recomputes scope and skips out-of-scope user_ids, reporting skipped_out_of_scope_count
    resetClientMock()
    mockClientQuery
      .mockResolvedValueOnce({}) // BEGIN
      .mockResolvedValueOnce({ rows: [{ id: '11111111-1111-4111-8111-111111111111' }] }) // only 1 in-scope
      .mockResolvedValueOnce({ rows: [{ id: CASUAL_TYPE_ID, yearly_quota: 12 }] })
      .mockResolvedValueOnce({ rowCount: 1 }) // INSERT
      .mockResolvedValueOnce({}) // COMMIT

    const commitRes = await request(app)
      .post('/api/leave/balances/allocate')
      .send({
        year: 2026,
        user_ids: [
          '11111111-1111-4111-8111-111111111111',
          '99999999-9999-4999-8999-999999999999'
        ],
        dry_run: false
      })
    expect(commitRes.status).toBe(200)
    expect(commitRes.body.skipped_out_of_scope_count).toBe(1)
    expect(commitRes.body.updated_count).toBe(1)
  })

  it('stores adjustment_note (max 200 chars) in audit metadata on balance adjustment', async () => {
    currentAuthUser = {
      id: '55555555-5555-4555-8555-555555555555',
      email: 'admin@example.com',
      name: 'Scoped Admin',
      role: 'admin',
      scope_mode: 'all',
      is_active: true
    }

    const tooLong = await request(app)
      .post('/api/leave/balances/adjust')
      .send({
        user_id: '11111111-1111-4111-8111-111111111111',
        leave_type_id: CASUAL_TYPE_ID,
        year: 2026,
        adjustment_delta: 1,
        adjustment_note: 'x'.repeat(201)
      })
    expect(tooLong.status).toBe(400)

    resetClientMock()
    mockClientQuery
      .mockResolvedValueOnce({}) // BEGIN
      .mockResolvedValueOnce({ rows: [{ code: 'casual', yearly_quota: 12 }] })
      .mockResolvedValueOnce({}) // INSERT DO NOTHING
      .mockResolvedValueOnce({ rows: [{ allocated: 12, carried_forward: 0, adjustment: 0 }] }) // FOR UPDATE
      .mockResolvedValueOnce({ rows: [{ used_days: 0 }] }) // usage
      .mockResolvedValueOnce({}) // UPDATE
      .mockResolvedValueOnce({}) // COMMIT
    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          leave_type_id: CASUAL_TYPE_ID,
          code: 'casual',
          name: 'Casual Leave',
          is_paid: true,
          yearly_quota: 12,
          allocated: 12,
          carried_forward: 0,
          adjustment: 1,
          used: 0,
          pending: 0
        }
      ]
    })

    const okRes = await request(app)
      .post('/api/leave/balances/adjust')
      .send({
        user_id: '11111111-1111-4111-8111-111111111111',
        leave_type_id: CASUAL_TYPE_ID,
        year: 2026,
        adjustment_delta: 1,
        adjustment_note: 'Compensatory credit'
      })
    expect(okRes.status).toBe(200)
    expect(mockRecordAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'leave.balance.adjust',
        metadata: expect.objectContaining({
          adjustment_note: 'Compensatory credit',
          forced: false
        })
      })
    )
  })

  it('allocate defaults to insert-only (DO NOTHING) and requires overwrite_existing=true to overwrite with audit log', async () => {
    currentAuthUser = {
      id: '55555555-5555-4555-8555-555555555555',
      email: 'admin@example.com',
      name: 'Admin',
      role: 'admin',
      scope_mode: 'all',
      is_active: true
    }

    // Default: DO NOTHING
    resetClientMock()
    mockClientQuery
      .mockResolvedValueOnce({}) // BEGIN
      .mockResolvedValueOnce({ rows: [{ id: '11111111-1111-4111-8111-111111111111' }] })
      .mockResolvedValueOnce({ rows: [{ id: CASUAL_TYPE_ID, yearly_quota: 12 }] })
      .mockResolvedValueOnce({ rowCount: 0 })
      .mockResolvedValueOnce({}) // COMMIT
    const defaultRes = await request(app)
      .post('/api/leave/balances/allocate')
      .send({ year: 2026 })
    expect(defaultRes.status).toBe(200)
    const defaultSql = String(
      mockClientQuery.mock.calls.find((c) => String(c[0]).includes('INSERT INTO leave_balances'))?.[0]
    )
    expect(defaultSql).toContain('DO NOTHING')
    expect(defaultSql).not.toContain('DO UPDATE SET')

    // Explicit overwrite_existing: true -> locks balance rows, skips rows below used+pending, updates safe rows + audit metadata
    resetClientMock()
    mockRecordAuditLog.mockClear()
    mockClientQuery
      .mockResolvedValueOnce({}) // BEGIN
      .mockResolvedValueOnce({
        rows: [
          { id: '11111111-1111-4111-8111-111111111111' },
          { id: '22222222-2222-4222-8222-222222222222' }
        ]
      })
      .mockResolvedValueOnce({ rows: [{ id: CASUAL_TYPE_ID, yearly_quota: 5 }] })
      .mockResolvedValueOnce({
        rows: [
          { user_id: '11111111-1111-4111-8111-111111111111', carried_forward: 0, adjustment: 0 },
          { user_id: '22222222-2222-4222-8222-222222222222', carried_forward: 0, adjustment: 0 }
        ]
      }) // FOR UPDATE
      .mockResolvedValueOnce({
        rows: [
          { user_id: '22222222-2222-4222-8222-222222222222', used_days: 8 } // 8 committed > 5 allocated -> skipped!
        ]
      })
      .mockResolvedValueOnce({ rowCount: 1 }) // only user 11111111... updated
      .mockResolvedValueOnce({}) // COMMIT
    const overwriteRes = await request(app)
      .post('/api/leave/balances/allocate')
      .send({ year: 2026, allocated: 5, overwrite_existing: true })
    expect(overwriteRes.status).toBe(200)
    expect(overwriteRes.body.skipped_below_committed).toEqual([
      {
        user_id: '22222222-2222-4222-8222-222222222222',
        leave_type_id: CASUAL_TYPE_ID,
        requested_allocated: 5,
        committed_days: 8
      }
    ])
    const overwriteSql = String(
      mockClientQuery.mock.calls.find((c) => String(c[0]).includes('INSERT INTO leave_balances'))?.[0]
    )
    expect(overwriteSql).toContain('DO UPDATE SET')
    expect(mockRecordAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'leave.balance.allocate',
        metadata: expect.objectContaining({
          overwrite_existing: true,
          skipped_below_committed_count: 1,
          updated_count: 1
        })
      })
    )
  })

  it('rejects adjustBalance with 409 if remaining would drop below 0 (used+pending), unless super_admin passes force=true', async () => {
    currentAuthUser = {
      id: '55555555-5555-4555-8555-555555555555',
      email: 'admin@example.com',
      name: 'Admin',
      role: 'admin',
      scope_mode: 'all',
      is_active: true
    }

    // 12 allocated, 10 used+pending -> -5 delta => remaining -3 -> 409
    resetClientMock()
    mockClientQuery
      .mockResolvedValueOnce({}) // BEGIN
      .mockResolvedValueOnce({ rows: [{ code: 'casual', yearly_quota: 12 }] })
      .mockResolvedValueOnce({}) // INSERT DO NOTHING
      .mockResolvedValueOnce({ rows: [{ allocated: 12, carried_forward: 0, adjustment: 0 }] })
      .mockResolvedValueOnce({ rows: [{ used_days: 10 }] })

    const conflictRes = await request(app)
      .post('/api/leave/balances/adjust')
      .send({
        user_id: '11111111-1111-4111-8111-111111111111',
        leave_type_id: CASUAL_TYPE_ID,
        year: 2026,
        adjustment_delta: -5
      })
    expect(conflictRes.status).toBe(409)

    // Non-super_admin passing force: true -> 403
    const forbiddenForce = await request(app)
      .post('/api/leave/balances/adjust')
      .send({
        user_id: '11111111-1111-4111-8111-111111111111',
        leave_type_id: CASUAL_TYPE_ID,
        year: 2026,
        adjustment_delta: -5,
        force: true
      })
    expect(forbiddenForce.status).toBe(403)

    // super_admin passing force: true -> 200 with forced: true audit log
    currentAuthUser.role = 'super_admin'
    resetClientMock()
    mockRecordAuditLog.mockClear()
    mockClientQuery
      .mockResolvedValueOnce({}) // BEGIN
      .mockResolvedValueOnce({ rows: [{ code: 'casual', yearly_quota: 12 }] })
      .mockResolvedValueOnce({}) // INSERT DO NOTHING
      .mockResolvedValueOnce({ rows: [{ allocated: 12, carried_forward: 0, adjustment: 0 }] })
      .mockResolvedValueOnce({ rows: [{ used_days: 10 }] })
      .mockResolvedValueOnce({}) // UPDATE
      .mockResolvedValueOnce({}) // COMMIT
    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          leave_type_id: CASUAL_TYPE_ID,
          code: 'casual',
          name: 'Casual Leave',
          is_paid: true,
          yearly_quota: 12,
          allocated: 12,
          carried_forward: 0,
          adjustment: -5,
          used: 10,
          pending: 0
        }
      ]
    })

    const forcedRes = await request(app)
      .post('/api/leave/balances/adjust')
      .send({
        user_id: '11111111-1111-4111-8111-111111111111',
        leave_type_id: CASUAL_TYPE_ID,
        year: 2026,
        adjustment_delta: -5,
        adjustment_note: 'HR override',
        force: true
      })
    expect(forcedRes.status).toBe(200)
    expect(mockRecordAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'leave.balance.adjust',
        metadata: expect.objectContaining({
          forced: true,
          adjustment_note: 'HR override'
        })
      })
    )
  })

  it('GET /api/leave/team-balances validates page_size <= 50 and skips balances query on empty page', async () => {
    currentAuthUser.role = 'manager'
    const badSize = await request(app).get('/api/leave/team-balances?page_size=51')
    expect(badSize.status).toBe(400)

    mockQuery
      .mockResolvedValueOnce({ rows: [{ total: 2 }] }) // COUNT
      .mockResolvedValueOnce({ rows: [] }) // empty page 9

    const emptyPage = await request(app).get('/api/leave/team-balances?page=9&page_size=10')
    expect(emptyPage.status).toBe(200)
    expect(emptyPage.body).toEqual({
      year: 2026,
      page: 9,
      page_size: 10,
      total: 2,
      items: []
    })
    // Only COUNT and PAGE queries ran; balances query was skipped
    expect(mockQuery).toHaveBeenCalledTimes(2)
  })

  it('POST /api/holidays validates single vs range, max 31 days, and rejects manager/user with 403', async () => {
    currentAuthUser.role = 'manager'
    const mgrRes = await request(app)
      .post('/api/holidays')
      .send({ holiday_date: '2026-12-25', name: 'Christmas' })
    expect(mgrRes.status).toBe(403)

    currentAuthUser.role = 'admin'
    const bothRes = await request(app)
      .post('/api/holidays')
      .send({
        holiday_date: '2026-12-25',
        start_date: '2026-12-25',
        end_date: '2026-12-26',
        name: 'Conflict'
      })
    expect(bothRes.status).toBe(400)

    const neitherRes = await request(app).post('/api/holidays').send({ name: 'Missing dates' })
    expect(neitherRes.status).toBe(400)

    const invertedRes = await request(app)
      .post('/api/holidays')
      .send({ start_date: '2026-12-26', end_date: '2026-12-25', name: 'Inverted' })
    expect(invertedRes.status).toBe(400)

    const tooLongRes = await request(app)
      .post('/api/holidays')
      .send({ start_date: '2026-01-01', end_date: '2026-02-05', name: 'Too long' })
    expect(tooLongRes.status).toBe(400)

    const skipOnSingleRes = await request(app)
      .post('/api/holidays')
      .send({ holiday_date: '2026-12-25', skip_existing: true, name: 'Christmas' })
    expect(skipOnSingleRes.status).toBe(400)

    resetClientMock()
    mockClientQuery
      .mockResolvedValueOnce({}) // BEGIN
      .mockResolvedValueOnce({ rows: [{ holiday_date: '2026-12-25', name: 'Christmas' }] }) // existing
      .mockResolvedValueOnce({}) // ROLLBACK
    const conflictRes = await request(app)
      .post('/api/holidays')
      .send({ start_date: '2026-12-25', end_date: '2026-12-26', name: 'Break' })
    expect(conflictRes.status).toBe(409)
    expect(conflictRes.body.conflicts).toEqual([{ date: '2026-12-25', name: 'Christmas' }])
    expect(typeof conflictRes.body.error).toBe('string')
  })

  it('PATCH /api/holidays/:id and DELETE /api/holidays/:id support role checks, validation, and dry_run', async () => {
    const HOL_ID = '44444444-4444-4444-8444-444444444444'
    currentAuthUser.role = 'manager'
    const mgrPatch = await request(app)
      .patch(`/api/holidays/${HOL_ID}`)
      .send({ holiday_date: '2026-12-25', name: 'Christmas' })
    expect(mgrPatch.status).toBe(403)

    currentAuthUser.role = 'user'
    const userPatch = await request(app)
      .patch(`/api/holidays/${HOL_ID}`)
      .send({ holiday_date: '2026-12-25', name: 'Christmas' })
    expect(userPatch.status).toBe(403)

    currentAuthUser.role = 'admin'
    const badId = await request(app)
      .patch('/api/holidays/not-a-uuid')
      .send({ holiday_date: '2026-12-25', name: 'Christmas' })
    expect(badId.status).toBe(400)

    resetClientMock()
    mockClientQuery
      .mockResolvedValueOnce({}) // BEGIN
      .mockResolvedValueOnce({
        rows: [{ id: HOL_ID, holiday_date: '2026-12-25', name: 'Old', created_at: '2026-01-01' }]
      })
      .mockResolvedValueOnce({ rows: [{ id: 'r1', user_id: 'u1' }] }) // countLeaveRequestsSpanningDate
      .mockResolvedValueOnce({}) // ROLLBACK
    const delDry = await request(app).delete(`/api/holidays/${HOL_ID}?dry_run=true`)
    expect(delDry.status).toBe(200)
    expect(delDry.body).toEqual({
      dry_run: true,
      id: HOL_ID,
      affected_leave_requests: 1,
      affected_users: 1
    })
  })

  it('POST /api/holidays/bulk-delete enforces admin roles, validates holiday_ids, and supports dry_run', async () => {
    const HOL_ID_1 = '44444444-4444-4444-8444-444444444444'
    const HOL_ID_2 = '55555555-5555-4555-8555-555555555555'
    currentAuthUser.role = 'manager'
    const mgrRes = await request(app)
      .post('/api/holidays/bulk-delete')
      .send({ holiday_ids: [HOL_ID_1] })
    expect(mgrRes.status).toBe(403)

    currentAuthUser.role = 'admin'
    const emptyRes = await request(app)
      .post('/api/holidays/bulk-delete')
      .send({ holiday_ids: [] })
    expect(emptyRes.status).toBe(400)

    resetClientMock()
    mockClientQuery
      .mockResolvedValueOnce({}) // BEGIN
      .mockResolvedValueOnce({
        rows: [
          { id: HOL_ID_1, holiday_date: '2026-12-25' },
          { id: HOL_ID_2, holiday_date: '2026-12-26' }
        ]
      })
      .mockResolvedValueOnce({ rows: [{ id: 'r1', user_id: 'u1' }] })
      .mockResolvedValueOnce({}) // ROLLBACK

    const dryRes = await request(app)
      .post('/api/holidays/bulk-delete')
      .send({ holiday_ids: [HOL_ID_1, HOL_ID_2], dry_run: true })
    expect(dryRes.status).toBe(200)
    expect(dryRes.body).toEqual({
      dry_run: true,
      count: 2,
      affected_leave_requests: 1,
      affected_users: 1
    })
  })

  it('returns 403 when a scope-all admin or the applicant admin tries to approve an admin leave request', async () => {
    const reqId = '11111111-1111-4111-8111-111111111111'
    const adminApplicantId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const scopeAllAdminId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const typeId = '22222222-2222-4222-8222-222222222222'

    mockClientQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('SELECT user_id FROM leave_requests')) {
        return { rows: [{ user_id: adminApplicantId }] }
      }
      if (sql.includes('FROM leave_requests r') && sql.includes('FOR UPDATE OF r')) {
        return {
          rows: [
            {
              id: reqId,
              user_id: adminApplicantId,
              user_role: 'admin',
              leave_type_id: typeId,
              start_date: '2026-12-22',
              end_date: '2026-12-22',
              start_half: 'full',
              end_half: 'full',
              total_days: 1,
              status: 'pending',
              code: 'casual',
              yearly_quota: 12
            }
          ]
        }
      }
      return { rows: [] }
    })

    // Scope-all admin tries to approve admin applicant -> 403
    currentAuthUser = {
      id: scopeAllAdminId,
      email: 'scopeall@test.com',
      name: 'Scope All Admin',
      role: 'admin',
      scope_mode: 'all',
      is_active: true
    }
    const adminApproveRes = await request(app)
      .post(`/api/leave/requests/${reqId}/approve`)
      .send({ note: 'SECRET_ADMIN_NOTE' })
    expect(adminApproveRes.status).toBe(403)
    expect(JSON.stringify(adminApproveRes.body)).not.toContain('SECRET_ADMIN_NOTE')

    // Admin applicant tries to approve own request -> 403
    currentAuthUser = {
      id: adminApplicantId,
      email: 'admin@test.com',
      name: 'Admin Applicant',
      role: 'admin',
      scope_mode: 'assigned',
      is_active: true
    }
    const selfApproveRes = await request(app)
      .post(`/api/leave/requests/${reqId}/approve`)
      .send({})
    expect(selfApproveRes.status).toBe(403)
  })

  it('returns 403 when an admin tries to reject an admin leave request, and 200 when super_admin rejects', async () => {
    const reqId = '11111111-1111-4111-8111-111111111111'
    const adminApplicantId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const scopeAllAdminId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const superAdminId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
    const typeId = '22222222-2222-4222-8222-222222222222'

    mockClientQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM leave_requests r') && sql.includes('FOR UPDATE OF r')) {
        return {
          rows: [
            {
              id: reqId,
              user_id: adminApplicantId,
              user_role: 'admin',
              leave_type_id: typeId,
              start_date: '2026-12-22',
              end_date: '2026-12-22',
              total_days: 1,
              status: 'pending'
            }
          ]
        }
      }
      if (sql.includes('UPDATE leave_requests')) {
        return { rows: [{ id: reqId }] }
      }
      return { rows: [] }
    })

    // Scope-all admin tries to reject admin applicant -> 403
    currentAuthUser = {
      id: scopeAllAdminId,
      email: 'scopeall@test.com',
      name: 'Scope All Admin',
      role: 'admin',
      scope_mode: 'all',
      is_active: true
    }
    const adminRejectRes = await request(app)
      .post(`/api/leave/requests/${reqId}/reject`)
      .send({ note: 'SECRET_REJECT_NOTE' })
    expect(adminRejectRes.status).toBe(403)
    expect(JSON.stringify(adminRejectRes.body)).not.toContain('SECRET_REJECT_NOTE')

    // super_admin rejects admin applicant -> 200
    currentAuthUser = {
      id: superAdminId,
      email: 'sa@test.com',
      name: 'Super Admin',
      role: 'super_admin',
      scope_mode: 'all',
      is_active: true
    }
    mockQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM leave_requests r') && sql.includes('WHERE r.id = $1')) {
        return {
          rows: [
            {
              id: reqId,
              user_id: adminApplicantId,
              user_name: 'Admin Applicant',
              user_email: 'admin@test.com',
              user_role: 'admin',
              leave_type_id: typeId,
              leave_code: 'casual',
              leave_name: 'Casual Leave',
              start_date: '2026-12-22',
              end_date: '2026-12-22',
              start_half: 'full',
              end_half: 'full',
              total_days: 1,
              reason: 'Family',
              status: 'rejected',
              reviewed_by: superAdminId,
              reviewed_at: '2026-12-18T00:00:00.000Z',
              review_note: null,
              created_at: '2026-12-17T00:00:00.000Z'
            }
          ]
        }
      }
      return { rows: [] }
    })
    const saRejectRes = await request(app).post(`/api/leave/requests/${reqId}/reject`).send({})
    expect(saRejectRes.status).toBe(200)
    expect(saRejectRes.body.request.status).toBe('rejected')
  })

  it('GET /leave/requests excludes admin-applicant rows for non-super_admin and includes them with canReview=true for super_admin', async () => {
    const reqId = '11111111-1111-4111-8111-111111111111'
    const adminApplicantId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const scopeAllAdminId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const superAdminId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
    const typeId = '22222222-2222-4222-8222-222222222222'

    let capturedAdminSql = ''
    mockQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('COUNT(*)::text AS cnt')) {
        capturedAdminSql = sql
        return { rows: [{ cnt: '0' }] }
      }
      return { rows: [] }
    })
    currentAuthUser = {
      id: scopeAllAdminId,
      email: 'scopeall@test.com',
      name: 'Scope All Admin',
      role: 'admin',
      scope_mode: 'all',
      is_active: true
    }
    const adminListRes = await request(app).get('/api/leave/requests?status=pending')
    expect(adminListRes.status).toBe(200)
    expect(capturedAdminSql).toContain("u.role <> 'admin'")

    let capturedSuperSql = ''
    mockQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('COUNT(*)::text AS cnt')) {
        capturedSuperSql = sql
        return { rows: [{ cnt: '1' }] }
      }
      if (sql.includes('FROM leave_requests r')) {
        return {
          rows: [
            {
              id: reqId,
              user_id: adminApplicantId,
              user_name: 'Admin Applicant',
              user_email: 'admin@test.com',
              user_role: 'admin',
              leave_type_id: typeId,
              leave_code: 'casual',
              leave_name: 'Casual Leave',
              start_date: '2026-12-22',
              end_date: '2026-12-22',
              start_half: 'full',
              end_half: 'full',
              total_days: 1,
              reason: 'Family',
              status: 'pending',
              reviewed_by: null,
              reviewed_at: null,
              review_note: null,
              created_at: '2026-12-17T00:00:00.000Z'
            }
          ]
        }
      }
      return { rows: [] }
    })
    currentAuthUser = {
      id: superAdminId,
      email: 'sa@test.com',
      name: 'Super Admin',
      role: 'super_admin',
      scope_mode: 'all',
      is_active: true
    }
    const saListRes = await request(app).get('/api/leave/requests?status=pending')
    expect(saListRes.status).toBe(200)
    expect(capturedSuperSql).not.toContain("u.role <> 'admin'")
    expect(saListRes.body.items[0].user_role).toBe('admin')
    expect(saListRes.body.items[0].canReview).toBe(true)
  })
})
