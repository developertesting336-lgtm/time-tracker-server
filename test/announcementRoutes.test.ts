import { beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import request from 'supertest'

const mockQuery = vi.fn()
const mockClientQuery = vi.fn()
const mockClientRelease = vi.fn()
const mockIsUsingMemoryFallback = vi.fn(() => false)
const mockRecordAuditLog = vi.fn(async () => {})
const mockEmitToUserRoom = vi.fn()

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

const { announcementRouter } = await import('../src/routes/announcementRoutes.js')
const app = express()
app.use(express.json())
app.use('/api', announcementRouter)

const ANN_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const ADMIN_A = '22222222-2222-4222-8222-222222222222'
const ADMIN_B = '33333333-3333-4333-8333-333333333333'
const SA_ID = '44444444-4444-4444-8444-444444444444'

describe('announcementRoutes', () => {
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
  })

  it('returns 403 for user role on all manage, preview, create, update, and delete endpoints', async () => {
    expect((await request(app).get('/api/announcements/manage')).status).toBe(403)
    expect((await request(app).get(`/api/announcements/manage/${ANN_ID}`)).status).toBe(403)
    expect(
      (await request(app).post('/api/announcements/preview').send({ audience_type: 'everyone' }))
        .status
    ).toBe(403)
    expect(
      (
        await request(app).post('/api/announcements').send({
          title: 'Hi',
          body: 'Body',
          category: 'general',
          audience_type: 'everyone'
        })
      ).status
    ).toBe(403)
    expect((await request(app).patch(`/api/announcements/${ANN_ID}`).send({ title: 'X' })).status).toBe(
      403
    )
    expect((await request(app).delete(`/api/announcements/${ANN_ID}`)).status).toBe(403)
  })

  it('validates title/body limits, category, uuid, empty selected_user_ids, past publish_at, and bad scope', async () => {
    currentAuthUser = {
      id: ADMIN_A,
      email: 'a@example.com',
      name: 'Admin A',
      role: 'admin',
      scope_mode: 'all',
      is_active: true
    }

    expect(
      (
        await request(app).post('/api/announcements').send({
          title: '   ',
          body: 'Valid body',
          category: 'general',
          audience_type: 'everyone'
        })
      ).status
    ).toBe(400)

    expect(
      (
        await request(app).post('/api/announcements').send({
          title: 'a'.repeat(151),
          body: 'Valid body',
          category: 'general',
          audience_type: 'everyone'
        })
      ).status
    ).toBe(400)

    expect(
      (
        await request(app).post('/api/announcements').send({
          title: 'Valid',
          body: 'b'.repeat(5001),
          category: 'general',
          audience_type: 'everyone'
        })
      ).status
    ).toBe(400)

    expect(
      (
        await request(app).post('/api/announcements').send({
          title: 'Valid',
          body: 'Valid body',
          category: 'invalid_cat',
          audience_type: 'everyone'
        })
      ).status
    ).toBe(400)

    expect(
      (
        await request(app).post('/api/announcements').send({
          title: 'Valid',
          body: 'Valid body',
          category: 'general',
          audience_type: 'selected',
          selected_user_ids: []
        })
      ).status
    ).toBe(400)

    expect((await request(app).get('/api/announcements/not-a-uuid')).status).toBe(400)
    expect((await request(app).get('/api/announcements/manage?scope=bad')).status).toBe(400)

    mockClientQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('too_old')) {
        return { rows: [{ too_old: true, too_far: false }] }
      }
      return { rows: [] }
    })
    const pastRes = await request(app).post('/api/announcements').send({
      title: 'Valid',
      body: 'Valid body',
      category: 'general',
      audience_type: 'everyone',
      publish_at: '2020-01-01T00:00:00.000Z'
    })
    expect(pastRes.status).toBe(400)
  })

  it('routes static paths (/unread-count, /dashboard, /manage, /read-all, /preview) before /:id', async () => {
    currentAuthUser = {
      id: ADMIN_A,
      email: 'a@example.com',
      name: 'Admin A',
      role: 'admin',
      scope_mode: 'all',
      is_active: true
    }

    mockQuery.mockResolvedValue({ rows: [{ cnt: '3' }] })
    const unreadRes = await request(app).get('/api/announcements/unread-count')
    expect(unreadRes.status).toBe(200)
    expect(unreadRes.body).toEqual({ unread_count: 3 })

    mockQuery.mockResolvedValue({ rows: [] })
    const dashRes = await request(app).get('/api/announcements/dashboard')
    expect(dashRes.status).toBe(200)
    expect(dashRes.body).toEqual({ pinned: [], unread: [] })

    const readAllRes = await request(app).post('/api/announcements/read-all')
    expect(readAllRes.status).toBe(200)
    expect(readAllRes.body).toEqual({ marked_count: 0 })

    mockQuery.mockImplementation(async (sql: string) =>
      sql.includes('COUNT(*)::text AS cnt FROM announcements')
        ? { rows: [{ cnt: '0' }] }
        : { rows: [] }
    )
    const manageRes = await request(app).get('/api/announcements/manage')
    expect(manageRes.status).toBe(200)

    mockQuery.mockResolvedValue({ rows: [{ cnt: '5' }] })
    const previewRes = await request(app)
      .post('/api/announcements/preview')
      .send({ audience_type: 'everyone' })
    expect(previewRes.status).toBe(200)
    expect(previewRes.body).toEqual({ audience_size: 5 })
  })

  it('rejects my_team audience with 400 when actor is super_admin', async () => {
    currentAuthUser = {
      id: SA_ID,
      email: 'sa@example.com',
      name: 'Super Admin',
      role: 'super_admin',
      scope_mode: 'all',
      is_active: true
    }
    const previewRes = await request(app)
      .post('/api/announcements/preview')
      .send({ audience_type: 'my_team' })
    expect(previewRes.status).toBe(400)

    const createRes = await request(app).post('/api/announcements').send({
      title: 'Team',
      body: 'Body',
      category: 'general',
      audience_type: 'my_team'
    })
    expect(createRes.status).toBe(400)
  })

  it('filters admin manage list to own (even if scope=all) and returns all for super_admin', async () => {
    let adminParams: unknown[] = []
    mockQuery.mockImplementation(async (sql: string, params?: unknown[]) => {
      if (sql.includes('COUNT(*)::text AS cnt')) {
        adminParams = params ?? []
        return { rows: [{ cnt: '0' }] }
      }
      return { rows: [] }
    })
    currentAuthUser = {
      id: ADMIN_A,
      email: 'a@example.com',
      name: 'Admin A',
      role: 'admin',
      scope_mode: 'all',
      is_active: true
    }
    const adminRes = await request(app).get('/api/announcements/manage?scope=all')
    expect(adminRes.status).toBe(200)
    expect(adminParams).toEqual([ADMIN_A])

    let saParams: unknown[] = []
    mockQuery.mockImplementation(async (sql: string, params?: unknown[]) => {
      if (sql.includes('COUNT(*)::text AS cnt')) {
        saParams = params ?? []
        return { rows: [{ cnt: '0' }] }
      }
      return { rows: [] }
    })
    currentAuthUser = {
      id: SA_ID,
      email: 'sa@example.com',
      name: 'Super Admin',
      role: 'super_admin',
      scope_mode: 'all',
      is_active: true
    }
    const saRes = await request(app).get('/api/announcements/manage?scope=all')
    expect(saRes.status).toBe(200)
    expect(saParams).toEqual([])
  })

  it('returns 403 when admin edits another admin row and 200 when super_admin edits it', async () => {
    mockClientQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('FOR UPDATE')) {
        return {
          rows: [
            {
              id: ANN_ID,
              title: 'Old',
              body: 'Body',
              category: 'general',
              is_pinned: false,
              is_important: false,
              audience_type: 'everyone',
              publish_at: '2026-12-18T00:00:00.000Z',
              is_published: true,
              created_by: ADMIN_B
            }
          ]
        }
      }
      return { rows: [] }
    })

    currentAuthUser = {
      id: ADMIN_A,
      email: 'a@example.com',
      name: 'Admin A',
      role: 'admin',
      scope_mode: 'all',
      is_active: true
    }
    const adminEditRes = await request(app)
      .patch(`/api/announcements/${ANN_ID}`)
      .send({ title: 'Updated' })
    expect(adminEditRes.status).toBe(403)

    mockQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM announcements a')) {
        return {
          rows: [
            {
              id: ANN_ID,
              title: 'Updated',
              body: 'Body',
              category: 'general',
              is_pinned: false,
              is_important: false,
              audience_type: 'everyone',
              publish_at: '2026-12-18T00:00:00.000Z',
              is_published: true,
              created_by: ADMIN_B,
              creator_name: 'Admin B',
              creator_role: 'admin',
              created_at: '2026-12-18T00:00:00.000Z',
              updated_at: '2026-12-18T01:00:00.000Z',
              audience_size: '5',
              read_count: '1'
            }
          ]
        }
      }
      return { rows: [] }
    })
    currentAuthUser = {
      id: SA_ID,
      email: 'sa@example.com',
      name: 'Super Admin',
      role: 'super_admin',
      scope_mode: 'all',
      is_active: true
    }
    const saEditRes = await request(app)
      .patch(`/api/announcements/${ANN_ID}`)
      .send({ title: 'Updated' })
    expect(saEditRes.status).toBe(200)
    expect(saEditRes.body.announcement.created_by).toBe(ADMIN_B)
  })

  it('returns 404 when reader is not in the audience for detail read', async () => {
    mockQuery.mockResolvedValue({ rows: [] })
    const res = await request(app).get(`/api/announcements/${ANN_ID}`)
    expect(res.status).toBe(404)
  })
})
