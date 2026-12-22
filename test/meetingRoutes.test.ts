import { beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import request from 'supertest'
import { isValidMeetUrl } from '../src/types.js'

const mockQuery = vi.fn()
const mockClientQuery = vi.fn()
const mockClientRelease = vi.fn()
const mockIsUsingMemoryFallback = vi.fn(() => false)
const mockRecordAuditLog = vi.fn(async () => {})
const mockEmitToUserRoom = vi.fn()
const mockCreateMeetLink = vi.fn(async () => 'https://meet.google.com/abc-defg-hij')

let currentAuthUser = {
  id: '11111111-1111-4111-8111-111111111111',
  email: 'user@example.com',
  name: 'Employee One',
  role: 'user' as 'super_admin' | 'admin' | 'user',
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
  isUsingMemoryFallback: () => mockIsUsingMemoryFallback()
}))

vi.mock('../src/middleware/auth.js', () => ({
  requireAuth: (
    req: express.Request & { user?: typeof currentAuthUser },
    _res: express.Response,
    next: express.NextFunction
  ) => {
    req.user = { ...currentAuthUser }
    next()
  },
  requireRole:
    (...roles: string[]) =>
    (
      req: express.Request & { user?: typeof currentAuthUser },
      res: express.Response,
      next: express.NextFunction
    ) => {
      if (!req.user || !roles.includes(req.user.role)) {
        res.status(403).json({ error: 'Forbidden' })
        return
      }
      next()
    }
}))

vi.mock('../src/services/auditService.js', () => ({
  recordAuditLog: (...args: unknown[]) => mockRecordAuditLog(...args)
}))

vi.mock('../src/socket.js', () => ({
  emitToUserRoom: (...args: unknown[]) => mockEmitToUserRoom(...args)
}))

vi.mock('../src/services/meetService.js', () => ({
  createMeetLink: (...args: unknown[]) => mockCreateMeetLink(...args)
}))

const { meetingRouter } = await import('../src/routes/meetingRoutes.js')
const { notificationRouter } = await import('../src/routes/notificationRoutes.js')

const app = express()
app.use(express.json())
app.use('/api', meetingRouter)
app.use('/api', notificationRouter)

const MEETING_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const ADMIN_A = '22222222-2222-4222-8222-222222222222'
const ADMIN_B = '33333333-3333-4333-8333-333333333333'
const USER_2 = '55555555-5555-4555-8555-555555555555'

const FUTURE_START = new Date(Date.now() + 60 * 60 * 1000).toISOString()
const FUTURE_END = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString()

describe('meetingRoutes', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockIsUsingMemoryFallback.mockReturnValue(false)
    currentAuthUser = {
      id: '11111111-1111-4111-8111-111111111111',
      email: 'user@example.com',
      name: 'Employee One',
      role: 'user',
      scope_mode: 'all',
      is_active: true
    }
    mockQuery.mockResolvedValue({ rows: [] })
    mockClientQuery.mockResolvedValue({ rows: [] })
    mockCreateMeetLink.mockResolvedValue('https://meet.google.com/abc-defg-hij')
  })

  it('validates meet_url strictly (accepts valid Google Meet, rejects lookalikes/http/userinfo/javascript/data/redirects)', () => {
    expect(isValidMeetUrl('https://meet.google.com/abc-defg-hij')).toBe(true)
    expect(isValidMeetUrl('https://meet.google.com/abc-defg-hij?authuser=0')).toBe(true)

    for (const bad of [
      'http://meet.google.com/abc-defg-hij',
      'https://meet.google.com.evil.com/abc-defg-hij',
      'https://evil.com/abc-defg-hij',
      'https://user:pass@meet.google.com/abc-defg-hij',
      'https://meet.google.com/ABC-defg-hij',
      'https://meet.google.com/abc-defg',
      'https://meet.google.com/abc-defg-hij?redirect=https://evil.com',
      'https://meet.google.com/abc-defg-hij#frag',
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>'
    ]) {
      expect(isValidMeetUrl(bad)).toBe(false)
    }
  })

  it('enforces role matrix: user gets 403 on create/edit/cancel/manageGet, admin gets 403 on other admin meeting', async () => {
    expect(
      (
        await request(app).post('/api/meetings').send({
          title: 'Sync',
          start_at: FUTURE_START,
          end_at: FUTURE_END,
          audience_type: 'all'
        })
      ).status
    ).toBe(403)
    expect((await request(app).patch(`/api/meetings/${MEETING_ID}`).send({ title: 'X' })).status).toBe(
      403
    )
    expect((await request(app).post(`/api/meetings/${MEETING_ID}/cancel`)).status).toBe(403)
    expect((await request(app).get(`/api/meetings/manage/${MEETING_ID}`)).status).toBe(403)

    // Admin A cannot manage/edit/cancel Admin B's meeting
    currentAuthUser = {
      id: ADMIN_A,
      email: 'a@example.com',
      name: 'Admin A',
      role: 'admin',
      scope_mode: 'all',
      is_active: true
    }

    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          id: MEETING_ID,
          title: 'B Meeting',
          description: '',
          meet_url: 'https://meet.google.com/abc-defg-hij',
          start_at: FUTURE_START,
          end_at: FUTURE_END,
          audience_type: 'all',
          status: 'scheduled',
          created_by: ADMIN_B,
          organizer_name: 'Admin B',
          can_join: false,
          created_at: FUTURE_START,
          updated_at: FUTURE_START,
          server_now: new Date().toISOString()
        }
      ]
    })
    expect((await request(app).get(`/api/meetings/manage/${MEETING_ID}`)).status).toBe(403)
  })

  it('rejects meet_url in create/update schemas, my_team for super_admin, and audience edits on PATCH (.strict())', async () => {
    currentAuthUser = {
      id: ADMIN_A,
      email: 'a@example.com',
      name: 'Admin A',
      role: 'super_admin',
      scope_mode: 'all',
      is_active: true
    }

    expect(
      (
        await request(app).post('/api/meetings').send({
          title: 'Client URL rejected',
          meet_url: 'https://meet.google.com/abc-defg-hij',
          start_at: FUTURE_START,
          end_at: FUTURE_END,
          audience_type: 'all'
        })
      ).status
    ).toBe(400)

    expect(
      (
        await request(app).post('/api/meetings').send({
          title: 'Team',
          start_at: FUTURE_START,
          end_at: FUTURE_END,
          audience_type: 'my_team'
        })
      ).status
    ).toBe(400)

    expect(
      (
        await request(app)
          .patch(`/api/meetings/${MEETING_ID}`)
          .send({ meet_url: 'https://meet.google.com/abc-defg-hij' })
      ).status
    ).toBe(400)

    expect(
      (
        await request(app)
          .patch(`/api/meetings/${MEETING_ID}`)
          .send({ audience_type: 'all' })
      ).status
    ).toBe(400)
    expect(mockCreateMeetLink).not.toHaveBeenCalled()
  })

  it('creates a Meet link outside any DB transaction and returns 502 without saving or notifying on failure', async () => {
    currentAuthUser = {
      id: ADMIN_A,
      email: 'a@example.com',
      name: 'Admin A',
      role: 'admin',
      scope_mode: 'all',
      is_active: true
    }

    // 1. Failure in createMeetLink -> 502, no transaction/insert, no notifications
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    mockQuery.mockResolvedValueOnce({ rows: [{ now_iso: new Date().toISOString() }] })
    mockCreateMeetLink.mockRejectedValueOnce(new Error('Google token request failed: invalid_grant'))

    const failRes = await request(app).post('/api/meetings').send({
      title: 'Failing Meet',
      description: 'Should not save',
      start_at: FUTURE_START,
      end_at: FUTURE_END,
      audience_type: 'all'
    })
    expect(failRes.status).toBe(502)
    expect(failRes.body.error).toMatch(/Google Meet link/i)
    const failClientSqls = mockClientQuery.mock.calls.map((c) => String(c[0]))
    expect(
      failClientSqls.some((sql) => sql === 'BEGIN' || sql.includes('INSERT INTO meetings'))
    ).toBe(false)
    expect(mockClientRelease).toHaveBeenCalledTimes(1)
    expect(mockEmitToUserRoom).not.toHaveBeenCalled()
    expect(errSpy).toHaveBeenCalledWith(
      '[meetingService] Failed to create Google Meet link:',
      'Google token request failed: invalid_grant'
    )
    errSpy.mockRestore()

    // 1b. Invalid/empty recipients -> 400 BEFORE calling createMeetLink
    mockCreateMeetLink.mockClear()
    mockQuery.mockResolvedValueOnce({ rows: [{ now_iso: new Date().toISOString() }] })
    mockClientQuery.mockResolvedValueOnce({ rows: [] })
    const emptyUsersRes = await request(app).post('/api/meetings').send({
      title: 'No Active Recipients',
      start_at: FUTURE_START,
      end_at: FUTURE_END,
      audience_type: 'users',
      selected_user_ids: [USER_2]
    })
    expect(emptyUsersRes.status).toBe(400)
    expect(mockCreateMeetLink).not.toHaveBeenCalled()

    // 2. Success -> createMeetLink called before BEGIN, generated URL saved in INSERT
    const callOrder: string[] = []
    mockQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('SELECT now()')) return { rows: [{ now_iso: new Date().toISOString() }] }
      if (sql.includes('FROM meetings m') && sql.includes('WHERE m.id = $1::uuid')) {
        return {
          rows: [
            {
              id: MEETING_ID,
              title: 'Generated Sync',
              description: '',
              meet_url: 'https://meet.google.com/gen-link-xyz',
              start_at: FUTURE_START,
              end_at: FUTURE_END,
              audience_type: 'all',
              status: 'scheduled',
              created_by: ADMIN_A,
              organizer_name: 'Admin A',
              can_join: false,
              created_at: FUTURE_START,
              updated_at: FUTURE_START,
              server_now: new Date().toISOString()
            }
          ]
        }
      }
      return { rows: [] }
    })
    mockCreateMeetLink.mockImplementationOnce(async () => {
      callOrder.push('createMeetLink')
      return 'https://meet.google.com/gen-link-xyz'
    })
    mockClientQuery.mockImplementation(async (sql: string) => {
      if (sql === 'BEGIN') callOrder.push('BEGIN')
      if (sql.includes('SELECT now()')) return { rows: [{ now_iso: new Date().toISOString() }] }
      if (sql.includes('FROM users') && sql.includes('is_active = true')) {
        return { rows: [{ id: USER_2 }] }
      }
      if (sql.includes('SELECT name FROM users')) return { rows: [{ name: 'Admin A' }] }
      if (sql.includes('INSERT INTO notifications')) return { rows: [] }
      return { rows: [] }
    })

    const okRes = await request(app).post('/api/meetings').send({
      title: 'Generated Sync',
      start_at: FUTURE_START,
      end_at: FUTURE_END,
      audience_type: 'all'
    })
    expect(okRes.status).toBe(201)
    expect(callOrder).toEqual(['createMeetLink', 'BEGIN'])
    expect(mockClientQuery).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO meetings'),
      expect.arrayContaining(['https://meet.google.com/gen-link-xyz'])
    )
  })

  it('join gates strictly on DB clock (not_open_yet, 200 live, meeting_ended, cancelled, 404 out of audience)', async () => {
    // 1. Not visible -> 404
    mockQuery.mockResolvedValueOnce({ rows: [] })
    expect((await request(app).post(`/api/meetings/${MEETING_ID}/join`)).status).toBe(404)

    // 2. Cancelled -> 403 cancelled
    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          id: MEETING_ID,
          meet_url: 'https://meet.google.com/abc-defg-hij',
          audience_type: 'all',
          status: 'cancelled',
          start_at: FUTURE_START,
          end_at: FUTURE_END,
          server_now: new Date().toISOString(),
          is_before_start: true,
          is_after_end: false
        }
      ]
    })
    const cancelRes = await request(app).post(`/api/meetings/${MEETING_ID}/join`)
    expect(cancelRes.status).toBe(403)
    expect(cancelRes.body).toEqual({ error: 'cancelled' })

    // 3. Before start -> 403 not_open_yet with opens_at & server_now
    const nowIso = new Date().toISOString()
    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          id: MEETING_ID,
          meet_url: 'https://meet.google.com/abc-defg-hij',
          audience_type: 'all',
          status: 'scheduled',
          start_at: FUTURE_START,
          end_at: FUTURE_END,
          server_now: nowIso,
          is_before_start: true,
          is_after_end: false
        }
      ]
    })
    const earlyRes = await request(app).post(`/api/meetings/${MEETING_ID}/join`)
    expect(earlyRes.status).toBe(403)
    expect(earlyRes.body).toEqual({
      error: 'not_open_yet',
      opens_at: FUTURE_START,
      server_now: nowIso
    })

    // 4. After end -> 403 meeting_ended
    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          id: MEETING_ID,
          meet_url: 'https://meet.google.com/abc-defg-hij',
          audience_type: 'all',
          status: 'scheduled',
          start_at: FUTURE_START,
          end_at: FUTURE_END,
          server_now: nowIso,
          is_before_start: false,
          is_after_end: true
        }
      ]
    })
    const endedRes = await request(app).post(`/api/meetings/${MEETING_ID}/join`)
    expect(endedRes.status).toBe(403)
    expect(endedRes.body).toEqual({ error: 'meeting_ended' })

    // 5. Live window -> 200 { meet_url } + audit log without meet_url
    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          id: MEETING_ID,
          meet_url: 'https://meet.google.com/abc-defg-hij',
          audience_type: 'all',
          status: 'scheduled',
          start_at: FUTURE_START,
          end_at: FUTURE_END,
          server_now: nowIso,
          is_before_start: false,
          is_after_end: false
        }
      ]
    })
    const okRes = await request(app).post(`/api/meetings/${MEETING_ID}/join`)
    expect(okRes.status).toBe(200)
    expect(okRes.body).toEqual({ meet_url: 'https://meet.google.com/abc-defg-hij' })
    expect(mockRecordAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'meeting.join',
        metadata: expect.not.objectContaining({
          meet_url: expect.anything()
        })
      })
    )
  })

  it('notification validator accepts link="meetings"', async () => {
    currentAuthUser = {
      id: ADMIN_A,
      email: 'a@example.com',
      name: 'Admin A',
      role: 'admin',
      scope_mode: 'all',
      is_active: true
    }
    mockClientQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM users')) return { rows: [{ id: USER_2 }] }
      if (sql.includes('INSERT INTO notifications')) return { rows: [] }
      return { rows: [] }
    })
    const res = await request(app).post('/api/notifications/send').send({
      title: 'Join Standup',
      message: 'Starting now',
      link: 'meetings',
      audience: 'all'
    })
    expect(res.status).toBe(201)
  })

  it('DELETE /api/meetings/:id enforces permissions, 409 for upcoming/live, and deletes audience + meeting in one tx', async () => {
    // 1. user -> 403
    currentAuthUser = {
      id: USER_2,
      email: 'u@example.com',
      name: 'User',
      role: 'user',
      scope_mode: 'all',
      is_active: true
    }
    expect((await request(app).delete(`/api/meetings/${MEETING_ID}`)).status).toBe(403)

    // 2. non-organizer admin -> 403
    currentAuthUser = {
      id: ADMIN_B,
      email: 'b@example.com',
      name: 'Admin B',
      role: 'admin',
      scope_mode: 'all',
      is_active: true
    }
    mockClientQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM meetings') && sql.includes('FOR UPDATE')) {
        return {
          rows: [
            {
              id: MEETING_ID,
              audience_type: 'users',
              status: 'cancelled',
              created_by: ADMIN_A,
              has_ended: false
            }
          ]
        }
      }
      return { rows: [] }
    })
    expect((await request(app).delete(`/api/meetings/${MEETING_ID}`)).status).toBe(403)

    // 3. upcoming/live scheduled meeting -> 409 telling user to cancel first
    currentAuthUser = {
      id: ADMIN_A,
      email: 'a@example.com',
      name: 'Admin A',
      role: 'admin',
      scope_mode: 'all',
      is_active: true
    }
    mockClientQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM meetings') && sql.includes('FOR UPDATE')) {
        return {
          rows: [
            {
              id: MEETING_ID,
              audience_type: 'all',
              status: 'scheduled',
              created_by: ADMIN_A,
              has_ended: false
            }
          ]
        }
      }
      return { rows: [] }
    })
    const conflictRes = await request(app).delete(`/api/meetings/${MEETING_ID}`)
    expect(conflictRes.status).toBe(409)
    expect(conflictRes.body.error).toMatch(/cancel/i)

    // 4. cancelled meeting by organizer -> deletes audience + meeting + audit log without meet_url
    const executedSqls: string[] = []
    mockClientQuery.mockImplementation(async (sql: string) => {
      executedSqls.push(sql)
      if (sql.includes('FROM meetings') && sql.includes('FOR UPDATE')) {
        return {
          rows: [
            {
              id: MEETING_ID,
              audience_type: 'users',
              status: 'cancelled',
              created_by: ADMIN_A,
              has_ended: false
            }
          ]
        }
      }
      return { rows: [] }
    })
    const okRes = await request(app).delete(`/api/meetings/${MEETING_ID}`)
    expect(okRes.status).toBe(200)
    expect(okRes.body).toEqual({ deleted: true })
    expect(executedSqls.some((s) => s.includes('DELETE FROM meeting_audience_users'))).toBe(true)
    expect(executedSqls.some((s) => s.includes('DELETE FROM meetings'))).toBe(true)
    expect(mockRecordAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'meeting.delete',
        targetId: MEETING_ID,
        metadata: expect.not.objectContaining({
          meet_url: expect.anything()
        })
      })
    )
  })

  it('supports manual Meet link on create/edit without calling Google, and auto-regenerates on edit', async () => {
    currentAuthUser = {
      id: ADMIN_A,
      email: 'a@example.com',
      name: 'Admin A',
      role: 'admin',
      scope_mode: 'all',
      is_active: true
    }

    // 1. Manual without meet_url or with bad meet_url -> 400, no Google call
    expect(
      (
        await request(app).post('/api/meetings').send({
          title: 'Manual Missing URL',
          meet_link_mode: 'manual',
          start_at: FUTURE_START,
          end_at: FUTURE_END,
          audience_type: 'all'
        })
      ).status
    ).toBe(400)
    expect(
      (
        await request(app).post('/api/meetings').send({
          title: 'Manual Bad URL',
          meet_link_mode: 'manual',
          meet_url: 'https://evil.com/abc-defg-hij',
          start_at: FUTURE_START,
          end_at: FUTURE_END,
          audience_type: 'all'
        })
      ).status
    ).toBe(400)
    expect(mockCreateMeetLink).not.toHaveBeenCalled()

    // 2. Manual create with valid Meet URL -> saves pasted link, never calls createMeetLink
    let insertedUrl = ''
    mockQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('SELECT now()')) return { rows: [{ now_iso: new Date().toISOString() }] }
      if (sql.includes('FROM meetings m') && sql.includes('WHERE m.id = $1::uuid')) {
        return {
          rows: [
            {
              id: MEETING_ID,
              title: 'Manual Sync',
              description: '',
              meet_url: insertedUrl,
              start_at: FUTURE_START,
              end_at: FUTURE_END,
              audience_type: 'all',
              status: 'scheduled',
              created_by: ADMIN_A,
              organizer_name: 'Admin A',
              can_join: false,
              created_at: FUTURE_START,
              updated_at: FUTURE_START,
              server_now: new Date().toISOString()
            }
          ]
        }
      }
      return { rows: [] }
    })
    mockClientQuery.mockImplementation(async (sql: string, params?: unknown[]) => {
      if (sql.includes('SELECT now()')) return { rows: [{ now_iso: new Date().toISOString() }] }
      if (sql.includes('FROM users') && sql.includes('is_active = true')) {
        return { rows: [{ id: USER_2 }] }
      }
      if (sql.includes('INSERT INTO meetings')) {
        insertedUrl = String(params?.[3] ?? '')
        return { rows: [] }
      }
      return { rows: [] }
    })

    const manualCreateRes = await request(app).post('/api/meetings').send({
      title: 'Manual Sync',
      meet_link_mode: 'manual',
      meet_url: 'https://meet.google.com/xyz-abcd-efg',
      start_at: FUTURE_START,
      end_at: FUTURE_END,
      audience_type: 'all'
    })
    expect(manualCreateRes.status).toBe(201)
    expect(insertedUrl).toBe('https://meet.google.com/xyz-abcd-efg')
    expect(mockCreateMeetLink).not.toHaveBeenCalled()

    // 3. Edit with meet_link_mode: 'auto' -> calls createMeetLink and updates meet_url
    let updatedUrl = ''
    mockQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('SELECT status, created_by FROM meetings')) {
        return { rows: [{ status: 'scheduled', created_by: ADMIN_A }] }
      }
      if (sql.includes('FROM meetings m') && sql.includes('WHERE m.id = $1::uuid')) {
        return {
          rows: [
            {
              id: MEETING_ID,
              title: 'Manual Sync',
              description: '',
              meet_url: updatedUrl,
              start_at: FUTURE_START,
              end_at: FUTURE_END,
              audience_type: 'all',
              status: 'scheduled',
              created_by: ADMIN_A,
              organizer_name: 'Admin A',
              can_join: false,
              created_at: FUTURE_START,
              updated_at: FUTURE_START,
              server_now: new Date().toISOString()
            }
          ]
        }
      }
      return { rows: [] }
    })
    mockClientQuery.mockImplementation(async (sql: string, params?: unknown[]) => {
      if (sql.includes('SELECT now()')) return { rows: [{ now_iso: new Date().toISOString() }] }
      if (sql.includes('FROM meetings') && sql.includes('FOR UPDATE')) {
        return {
          rows: [
            {
              id: MEETING_ID,
              title: 'Manual Sync',
              description: '',
              meet_url: 'https://meet.google.com/xyz-abcd-efg',
              start_at: FUTURE_START,
              end_at: FUTURE_END,
              audience_type: 'all',
              status: 'scheduled',
              created_by: ADMIN_A
            }
          ]
        }
      }
      if (sql.includes('UPDATE meetings')) {
        updatedUrl = String(params?.[3] ?? '')
        return { rows: [] }
      }
      return { rows: [] }
    })
    mockCreateMeetLink.mockResolvedValueOnce('https://meet.google.com/new-auto-lnk')

    const regenRes = await request(app).patch(`/api/meetings/${MEETING_ID}`).send({
      meet_link_mode: 'auto'
    })
    expect(regenRes.status).toBe(200)
    expect(mockCreateMeetLink).toHaveBeenCalledTimes(1)
    expect(updatedUrl).toBe('https://meet.google.com/new-auto-lnk')
  })
})
