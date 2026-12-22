import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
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
  getPgPool: () =>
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
  requireAuth: (req: express.Request & { user?: typeof currentAuthUser }, _res: express.Response, next: express.NextFunction) => {
    req.user = { ...currentAuthUser }
    next()
  },
  requireRole:
    (...roles: string[]) =>
    (req: express.Request & { user?: typeof currentAuthUser }, res: express.Response, next: express.NextFunction) => {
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

import { notificationRouter } from '../src/routes/notificationRoutes.js'

const app = express()
app.use(express.json())
app.use('/api', notificationRouter)

const USER_2 = '22222222-2222-4222-8222-222222222222'
const NOTIF_1 = '33333333-3333-4333-8333-333333333333'

describe('notificationRoutes', () => {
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
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('rejects user role with 403 on send, send/preview, and recipients', async () => {
    const sendRes = await request(app).post('/api/notifications/send').send({
      title: 'Hello',
      message: 'Body',
      audience: 'all'
    })
    expect(sendRes.status).toBe(403)

    const previewRes = await request(app).post('/api/notifications/send/preview').send({
      title: 'Hello',
      message: 'Body',
      audience: 'all'
    })
    expect(previewRes.status).toBe(403)

    const recRes = await request(app).get('/api/notifications/recipients')
    expect(recRes.status).toBe(403)
  })

  it('validates link allowlist, trimmed title/message, and max 200 user_ids in Zod', async () => {
    currentAuthUser.role = 'admin'

    const badLink = await request(app).post('/api/notifications/send').send({
      title: 'Hi',
      message: 'World',
      link: 'evil',
      audience: 'all'
    })
    expect(badLink.status).toBe(400)

    const blankTitle = await request(app).post('/api/notifications/send').send({
      title: '   ',
      message: 'World',
      audience: 'all'
    })
    expect(blankTitle.status).toBe(400)

    const blankMsg = await request(app).post('/api/notifications/send').send({
      title: 'Hi',
      message: '   ',
      audience: 'all'
    })
    expect(blankMsg.status).toBe(400)

    const tooMany = await request(app).post('/api/notifications/send').send({
      title: 'Hi',
      message: 'World',
      audience: 'users',
      user_ids: Array.from({ length: 201 }, () => USER_2)
    })
    expect(tooMany.status).toBe(400)
  })

  it('returns 400 for super_admin using my_team audience', async () => {
    currentAuthUser.role = 'super_admin'
    const res = await request(app).post('/api/notifications/send/preview').send({
      title: 'Hi',
      message: 'Team',
      audience: 'my_team'
    })
    expect(res.status).toBe(400)
  })

  it('returns 404 when marking another user notification as read', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] })
    const res = await request(app).post(`/api/notifications/${NOTIF_1}/read`)
    expect(res.status).toBe(404)
  })

  it('enforces per-sender rate limit (10 sends per hour) and logs audit without message text', async () => {
    currentAuthUser.role = 'admin'
    currentAuthUser.id = '99999999-9999-4999-8999-999999999999'

    for (let i = 0; i < 10; i++) {
      mockClientQuery
        .mockResolvedValueOnce({}) // BEGIN
        .mockResolvedValueOnce({ rows: [{ id: USER_2 }] }) // recipients
        .mockResolvedValueOnce({
          rows: [
            {
              id: NOTIF_1,
              user_id: USER_2,
              type: 'custom_message',
              title: 'Notice',
              message: 'Secret body text',
              link: null,
              sender_id: currentAuthUser.id,
              sender_name: currentAuthUser.name,
              created_at: '2026-12-17 10:00:00.000000+00',
              read_at: null
            }
          ]
        }) // INSERT recipients
        .mockResolvedValueOnce({ rows: [] }) // INSERT sender pre-read copy
        .mockResolvedValueOnce({}) // COMMIT
      mockQuery.mockResolvedValueOnce({ rows: [{ user_id: USER_2, unread_count: i + 1 }] })

      const okRes = await request(app).post('/api/notifications/send').send({
        title: 'Notice',
        message: 'Secret body text',
        audience: 'all'
      })
      expect(okRes.status).toBe(201)
    }

    // Audit log must contain audience, recipient_count, title, and NO message text
    expect(mockRecordAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'notification.send',
        metadata: {
          audience: 'all',
          recipient_count: 1,
          title: 'Notice'
        }
      })
    )

    // 11th request within the hour hits rate limit 429
    const limitedRes = await request(app).post('/api/notifications/send').send({
      title: 'Notice 11',
      message: 'Body',
      audience: 'all'
    })
    expect(limitedRes.status).toBe(429)
  })

  it('validates type (general/meeting/announcement), maps general to custom_message, and keeps user role 403', async () => {
    const freshAdminId = '88888888-8888-4888-8888-888888888888'

    // user role gets 403 for all three types
    currentAuthUser = {
      id: USER_2,
      email: 'u@example.com',
      name: 'Employee',
      role: 'user',
      scope_mode: 'all',
      is_active: true
    }
    for (const type of ['general', 'meeting', 'announcement']) {
      const res = await request(app).post('/api/notifications/send').send({
        title: 'Hi',
        message: 'Body',
        audience: 'all',
        type
      })
      expect(res.status).toBe(403)
    }

    // admin: invalid type -> 400
    currentAuthUser = {
      id: freshAdminId,
      email: 'admin2@example.com',
      name: 'Admin Two',
      role: 'admin',
      scope_mode: 'all',
      is_active: true
    }
    const badRes = await request(app).post('/api/notifications/send').send({
      title: 'Hi',
      message: 'Body',
      audience: 'all',
      type: 'invalid_label'
    })
    expect(badRes.status).toBe(400)

    // admin: general -> custom_message, meeting -> meeting, announcement -> announcement
    const expectedMap: Array<[string, string]> = [
      ['general', 'custom_message'],
      ['meeting', 'meeting'],
      ['announcement', 'announcement']
    ]
    for (const [sentType, dbType] of expectedMap) {
      let insertedType: unknown = null
      mockClientQuery.mockImplementation(async (sql: string, params?: unknown[]) => {
        if (sql.includes('INSERT INTO notifications') && sql.includes('ANY($1::uuid[])')) {
          insertedType = params?.[1]
          return {
            rows: [
              {
                id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
                user_id: USER_2,
                type: dbType,
                title: 'Hi',
                message: 'Body',
                link: null,
                sender_id: freshAdminId,
                sender_name: 'Admin Two',
                created_at: '2026-12-21T00:00:00.000000+00',
                read_at: null
              }
            ]
          }
        }
        if (sql.includes('INSERT INTO notifications')) return { rows: [] }
        if (sql.includes('FROM users')) return { rows: [{ id: USER_2 }] }
        return { rows: [] }
      })
      mockQuery.mockResolvedValue({ rows: [{ user_id: USER_2, unread_count: 1 }] })

      const okRes = await request(app).post('/api/notifications/send').send({
        title: 'Hi',
        message: 'Body',
        audience: 'all',
        type: sentType
      })
      expect(okRes.status).toBe(201)
      expect(insertedType).toBe(dbType)
    }
  })

  it('GET /api/notifications validates search (max 100, empty ignored) and passes escaped LIKE pattern', async () => {
    expect(
      (await request(app).get(`/api/notifications?search=${'a'.repeat(101)}`)).status
    ).toBe(400)

    let capturedParams: unknown[] = []
    mockQuery.mockImplementation(async (_sql: string, params?: unknown[]) => {
      capturedParams = params ?? []
      return { rows: [] }
    })

    const res = await request(app).get('/api/notifications?search=%20100%25_test%5C%20')
    expect(res.status).toBe(200)
    expect(capturedParams[2]).toBe('%100\\%\\_test\\\\%')

    const emptyRes = await request(app).get('/api/notifications?search=%20%20%20')
    expect(emptyRes.status).toBe(200)
    expect(capturedParams[2]).toBeNull()
  })
})
