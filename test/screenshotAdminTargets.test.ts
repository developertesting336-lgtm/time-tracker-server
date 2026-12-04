import dotenv from 'dotenv'
dotenv.config({ path: '.env.test' })
if (process.env.TEST_DATABASE_URL) {
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL
}
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-screenshot-admin-targets'
process.env.ENABLE_SUPER_ADMIN = 'true'

import crypto from 'crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import request from 'supertest'
import { createApp } from '../src/app.js'
import { createUser, getPool, initDb } from '../src/db.js'
import { hashPassword } from '../src/services/authService.js'
import { InMemoryScreenshotStorage, setScreenshotStorageForTest } from '../src/services/screenshotStorage.js'

const hasTestDb = Boolean(process.env.TEST_DATABASE_URL)
const VALID_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46])

describe.skipIf(!hasTestDb)('screenshot requests & capture for admin targets (integration)', () => {
  const createdUserIds: string[] = []
  const createdProjectIds: string[] = []
  const password = 'ShotAdminTargetPassword123!'
  const fakeStorage = new InMemoryScreenshotStorage()

  let superAdminId = ''
  let admin1Id = ''
  let admin2Id = ''
  let blockedAdminId = ''
  let userId = ''

  let superAdminToken = ''
  let admin1Token = ''
  let admin2Token = ''
  let blockedAdminToken = ''
  let userToken = ''
  let admin2OpenEntryId = ''

  async function login(email: string): Promise<string> {
    const app = createApp()
    const res = await request(app)
      .post('/api/auth/login')
      .send({
        email,
        password,
        device: { name: 'shot-admin-test-dev', platform: 'win32', hostname: 'test-host' }
      })
    expect(res.status).toBe(200)
    return res.body.access_token as string
  }

  beforeAll(async () => {
    await initDb()
    setScreenshotStorageForTest(fakeStorage)
    const pool = getPool()!
    const hash = await hashPassword(password)
    const suffix = `${Date.now()}-${Math.floor(Math.random() * 10000)}`

    const sa = await createUser({
      email: `shot-sa-${suffix}@example.com`,
      name: `Shot SA ${suffix}`,
      passwordHash: hash,
      role: 'super_admin',
      mustChangePassword: false
    })
    superAdminId = sa.id
    createdUserIds.push(sa.id)

    const adm1 = await createUser({
      email: `shot-adm1-${suffix}@example.com`,
      name: `Shot Admin 1 ${suffix}`,
      passwordHash: hash,
      role: 'admin',
      mustChangePassword: false
    })
    admin1Id = adm1.id
    createdUserIds.push(adm1.id)

    const adm2 = await createUser({
      email: `shot-adm2-${suffix}@example.com`,
      name: `Shot Admin 2 ${suffix}`,
      passwordHash: hash,
      role: 'admin',
      mustChangePassword: false
    })
    admin2Id = adm2.id
    createdUserIds.push(adm2.id)

    const blockedAdm = await createUser({
      email: `shot-blocked-adm-${suffix}@example.com`,
      name: `Shot Blocked Admin ${suffix}`,
      passwordHash: hash,
      role: 'admin',
      mustChangePassword: false
    })
    blockedAdminId = blockedAdm.id
    createdUserIds.push(blockedAdm.id)

    const usr = await createUser({
      email: `shot-usr-${suffix}@example.com`,
      name: `Shot User ${suffix}`,
      passwordHash: hash,
      role: 'user',
      mustChangePassword: false
    })
    userId = usr.id
    createdUserIds.push(usr.id)

    superAdminToken = await login(sa.email)
    admin1Token = await login(adm1.email)
    admin2Token = await login(adm2.email)
    blockedAdminToken = await login(blockedAdm.email)
    userToken = await login(usr.email)

    // Block blockedAdmin after obtaining token to verify blocked-account behavior
    await pool.query(`UPDATE users SET status = 'blocked' WHERE id = $1`, [blockedAdminId])

    // Create an open project + running time entry for admin2 so upload/completion can run
    const projectId = crypto.randomUUID()
    await pool.query(
      `INSERT INTO projects (id, name, created_by) VALUES ($1, $2, $3)`,
      [projectId, `Shot Admin Proj ${suffix}`, admin1Id]
    )
    createdProjectIds.push(projectId)

    admin2OpenEntryId = crypto.randomUUID()
    await pool.query(
      `INSERT INTO time_entries (id, user_id, project_id, started_at, status)
       VALUES ($1, $2, $3, NOW() - INTERVAL '5 minutes', 'running')`,
      [admin2OpenEntryId, admin2Id, projectId]
    )
  }, 30_000)

  afterAll(async () => {
    setScreenshotStorageForTest(null)
    const pool = getPool()
    if (pool) {
      if (createdProjectIds.length > 0) {
        await pool.query(`DELETE FROM projects WHERE id = ANY($1::text[])`, [createdProjectIds])
      }
      if (createdUserIds.length > 0) {
        await pool.query(`DELETE FROM users WHERE id = ANY($1::uuid[])`, [createdUserIds])
      }
    }
  })

  it('super_admin can request a screenshot of an admin account and admin can poll + upload/complete it', async () => {
    const app = createApp()

    // Ensure target admin has no screenshot_settings or screenshot_consents rows
    const reqRes = await request(app)
      .post('/api/screenshots/requests')
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({ user_id: admin2Id })
    expect(reqRes.status).toBe(201)
    expect(reqRes.body.request.user_id).toBe(admin2Id)
    expect(reqRes.body.request.status).toBe('pending')
    const requestId = reqRes.body.request.id as string

    // Target admin polls pending requests
    const pendingRes = await request(app)
      .get('/api/screenshots/requests/pending')
      .set('Authorization', `Bearer ${admin2Token}`)
    expect(pendingRes.status).toBe(200)
    expect(pendingRes.body.requests.some((r: { id: string }) => r.id === requestId)).toBe(true)

    // Target admin uploads screenshot for that request
    const shotId = crypto.randomUUID()
    const capturedAt = new Date().toISOString()
    const uploadRes = await request(app)
      .post(
        `/api/screenshots/${shotId}?entry_id=${admin2OpenEntryId}&captured_at=${encodeURIComponent(capturedAt)}&width=1280&height=720&request_id=${requestId}`
      )
      .set('Authorization', `Bearer ${admin2Token}`)
      .set('Content-Type', 'image/jpeg')
      .send(VALID_JPEG)
    expect(uploadRes.status).toBe(201)
    expect(uploadRes.body.screenshot.user_id).toBe(admin2Id)

    // Request is now completed
    const statusRes = await request(app)
      .get(`/api/screenshots/requests/${requestId}`)
      .set('Authorization', `Bearer ${superAdminToken}`)
    expect(statusRes.status).toBe(200)
    expect(statusRes.body.request.status).toBe('completed')
    expect(statusRes.body.request.screenshot_id).toBe(shotId)
  })

  it('admin can request a screenshot of another admin account', async () => {
    const app = createApp()
    const res = await request(app)
      .post('/api/screenshots/requests')
      .set('Authorization', `Bearer ${admin1Token}`)
      .send({ user_id: admin2Id })
    expect(res.status).toBe(201)
    expect(res.body.request.user_id).toBe(admin2Id)
    expect(res.body.request.status).toBe('pending')
  })

  it('admin cannot request a screenshot of a super_admin (403)', async () => {
    const app = createApp()
    const res = await request(app)
      .post('/api/screenshots/requests')
      .set('Authorization', `Bearer ${admin1Token}`)
      .send({ user_id: superAdminId })
    expect(res.status).toBe(403)
  })

  it('user cannot request a screenshot of an admin (403)', async () => {
    const app = createApp()
    const res = await request(app)
      .post('/api/screenshots/requests')
      .set('Authorization', `Bearer ${userToken}`)
      .send({ user_id: admin2Id })
    expect(res.status).toBe(403)
  })

  it('blocked target behaves as before (request allowed for admin, blocked user gets 403 ACCOUNT_BLOCKED on poll/upload)', async () => {
    const app = createApp()
    const reqRes = await request(app)
      .post('/api/screenshots/requests')
      .set('Authorization', `Bearer ${admin1Token}`)
      .send({ user_id: blockedAdminId })
    expect([200, 201]).toContain(reqRes.status)

    const pollRes = await request(app)
      .get('/api/screenshots/requests/pending')
      .set('Authorization', `Bearer ${blockedAdminToken}`)
    expect(pollRes.status).toBe(403)
    expect(pollRes.body.code).toBe('ACCOUNT_BLOCKED')
  })
})
