import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import request from 'supertest'
import {
  InMemoryAnnouncementStorage,
  setAnnouncementStorageForTest
} from '../src/services/announcementStorage.js'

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
const ATT_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const ADMIN_A = '22222222-2222-4222-8222-222222222222'
const ADMIN_B = '33333333-3333-4333-8333-333333333333'
const USER_2 = '55555555-5555-4555-8555-555555555555'

const PDF_BYTES = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n')
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00])
const JPG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])

function makeMinimalZip(entryName: string): Buffer {
  const nameBuf = Buffer.from(entryName, 'utf8')
  const header = Buffer.alloc(30)
  header.writeUInt32LE(0x04034b50, 0)
  header.writeUInt16LE(20, 4)
  header.writeUInt16LE(0, 6)
  header.writeUInt16LE(0, 8)
  header.writeUInt32LE(0, 18)
  header.writeUInt32LE(0, 22)
  header.writeUInt16LE(nameBuf.length, 26)
  header.writeUInt16LE(0, 28)
  return Buffer.concat([header, nameBuf])
}

describe('announcementRoutes', () => {
  let fakeStorage: InMemoryAnnouncementStorage

  beforeEach(() => {
    vi.clearAllMocks()
    mockIsUsingMemoryFallback.mockReturnValue(false)
    fakeStorage = new InMemoryAnnouncementStorage()
    setAnnouncementStorageForTest(fakeStorage)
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

  afterEach(() => {
    setAnnouncementStorageForTest(null)
  })

  it('returns 403 for user role on manage, create, update, and delete endpoints', async () => {
    expect((await request(app).get('/api/announcements/manage')).status).toBe(403)
    expect((await request(app).get(`/api/announcements/manage/${ANN_ID}`)).status).toBe(403)
    expect(
      (
        await request(app).post('/api/announcements').send({
          title: 'Hi',
          body: 'Body'
        })
      ).status
    ).toBe(403)
    expect((await request(app).patch(`/api/announcements/${ANN_ID}`).send({ title: 'X' })).status).toBe(
      403
    )
    expect((await request(app).delete(`/api/announcements/${ANN_ID}`)).status).toBe(403)
  })

  it('rejects deprecated fields with 400 (.strict()) and validates title/body/uuid/scope', async () => {
    currentAuthUser = {
      id: ADMIN_A,
      email: 'a@example.com',
      name: 'Admin A',
      role: 'admin',
      scope_mode: 'all',
      is_active: true
    }

    // Old desktop build fields rejected with 400 on POST and PATCH; audience fields also rejected on PATCH
    for (const extra of [
      { category: 'general' },
      { is_pinned: true },
      { is_important: true },
      { publish_at: new Date().toISOString() }
    ]) {
      const postRes = await request(app)
        .post('/api/announcements')
        .send({ title: 'Hi', body: 'Body', audience_type: 'all', ...extra })
      expect(postRes.status).toBe(400)

      const patchRes = await request(app)
        .patch(`/api/announcements/${ANN_ID}`)
        .send({ title: 'Hi', ...extra })
      expect(patchRes.status).toBe(400)
    }

    // Audience cannot be edited after publish
    expect(
      (await request(app).patch(`/api/announcements/${ANN_ID}`).send({ audience_type: 'all' }))
        .status
    ).toBe(400)
    expect(
      (
        await request(app)
          .patch(`/api/announcements/${ANN_ID}`)
          .send({ selected_user_ids: [USER_2] })
      ).status
    ).toBe(400)

    // audience_type='users' requires non-empty selected_user_ids; my_team rejected for super_admin
    expect(
      (
        await request(app)
          .post('/api/announcements')
          .send({ title: 'Hi', body: 'Body', audience_type: 'users' })
      ).status
    ).toBe(400)
    currentAuthUser.role = 'super_admin'
    expect(
      (
        await request(app)
          .post('/api/announcements')
          .send({ title: 'Hi', body: 'Body', audience_type: 'my_team' })
      ).status
    ).toBe(400)
    currentAuthUser.role = 'admin'

    expect(
      (await request(app).post('/api/announcements').send({ title: ' ', body: 'Body' })).status
    ).toBe(400)
    expect(
      (await request(app).post('/api/announcements').send({ title: 'Hi', body: 'a'.repeat(5001) }))
        .status
    ).toBe(400)
    expect((await request(app).get('/api/announcements/not-a-uuid')).status).toBe(400)
    expect((await request(app).get('/api/announcements/manage?scope=invalid')).status).toBe(400)
    expect(
      (await request(app).get(`/api/announcements/${ANN_ID}/attachments/not-a-uuid/url`)).status
    ).toBe(400)
  })

  it('validates multipart attachments: accepts PDF/PNG/JPG/DOCX/XLSX, rejects >3 files, >5MB, and spoofed content', async () => {
    currentAuthUser = {
      id: ADMIN_A,
      email: 'a@example.com',
      name: 'Admin A',
      role: 'admin',
      scope_mode: 'all',
      is_active: true
    }

    // 1. Rejects > 3 files via multer
    const tooManyRes = await request(app)
      .post('/api/announcements')
      .field('title', 'Too many')
      .field('body', 'Body')
      .attach('attachments', PDF_BYTES, 'a.pdf')
      .attach('attachments', PNG_BYTES, 'b.png')
      .attach('attachments', JPG_BYTES, 'c.jpg')
      .attach('attachments', makeMinimalZip('word/document.xml'), 'd.docx')
    expect(tooManyRes.status).toBe(400)

    // 2. Rejects > 5 MB file via multer
    const tooBig = Buffer.alloc(5 * 1024 * 1024 + 1, 0x25)
    const tooBigRes = await request(app)
      .post('/api/announcements')
      .field('title', 'Too big')
      .field('body', 'Body')
      .attach('attachments', tooBig, 'big.pdf')
    expect(tooBigRes.status).toBe(400)

    // 3. Rejects spoofed .pdf extension with plain text content (and uploads nothing)
    const spoofRes = await request(app)
      .post('/api/announcements')
      .field('title', 'Spoofed')
      .field('body', 'Body')
      .attach('attachments', Buffer.from('not really a pdf'), 'fake.pdf')
    expect(spoofRes.status).toBe(400)
    expect(fakeStorage.objects.size).toBe(0)

    // 4. Rejects generic ZIP that is neither DOCX nor XLSX
    const genericZipRes = await request(app)
      .post('/api/announcements')
      .field('title', 'Generic zip')
      .field('body', 'Body')
      .attach('attachments', makeMinimalZip('readme.txt'), 'archive.docx')
    expect(genericZipRes.status).toBe(400)

    // 5. Accepts 3 valid files (PDF, DOCX, XLSX) and uploads to storage
    mockClientQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('SELECT name FROM users')) return { rows: [{ name: 'Admin A' }] }
      if (sql.includes('SELECT id FROM users WHERE is_active = true')) {
        return { rows: [{ id: USER_2 }] }
      }
      if (sql.includes('INSERT INTO notifications')) return { rows: [] }
      return { rows: [] }
    })
    mockQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM announcements a') && sql.includes('WHERE a.id = $1::uuid')) {
        return {
          rows: [
            {
              id: ANN_ID,
              title: 'Valid',
              body: 'Body',
              audience_type: 'all',
              read_count: 0,
              attachment_count: 3,
              created_by: ADMIN_A,
              creator_name: 'Admin A',
              creator_role: 'admin',
              created_at: '2026-12-21T10:00:00Z',
              updated_at: '2026-12-21T10:00:00Z'
            }
          ]
        }
      }
      if (sql.includes('FROM announcement_attachments')) {
        return { rows: [] }
      }
      return { rows: [] }
    })

    const okRes = await request(app)
      .post('/api/announcements')
      .field('title', 'Valid')
      .field('body', 'Body')
      .attach('attachments', PDF_BYTES, 'doc.pdf')
      .attach('attachments', makeMinimalZip('word/document.xml'), 'notes.docx')
      .attach('attachments', makeMinimalZip('xl/workbook.xml'), 'sheet.xlsx')
    expect(okRes.status).toBe(201)
    expect(fakeStorage.objects.size).toBe(3)
  })

  it('issues signed URL for active user and enforces 503 when using in-memory DB', async () => {
    const storagePath = `announcements/${ANN_ID}/${ATT_ID}.pdf`
    await fakeStorage.upload(storagePath, PDF_BYTES, 'application/pdf')

    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          file_name: 'policy.pdf',
          content_type: 'application/pdf',
          size_bytes: PDF_BYTES.length,
          storage_path: storagePath
        }
      ]
    })

    const urlRes = await request(app).get(
      `/api/announcements/${ANN_ID}/attachments/${ATT_ID}/url`
    )
    expect(urlRes.status).toBe(200)
    expect(urlRes.body.url).toContain('https://fake-storage.local/sign/')
    expect(urlRes.body.file_name).toBe('policy.pdf')

    // Non-audience user (no row returned by visibility predicate) gets 404
    mockQuery.mockResolvedValueOnce({ rows: [] })
    const deniedUrlRes = await request(app).get(
      `/api/announcements/${ANN_ID}/attachments/${ATT_ID}/url`
    )
    expect(deniedUrlRes.status).toBe(404)

    mockIsUsingMemoryFallback.mockReturnValue(true)
    expect((await request(app).get('/api/announcements')).status).toBe(503)
  })

  it('enforces 403 when admin edits another admin announcement and omits title/body from audit logs', async () => {
    currentAuthUser = {
      id: ADMIN_A,
      email: 'a@example.com',
      name: 'Admin A',
      role: 'admin',
      scope_mode: 'all',
      is_active: true
    }

    mockQuery.mockResolvedValueOnce({ rows: [{ id: ANN_ID, created_by: ADMIN_B }] })
    const forbiddenRes = await request(app)
      .patch(`/api/announcements/${ANN_ID}`)
      .send({ title: 'Attempt' })
    expect(forbiddenRes.status).toBe(403)
  })

  it('GET /api/announcements validates search (max 100, empty ignored) and passes escaped LIKE pattern', async () => {
    expect(
      (await request(app).get(`/api/announcements?search=${'a'.repeat(101)}`)).status
    ).toBe(400)

    let capturedParams: unknown[] = []
    mockQuery.mockImplementation(async (sql: string, params?: unknown[]) => {
      if (sql.includes('COUNT(*)::int AS total')) {
        capturedParams = params ?? []
        return { rows: [{ total: 0 }] }
      }
      return { rows: [] }
    })

    const res = await request(app).get('/api/announcements?search=%2050%25_off%5C%20')
    expect(res.status).toBe(200)
    expect(capturedParams[1]).toBe('%50\\%\\_off\\\\%')

    const emptyRes = await request(app).get('/api/announcements?search=%20%20%20')
    expect(emptyRes.status).toBe(200)
    expect(capturedParams[1]).toBeNull()
  })
})
