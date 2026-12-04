// Real-Postgres integration tests for Super Admin self-edit endpoints.
// Guarded by TEST_DATABASE_URL + ALLOW_TEST_DB_WIPE=yes + TEST_DB_HOST_ALLOWLIST + distinct DB identity.

import dotenv from 'dotenv'
import fs from 'fs'
import path from 'path'
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import request from 'supertest'
import { createApp } from '../src/app.js'
import { createUser, getPool, initDb, isUsingMemoryFallback } from '../src/db.js'
import { hashPassword } from '../src/services/authService.js'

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

describe('Super Admin Self-Edit Postgres integration tests', () => {
  const initialPassword = 'SuperSelfEditPassword123!'
  const createdUserIds: string[] = []
  let superAdminEmail = ''
  let superAdminId = ''
  let superAccessToken = ''
  let superRefreshTokenDevice1 = ''
  let superRefreshTokenDevice2 = ''
  let adminEmail = ''
  let adminToken = ''
  let managerToken = ''
  let employeeToken = ''

  beforeAll(async () => {
    process.env.DATABASE_URL = assertSafeTestDb()
    process.env.JWT_SECRET =
      process.env.JWT_SECRET || 'super-admin-self-edit-jwt-secret-at-least-32-chars'
    process.env.ENABLE_SUPER_ADMIN = 'true'

    await initDb()
    if (isUsingMemoryFallback() || !getPool()) {
      throw new Error('PostgreSQL test database is required')
    }

    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    const pwHash = await hashPassword(initialPassword)

    superAdminEmail = `sa-self-${suffix}@example.com`
    const sa = await createUser({
      email: superAdminEmail,
      name: 'Super Self Original',
      passwordHash: pwHash,
      role: 'super_admin',
      mustChangePassword: false
    })
    superAdminId = sa.id
    createdUserIds.push(sa.id)

    adminEmail = `adm-self-${suffix}@example.com`
    const adm = await createUser({
      email: adminEmail,
      name: 'Admin Self Test',
      passwordHash: pwHash,
      role: 'admin',
      mustChangePassword: false
    })
    createdUserIds.push(adm.id)

    const mgr = await createUser({
      email: `mgr-self-${suffix}@example.com`,
      name: 'Manager Self Test',
      passwordHash: pwHash,
      role: 'manager',
      mustChangePassword: false
    })
    createdUserIds.push(mgr.id)

    const emp = await createUser({
      email: `emp-self-${suffix}@example.com`,
      name: 'Employee Self Test',
      passwordHash: pwHash,
      role: 'employee',
      mustChangePassword: false
    })
    createdUserIds.push(emp.id)

    const app = createApp()
    const login = async (email: string, deviceName: string) => {
      const r = await request(app)
        .post('/api/auth/login')
        .send({
          email,
          password: initialPassword,
          device: { name: deviceName, platform: 'win32', hostname: `${deviceName}-host` }
        })
      expect(r.status).toBe(200)
      return r.body
    }

    const saSession1 = await login(superAdminEmail, 'sa-dev-1')
    superAccessToken = saSession1.access_token
    superRefreshTokenDevice1 = saSession1.refresh_token

    const saSession2 = await login(superAdminEmail, 'sa-dev-2')
    superRefreshTokenDevice2 = saSession2.refresh_token

    adminToken = (await login(adminEmail, 'adm-dev')).access_token
    managerToken = (await login(mgr.email, 'mgr-dev')).access_token
    employeeToken = (await login(emp.email, 'emp-dev')).access_token
  })

  afterAll(async () => {
    const pool = getPool()
    if (pool && createdUserIds.length > 0) {
      await pool.query(
        'DELETE FROM audit_logs WHERE actor_id = ANY($1::uuid[]) OR target_id = ANY($2::text[])',
        [createdUserIds, createdUserIds]
      )
      await pool.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [createdUserIds])
    }
    await pool?.end()
  })

  beforeEach(() => {
    process.env.ENABLE_SUPER_ADMIN = 'true'
  })

  it('rejects non-super-admin roles with 403 on self-edit routes', async () => {
    const app = createApp()
    for (const token of [adminToken, managerToken, employeeToken]) {
      const pRes = await request(app)
        .patch('/api/super-admin/me')
        .set('Authorization', `Bearer ${token}`)
        .send({ name: 'Hacked' })
      expect(pRes.status).toBe(403)

      const pwRes = await request(app)
        .post('/api/super-admin/me/password')
        .set('Authorization', `Bearer ${token}`)
        .send({ currentPassword: initialPassword, newPassword: 'AnotherStrongPassword123!' })
      expect(pwRes.status).toBe(403)
    }
  })

  it('updates own name/email, ignores role/status, skips audit on no-op, rejects duplicate email and wrong currentPassword', async () => {
    const app = createApp()
    const pool = getPool()!

    // 1. Update name only + attempt to change role/status (ignored)
    const nameRes = await request(app)
      .patch('/api/super-admin/me')
      .set('Authorization', `Bearer ${superAccessToken}`)
      .send({ name: 'Super Self Updated', role: 'employee', status: 'blocked' })
    expect(nameRes.status).toBe(200)
    expect(nameRes.body.user.name).toBe('Super Self Updated')
    expect(nameRes.body.user.role).toBe('super_admin')
    expect(nameRes.body.user.status).toBe('active')
    expect(nameRes.body.user.password_hash).toBeUndefined()

    const countAfterName = await pool.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM audit_logs WHERE actor_id = $1 AND action = 'super_admin.profile_update'`,
      [superAdminId]
    )
    expect(countAfterName.rows[0].cnt).toBe(1)

    // 2. No-op update creates NO new audit row
    const noopRes = await request(app)
      .patch('/api/super-admin/me')
      .set('Authorization', `Bearer ${superAccessToken}`)
      .send({ name: 'Super Self Updated', email: superAdminEmail })
    expect(noopRes.status).toBe(200)

    const countAfterNoop = await pool.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM audit_logs WHERE actor_id = $1 AND action = 'super_admin.profile_update'`,
      [superAdminId]
    )
    expect(countAfterNoop.rows[0].cnt).toBe(1)

    // 3. Email change requires currentPassword and rejects wrong currentPassword
    const missingPwRes = await request(app)
      .patch('/api/super-admin/me')
      .set('Authorization', `Bearer ${superAccessToken}`)
      .send({ email: `new-${superAdminEmail}` })
    expect(missingPwRes.status).toBe(400)

    const wrongPwRes = await request(app)
      .patch('/api/super-admin/me')
      .set('Authorization', `Bearer ${superAccessToken}`)
      .send({ email: `new-${superAdminEmail}`, currentPassword: 'WrongPassword123!' })
    expect(wrongPwRes.status).toBe(401)

    // 4. Duplicate email returns 409
    const dupRes = await request(app)
      .patch('/api/super-admin/me')
      .set('Authorization', `Bearer ${superAccessToken}`)
      .send({ email: adminEmail.toUpperCase(), currentPassword: initialPassword })
    expect(dupRes.status).toBe(409)

    // 5. Valid email change trims/lowercases, writes audit row, and allows login with new email
    const nextEmail = `updated-${superAdminEmail}`
    const emailRes = await request(app)
      .patch('/api/super-admin/me')
      .set('Authorization', `Bearer ${superAccessToken}`)
      .send({ email: `  ${nextEmail.toUpperCase()}  `, currentPassword: initialPassword })
    expect(emailRes.status).toBe(200)
    expect(emailRes.body.user.email).toBe(nextEmail)

    const auditRows = await pool.query(
      `SELECT metadata FROM audit_logs WHERE actor_id = $1 AND action = 'super_admin.profile_update' ORDER BY created_at DESC LIMIT 1`,
      [superAdminId]
    )
    expect(auditRows.rows[0].metadata).toEqual({
      old_name: 'Super Self Updated',
      new_name: 'Super Self Updated',
      old_email: superAdminEmail,
      new_email: nextEmail
    })
    expect(JSON.stringify(auditRows.rows[0].metadata)).not.toContain(initialPassword)

    const loginNewEmail = await request(app)
      .post('/api/auth/login')
      .send({
        email: nextEmail,
        password: initialPassword,
        device: { name: 'sa-new-email', platform: 'win32', hostname: 'sa-new-email-host' }
      })
    expect(loginNewEmail.status).toBe(200)
    superAdminEmail = nextEmail
  }, 30_000)

  it('changes own password, revokes other sessions, invalidates old password, and keeps /api/users super_admin guard', async () => {
    const app = createApp()
    const pool = getPool()!
    const nextPassword = 'NewSuperSelfPassword123!'

    // 1. Wrong current password returns 401
    const wrongPwRes = await request(app)
      .post('/api/super-admin/me/password')
      .set('Authorization', `Bearer ${superAccessToken}`)
      .send({ currentPassword: 'WrongPassword123!', newPassword: nextPassword })
    expect(wrongPwRes.status).toBe(401)

    // 2. Valid password change succeeds and revokes other device's refresh token
    const okRes = await request(app)
      .post('/api/super-admin/me/password')
      .set('Authorization', `Bearer ${superAccessToken}`)
      .send({ currentPassword: initialPassword, newPassword: nextPassword })
    expect(okRes.status).toBe(200)
    expect(okRes.body.success).toBe(true)
    expect(okRes.body.reauth_required).toBe(false)

    // Device 2's refresh token must be revoked; Device 1's must still work
    const refreshDev2 = await request(app)
      .post('/api/auth/refresh')
      .send({ refresh_token: superRefreshTokenDevice2 })
    expect(refreshDev2.status).toBe(401)

    const refreshDev1 = await request(app)
      .post('/api/auth/refresh')
      .send({ refresh_token: superRefreshTokenDevice1 })
    expect(refreshDev1.status).toBe(200)

    // 3. Old password fails, new password works
    const oldLogin = await request(app)
      .post('/api/auth/login')
      .send({
        email: superAdminEmail,
        password: initialPassword,
        device: { name: 'sa-old-pw', platform: 'win32', hostname: 'sa-old-pw-host' }
      })
    expect(oldLogin.status).toBe(401)

    const newLogin = await request(app)
      .post('/api/auth/login')
      .send({
        email: superAdminEmail,
        password: nextPassword,
        device: { name: 'sa-new-pw', platform: 'win32', hostname: 'sa-new-pw-host' }
      })
    expect(newLogin.status).toBe(200)

    // 4. Audit log row created with no password or hash
    const pwAudit = await pool.query(
      `SELECT metadata FROM audit_logs WHERE actor_id = $1 AND action = 'super_admin.password_change'`,
      [superAdminId]
    )
    expect(pwAudit.rows.length).toBe(1)
    expect(JSON.stringify(pwAudit.rows[0].metadata)).not.toContain(initialPassword)
    expect(JSON.stringify(pwAudit.rows[0].metadata)).not.toContain(nextPassword)

    // 5. /api/users still cannot edit or reset super_admin
    const usersPatch = await request(app)
      .patch(`/api/users/${superAdminId}`)
      .set('Authorization', `Bearer ${superAccessToken}`)
      .send({ name: 'Blocked' })
    expect(usersPatch.status).toBe(403)

    const usersReset = await request(app)
      .post(`/api/users/${superAdminId}/reset-password`)
      .set('Authorization', `Bearer ${superAccessToken}`)
      .send({ temporary_password: 'AnotherPassword123!' })
    expect(usersReset.status).toBe(403)
  }, 30_000)
})
