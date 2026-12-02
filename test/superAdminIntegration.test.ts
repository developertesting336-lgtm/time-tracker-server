// Real-Postgres integration tests for Phase 2 Super Admin & Admin routes.
// Guarded by TEST_DATABASE_URL + ALLOW_TEST_DB_WIPE=yes + TEST_DB_HOST_ALLOWLIST + distinct DB identity.

import dotenv from 'dotenv'
import fs from 'fs'
import path from 'path'
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import request from 'supertest'
import { createApp } from '../src/app.js'
import { createUser, getPool, initDb, isUsingMemoryFallback } from '../src/db.js'
import { hashPassword } from '../src/services/authService.js'
import * as auditService from '../src/services/auditService.js'
import * as screenshotStorage from '../src/services/screenshotStorage.js'

dotenv.config({ path: path.resolve(process.cwd(), '.env.test'), override: true })

function stripQuotesAndTrim(val: string): string {
  const trimmed = val.trim()
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim()
  }
  return trimmed
}

function getDbIdentity(rawUrl: string): string {
  const u = new URL(stripQuotesAndTrim(rawUrl))
  return `${u.hostname.toLowerCase()}|${u.pathname.replace(/^\//, '')}|${decodeURIComponent(u.username || '')}`
}

function assertSafeTestDb(): string {
  const rawUrl = process.env.TEST_DATABASE_URL
  if (!rawUrl) {
    throw new Error('Aborting: TEST_DATABASE_URL is not set in .env.test')
  }
  const testUrl = stripQuotesAndTrim(rawUrl)
  if (stripQuotesAndTrim(process.env.ALLOW_TEST_DB_WIPE || '') !== 'yes') {
    throw new Error('Aborting: ALLOW_TEST_DB_WIPE must equal "yes"')
  }
  const allowlistHost = stripQuotesAndTrim(process.env.TEST_DB_HOST_ALLOWLIST || '')
  if (!allowlistHost || new URL(testUrl).hostname !== allowlistHost) {
    throw new Error('Aborting: TEST_DB_HOST_ALLOWLIST missing or host mismatch')
  }
  const devEnvPath = path.resolve(process.cwd(), '.env')
  if (!fs.existsSync(devEnvPath)) {
    throw new Error('Aborting: .env not found; cannot verify TEST_DATABASE_URL differs from DATABASE_URL')
  }
  const devEnv = dotenv.parse(fs.readFileSync(devEnvPath))
  if (!devEnv.DATABASE_URL) {
    throw new Error('Aborting: DATABASE_URL missing in .env; cannot verify distinct test database')
  }
  if (getDbIdentity(testUrl) === getDbIdentity(devEnv.DATABASE_URL)) {
    throw new Error(
      'Aborting: TEST_DATABASE_URL must have a different database identity (host + db + username) than DATABASE_URL in .env'
    )
  }
  return testUrl
}

describe('Phase 2 Super Admin Postgres integration tests', () => {
  const password = 'SuperIntegrationPassword123!'
  const createdUserIds: string[] = []
  let superAdminEmail = ''
  let superAdminId = ''
  let superAccessToken = ''
  let adminToken = ''
  let managerToken = ''
  let employeeToken = ''
  let employeeId = ''
  let managerId = ''
  let adminId = ''

  beforeAll(async () => {
    process.env.DATABASE_URL = assertSafeTestDb()
    process.env.JWT_SECRET =
      process.env.JWT_SECRET || 'super-admin-integration-jwt-secret-at-least-32-chars'
    process.env.ENABLE_SUPER_ADMIN = 'true'

    await initDb()
    if (isUsingMemoryFallback() || !getPool()) {
      throw new Error('PostgreSQL test database is required')
    }

    // Ensure screenshot tables exist on fresh test DBs where v6/v7 are not in MIGRATIONS
    await getPool()!.query(`
      CREATE TABLE IF NOT EXISTS screenshots (
        id UUID PRIMARY KEY,
        entry_id UUID NOT NULL REFERENCES time_entries(id) ON DELETE CASCADE,
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        captured_at TIMESTAMPTZ NOT NULL,
        storage_path TEXT NOT NULL,
        size_bytes INT NOT NULL DEFAULT 0,
        width INT,
        height INT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS screenshot_access_log (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        screenshot_id UUID,
        viewer_user_id UUID NOT NULL,
        action TEXT NOT NULL,
        request_id UUID,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `)

    const pwHash = await hashPassword(password)
    const suffix = Date.now()
    superAdminEmail = `sa-int-${suffix}@example.com`

    const sa = await createUser({
      email: superAdminEmail,
      name: 'Super Int',
      passwordHash: pwHash,
      role: 'super_admin',
      mustChangePassword: false
    })
    superAdminId = sa.id
    createdUserIds.push(sa.id)

    const adm = await createUser({
      email: `adm-int-${suffix}@example.com`,
      name: 'Admin Int',
      passwordHash: pwHash,
      role: 'admin',
      mustChangePassword: false
    })
    adminId = adm.id
    createdUserIds.push(adm.id)

    const mgr = await createUser({
      email: `mgr-int-${suffix}@example.com`,
      name: 'Manager Int',
      passwordHash: pwHash,
      role: 'manager',
      mustChangePassword: false
    })
    managerId = mgr.id
    createdUserIds.push(mgr.id)

    const emp = await createUser({
      email: `emp-int-${suffix}@example.com`,
      name: 'Employee 100%_\\ Int',
      passwordHash: pwHash,
      role: 'employee',
      mustChangePassword: false
    })
    employeeId = emp.id
    createdUserIds.push(emp.id)

    const app = createApp()
    const login = async (email: string) => {
      const r = await request(app)
        .post('/api/auth/login')
        .send({ email, password, device: { name: 'int-dev', platform: 'win32', hostname: 'int-host' } })
      expect(r.status).toBe(200)
      return r.body
    }

    superAccessToken = (await login(superAdminEmail)).access_token
    adminToken = (await login(adm.email)).access_token
    managerToken = (await login(mgr.email)).access_token
    employeeToken = (await login(emp.email)).access_token
  })

  afterAll(async () => {
    const pool = getPool()
    if (pool && createdUserIds.length > 0) {
      await pool.query('DELETE FROM audit_logs WHERE actor_id = ANY($1::uuid[]) OR target_id = ANY($2::text[])', [
        createdUserIds,
        createdUserIds
      ])
      await pool.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [createdUserIds])
    }
    await pool?.end()
  })

  beforeEach(() => {
    process.env.ENABLE_SUPER_ADMIN = 'true'
  })

  it('allows super_admin login when enabled and rejects login + tokens when disabled', async () => {
    process.env.ENABLE_SUPER_ADMIN = 'false'
    const app = createApp()

    const loginRes = await request(app)
      .post('/api/auth/login')
      .send({
        email: superAdminEmail,
        password,
        device: { name: 'int-dev', platform: 'win32', hostname: 'int-host' }
      })
    expect(loginRes.status).toBe(401)

    const meRes = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${superAccessToken}`)
    expect(meRes.status).toBe(403)
  })

  it('returns 403 for admin, manager, and employee on every /api/super-admin/* and /api/admins/* route', async () => {
    const app = createApp()
    const routes: Array<['get' | 'post' | 'patch' | 'put', string]> = [
      ['get', '/api/super-admin/dashboard'],
      ['get', '/api/super-admin/users'],
      ['patch', `/api/super-admin/users/${employeeId}`],
      ['post', `/api/super-admin/users/${employeeId}/block`],
      ['post', `/api/super-admin/users/${employeeId}/unblock`],
      ['get', '/api/super-admin/screenshots'],
      ['get', `/api/super-admin/screenshots/${employeeId}/url`],
      ['get', '/api/super-admin/audit-logs'],
      ['get', '/api/admins'],
      ['post', '/api/admins'],
      ['patch', `/api/admins/${adminId}`],
      ['post', `/api/admins/${adminId}/deactivate`],
      ['put', `/api/admins/${adminId}/permissions`],
      ['post', `/api/admins/${adminId}/assign-users`]
    ]

    for (const tok of [adminToken, managerToken, employeeToken]) {
      for (const [method, url] of routes) {
        const res = await request(app)[method](url).set('Authorization', `Bearer ${tok}`).send({})
        expect(res.status).toBe(403)
      }
    }
  }, 30_000)

  it('returns dashboard stats and supports escaped LIKE search, page size cap 100, and no password_hash', async () => {
    const app = createApp()
    const dash = await request(app)
      .get('/api/super-admin/dashboard')
      .set('Authorization', `Bearer ${superAccessToken}`)
    expect(dash.status).toBe(200)
    expect(dash.body.total_users).toBeGreaterThanOrEqual(4)
    expect(dash.body.total_admins).toBeGreaterThanOrEqual(1)

    const badLimit = await request(app)
      .get('/api/super-admin/users?limit=101')
      .set('Authorization', `Bearer ${superAccessToken}`)
    expect(badLimit.status).toBe(400)

    const searchRes = await request(app)
      .get(`/api/super-admin/users?search=${encodeURIComponent('100%_')}`)
      .set('Authorization', `Bearer ${superAccessToken}`)
    expect(searchRes.status).toBe(200)
    expect(searchRes.body.items.some((u: any) => u.id === employeeId)).toBe(true)
    for (const u of searchRes.body.items) {
      expect(u.password_hash).toBeUndefined()
    }
  })

  it('blocks user (403 ACCOUNT_BLOCKED on login, refresh, /me), preserves history, and unblocks', async () => {
    const app = createApp()
    const pwHash = await hashPassword(password)
    const target = await createUser({
      email: `blk-int-${Date.now()}@example.com`,
      name: 'Block Target',
      passwordHash: pwHash,
      role: 'employee',
      mustChangePassword: false
    })
    createdUserIds.push(target.id)

    const loginRes = await request(app)
      .post('/api/auth/login')
      .send({ email: target.email, password, device: { name: 'blk-dev', platform: 'win32', hostname: 'h' } })
    expect(loginRes.status).toBe(200)
    const { access_token, refresh_token } = loginRes.body

    const blockRes = await request(app)
      .post(`/api/super-admin/users/${target.id}/block`)
      .set('Authorization', `Bearer ${superAccessToken}`)
      .send({ reason: 'policy' })
    expect(blockRes.status).toBe(200)
    expect(blockRes.body.user.status).toBe('blocked')

    const meBlocked = await request(app).get('/api/auth/me').set('Authorization', `Bearer ${access_token}`)
    expect(meBlocked.status).toBe(403)
    expect(meBlocked.body.code).toBe('ACCOUNT_BLOCKED')

    const refreshBlocked = await request(app).post('/api/auth/refresh').send({ refresh_token })
    expect(refreshBlocked.status).toBe(403)
    expect(refreshBlocked.body.code).toBe('ACCOUNT_BLOCKED')

    const loginBlocked = await request(app)
      .post('/api/auth/login')
      .send({ email: target.email, password, device: { name: 'blk-dev', platform: 'win32', hostname: 'h' } })
    expect(loginBlocked.status).toBe(403)
    expect(loginBlocked.body.code).toBe('ACCOUNT_BLOCKED')

    const unblockRes = await request(app)
      .post(`/api/super-admin/users/${target.id}/unblock`)
      .set('Authorization', `Bearer ${superAccessToken}`)
    expect(unblockRes.status).toBe(200)
    expect(unblockRes.body.user.status).toBe('active')

    const meRestored = await request(app).get('/api/auth/me').set('Authorization', `Bearer ${access_token}`)
    expect(meRestored.status).toBe(200)
  }, 30_000)

  it('rejects self-block, super_admin target mutations, and concurrent last-super_admin modifications', async () => {
    const app = createApp()

    const selfBlock = await request(app)
      .post(`/api/super-admin/users/${superAdminId}/block`)
      .set('Authorization', `Bearer ${superAccessToken}`)
      .send({})
    expect(selfBlock.status).toBe(400)

    const [c1, c2] = await Promise.all([
      request(app)
        .post(`/api/super-admin/users/${superAdminId}/block`)
        .set('Authorization', `Bearer ${superAccessToken}`)
        .send({}),
      request(app)
        .patch(`/api/super-admin/users/${superAdminId}`)
        .set('Authorization', `Bearer ${superAccessToken}`)
        .send({ is_active: false })
    ])
    expect(c1.status).toBe(400)
    expect(c2.status).toBe(400)

    const nonAdminRes = await request(app)
      .post(`/api/admins/${employeeId}/deactivate`)
      .set('Authorization', `Bearer ${superAccessToken}`)
    expect([400, 404]).toContain(nonAdminRes.status)
  })

  it('creates admin without leaking temp password, assigns users, and deactivates in one atomic transaction', async () => {
    const app = createApp()
    const newAdminEmail = `new-adm-${Date.now()}@example.com`

    const createRes = await request(app)
      .post('/api/admins')
      .set('Authorization', `Bearer ${superAccessToken}`)
      .send({ email: newAdminEmail.toUpperCase(), name: 'New Admin' })
    expect(createRes.status).toBe(201)
    expect(createRes.body.admin.email).toBe(newAdminEmail)
    expect(createRes.body.admin.must_change_password).toBe(true)
    expect(createRes.body.admin.password_hash).toBeUndefined()
    expect(createRes.body.temporary_password).toBeUndefined()
    createdUserIds.push(createRes.body.admin.id)

    // Reject role super_admin on /api/users
    const promoteRes = await request(app)
      .post('/api/users')
      .set('Authorization', `Bearer ${superAccessToken}`)
      .send({
        email: `bad-sa-${Date.now()}@example.com`,
        name: 'Bad SA',
        role: 'super_admin',
        temporary_password: 'Password123456!'
      })
    expect(promoteRes.status).toBe(400)

    // Assign employee + manager only; reject assigning an admin
    const badAssign = await request(app)
      .post(`/api/admins/${createRes.body.admin.id}/assign-users`)
      .set('Authorization', `Bearer ${superAccessToken}`)
      .send({ user_ids: [adminId] })
    expect(badAssign.status).toBe(400)

    const goodAssign = await request(app)
      .post(`/api/admins/${createRes.body.admin.id}/assign-users`)
      .set('Authorization', `Bearer ${superAccessToken}`)
      .send({ user_ids: [employeeId, managerId] })
    expect(goodAssign.status).toBe(200)
    expect(goodAssign.body.assigned_count).toBe(2)

    // Deactivate rollback test: force audit failure -> admin stays active and users stay assigned
    const auditSpy = vi
      .spyOn(auditService, 'recordAuditLog')
      .mockRejectedValueOnce(new Error('forced audit failure'))
    const failedDeact = await request(app)
      .post(`/api/admins/${createRes.body.admin.id}/deactivate`)
      .set('Authorization', `Bearer ${superAccessToken}`)
    auditSpy.mockRestore()
    expect(failedDeact.status).toBe(500)

    const pool = getPool()!
    const empBeforeRollback = await pool.query('SELECT admin_id FROM users WHERE id = $1', [employeeId])
    expect(empBeforeRollback.rows[0].admin_id).toBe(createRes.body.admin.id)

    // Deactivate admin atomically unassigns users without deleting them
    const deactRes = await request(app)
      .post(`/api/admins/${createRes.body.admin.id}/deactivate`)
      .set('Authorization', `Bearer ${superAccessToken}`)
    expect(deactRes.status).toBe(200)
    expect(deactRes.body.admin.is_active).toBe(false)
    expect(deactRes.body.unassigned_count).toBe(2)

    const empRow = await pool.query('SELECT admin_id FROM users WHERE id = $1', [employeeId])
    expect(empRow.rows[0].admin_id).toBeNull()

    // Audit logs recorded for mutations
    const logsRes = await request(app)
      .get('/api/super-admin/audit-logs?action=admin.deactivate')
      .set('Authorization', `Bearer ${superAccessToken}`)
    expect(logsRes.status).toBe(200)
    expect(logsRes.body.items.some((l: any) => l.target_id === createRes.body.admin.id)).toBe(true)

    // Screenshots list returns metadata only (no signed URLs or storage_path)
    // and /:id/url writes screenshot_access_logs
    const entryId = '11111111-1111-4111-8111-111111111111'
    const shotId = '22222222-2222-4222-8222-222222222222'
    await pool.query(
      `INSERT INTO time_entries (id, user_id, started_at, status) VALUES ($1, $2, NOW(), 'stopped') ON CONFLICT (id) DO NOTHING`,
      [entryId, employeeId]
    )
    await pool.query(
      `INSERT INTO screenshots (id, entry_id, user_id, captured_at, storage_path, size_bytes)
       VALUES ($1, $2, $3, NOW(), 'test/path.jpg', 1234)
       ON CONFLICT (id) DO NOTHING`,
      [shotId, entryId, employeeId]
    )

    const shotsRes = await request(app)
      .get(`/api/super-admin/screenshots?user_id=${employeeId}`)
      .set('Authorization', `Bearer ${superAccessToken}`)
    expect(shotsRes.status).toBe(200)
    expect(shotsRes.body.items.length).toBeGreaterThanOrEqual(1)
    for (const s of shotsRes.body.items) {
      expect(s.url).toBeUndefined()
      expect(s.signed_url).toBeUndefined()
      expect(s.storage_path).toBeUndefined()
    }

    const storageSpy = vi.spyOn(screenshotStorage, 'getScreenshotStorage').mockReturnValue({
      upload: async () => {},
      createSignedUrl: async () => 'https://signed.example.test/shot.jpg',
      delete: async () => {}
    })
    const urlRes = await request(app)
      .get(`/api/super-admin/screenshots/${shotId}/url`)
      .set('Authorization', `Bearer ${superAccessToken}`)
    storageSpy.mockRestore()
    expect(urlRes.status).toBe(200)
    expect(urlRes.body.url).toBe('https://signed.example.test/shot.jpg')

    const accessLogRes = await pool.query(
      `SELECT action FROM screenshot_access_log WHERE screenshot_id = $1 AND viewer_user_id = $2`,
      [shotId, superAdminId]
    )
    expect(accessLogRes.rows.some((r: any) => r.action === 'url')).toBe(true)

    await pool.query(`DELETE FROM screenshot_access_log WHERE screenshot_id = $1`, [shotId])
    await pool.query(`DELETE FROM screenshots WHERE id = $1`, [shotId])
    await pool.query(`DELETE FROM time_entries WHERE id = $1`, [entryId])
  }, 30_000)

  it('supports chosen admin password login, role-change guards, promotion admin_id clearing, unassigned filter, and /api/users super_admin protection', async () => {
    const app = createApp()
    const pool = getPool()!
    const chosenPassword = 'ChosenAdminPassword123!'
    const chosenEmail = `chosen-adm-${Date.now()}@example.com`

    // 1. Create admin with chosen password -> login works, password never in response or audit_logs
    const createRes = await request(app)
      .post('/api/admins')
      .set('Authorization', `Bearer ${superAccessToken}`)
      .send({ email: chosenEmail, name: 'Chosen Password Admin', password: chosenPassword })
    expect(createRes.status).toBe(201)
    const chosenAdminId = createRes.body.admin.id
    createdUserIds.push(chosenAdminId)
    expect(createRes.body.admin.must_change_password).toBe(true)
    expect(JSON.stringify(createRes.body)).not.toContain(chosenPassword)

    const auditRes = await pool.query(
      `SELECT metadata FROM audit_logs WHERE action = 'admin.create' AND target_id = $1`,
      [chosenAdminId]
    )
    expect(auditRes.rows.length).toBe(1)
    expect(JSON.stringify(auditRes.rows[0].metadata)).not.toContain(chosenPassword)

    const loginRes = await request(app)
      .post('/api/auth/login')
      .send({
        email: chosenEmail,
        password: chosenPassword,
        device: { name: 'Chosen Admin Device', platform: 'win32', hostname: 'chosen-host' }
      })
    expect(loginRes.status).toBe(200)
    expect(loginRes.body.user.id).toBe(chosenAdminId)
    expect(loginRes.body.user.must_change_password).toBe(true)

    // 2. PATCH /api/super-admin/users/:id with role='super_admin' returns 400
    const saRoleRes = await request(app)
      .patch(`/api/super-admin/users/${employeeId}`)
      .set('Authorization', `Bearer ${superAccessToken}`)
      .send({ role: 'super_admin' })
    expect(saRoleRes.status).toBe(400)

    // 3. Assign employee to chosenAdminId -> demoting admin returns 409 naming the count
    const assignRes = await request(app)
      .post(`/api/admins/${chosenAdminId}/assign-users`)
      .set('Authorization', `Bearer ${superAccessToken}`)
      .send({ user_ids: [employeeId] })
    expect(assignRes.status).toBe(200)

    const demoteRes = await request(app)
      .patch(`/api/super-admin/users/${chosenAdminId}`)
      .set('Authorization', `Bearer ${superAccessToken}`)
      .send({ role: 'employee' })
    expect(demoteRes.status).toBe(409)
    expect(demoteRes.body.error).toContain('1 user(s)')

    // 4. Promoting assigned user (with cascade_blocked_by set) to admin clears admin_id and cascade_blocked_by
    await pool.query(`UPDATE users SET cascade_blocked_by = $2 WHERE id = $1`, [
      employeeId,
      chosenAdminId
    ])
    const promoteRes = await request(app)
      .patch(`/api/super-admin/users/${employeeId}`)
      .set('Authorization', `Bearer ${superAccessToken}`)
      .send({ role: 'admin' })
    expect(promoteRes.status).toBe(200)
    expect(promoteRes.body.user.role).toBe('admin')
    expect(promoteRes.body.user.admin_id).toBeNull()

    const promotedRow = await pool.query(
      `SELECT admin_id, cascade_blocked_by FROM users WHERE id = $1`,
      [employeeId]
    )
    expect(promotedRow.rows[0].admin_id).toBeNull()
    expect(promotedRow.rows[0].cascade_blocked_by).toBeNull()

    // Restore employee role for cleanup/subsequent checks
    await pool.query(`UPDATE users SET role = 'employee' WHERE id = $1`, [employeeId])

    // 5. Unassigned filter (?unassigned=true) returns only admin_id IS NULL
    const unassignedRes = await request(app)
      .get('/api/super-admin/users?unassigned=true&limit=100')
      .set('Authorization', `Bearer ${superAccessToken}`)
    expect(unassignedRes.status).toBe(200)
    expect(unassignedRes.body.items.every((u: any) => u.admin_id === null)).toBe(true)

    // 6. /api/users PATCH and reset-password cannot target super_admin
    const patchSaViaUsers = await request(app)
      .patch(`/api/users/${superAdminId}`)
      .set('Authorization', `Bearer ${superAccessToken}`)
      .send({ name: 'Hacked' })
    expect(patchSaViaUsers.status).toBe(403)

    const resetSaViaUsers = await request(app)
      .post(`/api/users/${superAdminId}/reset-password`)
      .set('Authorization', `Bearer ${superAccessToken}`)
      .send({ temporary_password: 'NewPassword123456!' })
    expect(resetSaViaUsers.status).toBe(403)
  }, 30_000)
})
