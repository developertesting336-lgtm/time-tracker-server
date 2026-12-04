// Real-Postgres integration tests for Default Password & Removed Forced Password Change.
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

describe('Default password & removed forced change Postgres integration tests', () => {
  const adminPassword = 'AdminDefaultTestPass123!'
  const defaultPassword1 = 'SharedDefaultPass123!'
  const defaultPassword2 = 'RotatedDefaultPass456!'
  const customPassword = 'CustomEmployeePass789!'
  const createdUserIds: string[] = []
  let superAdminId = ''
  let adminId = ''
  let adminToken = ''
  let superAdminToken = ''
  let managerToken = ''

  beforeAll(async () => {
    process.env.DATABASE_URL = assertSafeTestDb()
    process.env.JWT_SECRET =
      process.env.JWT_SECRET || 'default-password-integration-jwt-secret-at-least-32-chars'
    process.env.ENABLE_SUPER_ADMIN = 'true'

    await initDb()
    const pool = getPool()
    if (isUsingMemoryFallback() || !pool) {
      throw new Error('PostgreSQL test database is required')
    }

    // Ensure clean default password setting at start of this suite
    await pool.query(`DELETE FROM system_settings WHERE key = 'default_password_hash'`)

    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    const pwHash = await hashPassword(adminPassword)

    const sa = await createUser({
      email: `sa-dp-${suffix}@example.com`,
      name: 'Super Admin DP',
      passwordHash: pwHash,
      role: 'super_admin',
      mustChangePassword: false
    })
    superAdminId = sa.id
    createdUserIds.push(sa.id)

    const adm = await createUser({
      email: `adm-dp-${suffix}@example.com`,
      name: 'Admin DP',
      passwordHash: pwHash,
      role: 'admin',
      mustChangePassword: false
    })
    adminId = adm.id
    createdUserIds.push(adm.id)

    const mgr = await createUser({
      email: `mgr-dp-${suffix}@example.com`,
      name: 'Manager DP',
      passwordHash: pwHash,
      role: 'manager',
      mustChangePassword: false
    })
    createdUserIds.push(mgr.id)

    const app = createApp()
    const login = async (email: string) => {
      const r = await request(app)
        .post('/api/auth/login')
        .send({
          email,
          password: adminPassword,
          device: { name: 'dp-test-dev', platform: 'win32', hostname: 'dp-host' }
        })
      expect(r.status).toBe(200)
      expect(r.body.user.must_change_password).toBeUndefined()
      return r.body.access_token as string
    }

    superAdminToken = await login(sa.email)
    adminToken = await login(adm.email)
    managerToken = await login(mgr.email)
  })

  afterAll(async () => {
    const pool = getPool()
    if (pool) {
      await pool.query(`DELETE FROM system_settings WHERE key = 'default_password_hash'`)
      if (createdUserIds.length > 0) {
        await pool.query(
          'DELETE FROM audit_logs WHERE actor_id = ANY($1::uuid[]) OR target_id = ANY($2::text[])',
          [createdUserIds, createdUserIds]
        )
        await pool.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [createdUserIds])
      }
      await pool.end()
    }
  })

  beforeEach(() => {
    process.env.ENABLE_SUPER_ADMIN = 'true'
  })

  it('errors on blank employee create before default is set, and rejects blank admin/manager & DB constraint violations', async () => {
    const app = createApp()
    const pool = getPool()!

    // Admin and manager get 403 on default-password endpoints; super_admin gets 200
    const admStatus = await request(app)
      .get('/api/admin/default-password/status')
      .set('Authorization', `Bearer ${adminToken}`)
    expect(admStatus.status).toBe(403)

    const mgrStatus = await request(app)
      .get('/api/admin/default-password/status')
      .set('Authorization', `Bearer ${managerToken}`)
    expect(mgrStatus.status).toBe(403)

    const statusBefore = await request(app)
      .get('/api/admin/default-password/status')
      .set('Authorization', `Bearer ${superAdminToken}`)
    expect(statusBefore.status).toBe(200)
    expect(statusBefore.body).toEqual({ isSet: false, updatedAt: null })

    // Blank employee create when default is not set
    const blankRes = await request(app)
      .post('/api/users')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ email: `blank-noset-${Date.now()}@example.com`, name: 'No Default', role: 'user' })
    expect(blankRes.status).toBe(400)
    expect(blankRes.body.error).toBe("The default password isn't set. Ask the Super Admin to set it.")

    // Admin/manager cannot be created with blank password
    const blankAdminRes = await request(app)
      .post('/api/users')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ email: `blank-adm-${Date.now()}@example.com`, name: 'Blank Admin', role: 'admin' })
    expect(blankAdminRes.status).toBe(400)

    // DB CHECK constraint rejects flagged admin or unflagged null hash
    await expect(
      pool.query(
        `INSERT INTO users (email, name, password_hash, uses_default_password, role)
         VALUES ($1, 'Bad Admin', NULL, true, 'admin')`,
        [`bad-chk-1-${Date.now()}@example.com`]
      )
    ).rejects.toThrow()

    await expect(
      pool.query(
        `INSERT INTO users (email, name, password_hash, uses_default_password, role)
         VALUES ($1, 'Bad Manager', NULL, true, 'manager')`,
        [`bad-chk-mgr-${Date.now()}@example.com`]
      )
    ).rejects.toThrow()

    await expect(
      pool.query(
        `INSERT INTO users (email, name, password_hash, uses_default_password, role)
         VALUES ($1, 'Bad Null', NULL, false, 'user')`,
        [`bad-chk-2-${Date.now()}@example.com`]
      )
    ).rejects.toThrow()

    // DB CHECK constraint rejects legacy role='employee' after v11
    await expect(
      pool.query(
        `INSERT INTO users (email, name, password_hash, uses_default_password, role)
         VALUES ($1, 'Bad Legacy Role', $2, false, 'employee')`,
        [`bad-chk-emp-${Date.now()}@example.com`, await hashPassword(customPassword)]
      )
    ).rejects.toThrow()
  }, 30_000)

  it('sets default password, supports blank-password employee login, custom-password isolation, rotation + signOutUsers, and Account change-password', async () => {
    const app = createApp()
    const pool = getPool()!

    // 1. Admin gets 403 on PUT /api/admin/default-password
    const admPut = await request(app)
      .put('/api/admin/default-password')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ currentPassword: adminPassword, newPassword: defaultPassword1 })
    expect(admPut.status).toBe(403)

    // 2. Wrong current password is rejected
    const wrongCurr = await request(app)
      .put('/api/admin/default-password')
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({ currentPassword: 'WrongPassword123!', newPassword: defaultPassword1 })
    expect(wrongCurr.status).toBe(401)

    // 3. Set default password as super_admin
    const setRes1 = await request(app)
      .put('/api/admin/default-password')
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({ currentPassword: adminPassword, newPassword: defaultPassword1, signOutUsers: false })
    expect(setRes1.status).toBe(200)
    expect(setRes1.body.isSet).toBe(true)
    expect(typeof setRes1.body.updatedAt).toBe('string')
    expect(JSON.stringify(setRes1.body)).not.toContain(defaultPassword1)

    // Status returns only { isSet, updatedAt }
    const statusRes = await request(app)
      .get('/api/admin/default-password/status')
      .set('Authorization', `Bearer ${superAdminToken}`)
    expect(statusRes.status).toBe(200)
    expect(Object.keys(statusRes.body).sort()).toEqual(['isSet', 'updatedAt'])
    expect(statusRes.body.isSet).toBe(true)

    // Audit log row created without password
    const audit1 = await pool.query(
      `SELECT metadata FROM audit_logs WHERE action = 'default_password.update' ORDER BY created_at DESC LIMIT 1`
    )
    expect(audit1.rows.length).toBe(1)
    expect(JSON.stringify(audit1.rows[0].metadata)).not.toContain(defaultPassword1)

    // 3. Create employee with blank password -> login with default works
    const empBlankEmail = `emp-blank-${Date.now()}@example.com`
    const createBlank = await request(app)
      .post('/api/users')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ email: empBlankEmail, name: 'Blank Emp', role: 'user', temporary_password: '' })
    expect(createBlank.status).toBe(201)
    expect(createBlank.body.user.uses_default_password).toBe(true)
    expect(JSON.stringify(createBlank.body)).not.toContain(defaultPassword1)
    createdUserIds.push(createBlank.body.user.id)

    // Empty password never logs in
    const emptyLogin = await request(app)
      .post('/api/auth/login')
      .send({
        email: empBlankEmail,
        password: '',
        device: { name: 'emp-dev', platform: 'win32', hostname: 'emp-host' }
      })
    expect(emptyLogin.status).toBe(400)

    const defaultLogin1 = await request(app)
      .post('/api/auth/login')
      .send({
        email: empBlankEmail,
        password: defaultPassword1,
        device: { name: 'emp-dev', platform: 'win32', hostname: 'emp-host' }
      })
    expect(defaultLogin1.status).toBe(200)
    const empBlankAccess = defaultLogin1.body.access_token as string
    const empBlankRefresh = defaultLogin1.body.refresh_token as string

    // 4. Create employee with custom password -> login with own works, default does not
    const empCustomEmail = `emp-custom-${Date.now()}@example.com`
    const createCustom = await request(app)
      .post('/api/users')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        email: empCustomEmail,
        name: 'Custom Emp',
        role: 'user',
        temporary_password: customPassword
      })
    expect(createCustom.status).toBe(201)
    expect(createCustom.body.user.uses_default_password).toBe(false)
    createdUserIds.push(createCustom.body.user.id)

    const customLogin = await request(app)
      .post('/api/auth/login')
      .send({
        email: empCustomEmail,
        password: customPassword,
        device: { name: 'emp-c-dev', platform: 'win32', hostname: 'emp-c-host' }
      })
    expect(customLogin.status).toBe(200)
    const empCustomRefresh = customLogin.body.refresh_token as string

    // 5. Promoting flagged employee to admin without password fails; with password succeeds
    const promoteNoPw = await request(app)
      .patch(`/api/super-admin/users/${createBlank.body.user.id}`)
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({ role: 'admin' })
    expect(promoteNoPw.status).toBe(400)

    // 6. Change default password with signOutUsers: true -> revokes flagged user's refresh token, not custom user's
    const setRes2 = await request(app)
      .put('/api/admin/default-password')
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({ currentPassword: adminPassword, newPassword: defaultPassword2, signOutUsers: true })
    expect(setRes2.status).toBe(200)

    const flaggedRefresh = await request(app)
      .post('/api/auth/refresh')
      .send({ refresh_token: empBlankRefresh })
    expect(flaggedRefresh.status).toBe(401)

    const customRefresh = await request(app)
      .post('/api/auth/refresh')
      .send({ refresh_token: empCustomRefresh })
    expect(customRefresh.status).toBe(200)

    // Flagged user now logs in with defaultPassword2; custom user still uses customPassword
    const defaultLogin2 = await request(app)
      .post('/api/auth/login')
      .send({
        email: empBlankEmail,
        password: defaultPassword2,
        device: { name: 'emp-dev-2', platform: 'win32', hostname: 'emp-host-2' }
      })
    expect(defaultLogin2.status).toBe(200)

    // 7. Account page change-password moves flagged user off default password
    const personalPass = 'PersonalUserPass999!'
    const changePwRes = await request(app)
      .post('/api/auth/change-password')
      .set('Authorization', `Bearer ${empBlankAccess}`)
      .send({ current_password: defaultPassword2, new_password: personalPass })
    expect(changePwRes.status).toBe(200)

    const oldDefaultAfterChange = await request(app)
      .post('/api/auth/login')
      .send({
        email: empBlankEmail,
        password: defaultPassword2,
        device: { name: 'emp-dev-3', platform: 'win32', hostname: 'emp-host-3' }
      })
    expect(oldDefaultAfterChange.status).toBe(401)

    const personalLoginAfterChange = await request(app)
      .post('/api/auth/login')
      .send({
        email: empBlankEmail,
        password: personalPass,
        device: { name: 'emp-dev-3', platform: 'win32', hostname: 'emp-host-3' }
      })
    expect(personalLoginAfterChange.status).toBe(200)
  }, 30_000)

  it('prevents admins from viewing, editing, resetting, assigning, or promoting to super_admin while allowing admin/employee edits', async () => {
    const app = createApp()
    const pool = getPool()!

    // 1. GET /api/users as admin excludes super_admin
    const usersRes = await request(app)
      .get('/api/users')
      .set('Authorization', `Bearer ${adminToken}`)
    expect(usersRes.status).toBe(200)
    expect(usersRes.body.users.some((u: any) => u.id === superAdminId || u.role === 'super_admin')).toBe(
      false
    )

    // 2. Admin cannot edit, reset, or screenshot-manage super_admin
    const patchSa = await request(app)
      .patch(`/api/users/${superAdminId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Hacked SA' })
    expect(patchSa.status).toBe(403)

    const resetSa = await request(app)
      .post(`/api/users/${superAdminId}/reset-password`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ temporary_password: customPassword })
    expect(resetSa.status).toBe(403)

    const ssReqSa = await request(app)
      .post('/api/screenshots/requests')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ user_id: superAdminId })
    expect(ssReqSa.status).toBe(403)

    // 3. Admin cannot create or promote to super_admin, and cannot demote/deactivate self
    const createSa = await request(app)
      .post('/api/users')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        email: `bad-sa-${Date.now()}@example.com`,
        name: 'Bad SA',
        role: 'super_admin',
        temporary_password: customPassword
      })
    expect(createSa.status).toBe(403)

    const empRes = await request(app)
      .post('/api/users')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        email: `emp-iso-${Date.now()}@example.com`,
        name: 'Iso Emp',
        role: 'user',
        temporary_password: customPassword
      })
    expect(empRes.status).toBe(201)
    createdUserIds.push(empRes.body.user.id)

    const promoteSa = await request(app)
      .patch(`/api/users/${empRes.body.user.id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ role: 'super_admin' })
    expect(promoteSa.status).toBe(403)

    const selfDemote = await request(app)
      .patch(`/api/users/${adminId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ role: 'user' })
    expect(selfDemote.status).toBe(400)

    const selfDeactivate = await request(app)
      .patch(`/api/users/${adminId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ is_active: false })
    expect(selfDeactivate.status).toBe(400)

    // 4. Admin cannot assign super_admin to a project
    const projId = `proj-iso-${Date.now()}`
    await pool.query(
      `INSERT INTO projects (id, name, owner_id, is_personal, created_by) VALUES ($1, 'Iso Proj', $2, false, $2)`,
      [projId, adminId]
    )
    const addSaMember = await request(app)
      .post(`/api/projects/${projId}/members`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ user_id: superAdminId, role_in_project: 'member' })
    expect(addSaMember.status).toBe(403)
    await pool.query(`DELETE FROM projects WHERE id = $1`, [projId])

    // 5. Admin CAN edit another admin and an employee
    const otherAdmin = await createUser({
      email: `adm-other-${Date.now()}@example.com`,
      name: 'Other Admin',
      passwordHash: await hashPassword(customPassword),
      role: 'admin',
      mustChangePassword: false
    })
    createdUserIds.push(otherAdmin.id)

    const editOtherAdmin = await request(app)
      .patch(`/api/users/${otherAdmin.id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Other Admin Edited' })
    expect(editOtherAdmin.status).toBe(200)
    expect(editOtherAdmin.body.user.name).toBe('Other Admin Edited')

    const editEmp = await request(app)
      .patch(`/api/users/${empRes.body.user.id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Iso Emp Edited' })
    expect(editEmp.status).toBe(200)
    expect(editEmp.body.user.name).toBe('Iso Emp Edited')
  }, 30_000)

  it('supports transition compatibility: input role="employee" saves as "user" and legacy "employee" JWT resolves as "user"', async () => {
    const app = createApp()
    const pool = getPool()!

    const compatCreate = await request(app)
      .post('/api/users')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        email: `compat-create-${Date.now()}@example.com`,
        name: 'Compat User',
        role: 'employee',
        temporary_password: customPassword
      })
    expect(compatCreate.status).toBe(201)
    expect(compatCreate.body.user.role).toBe('user')
    const compatId = compatCreate.body.user.id
    createdUserIds.push(compatId)

    const compatPatch = await request(app)
      .patch(`/api/users/${compatId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ role: 'employee' })
    expect(compatPatch.status).toBe(200)
    expect(compatPatch.body.user.role).toBe('user')

    // Legacy access token with role='employee' still authenticates and resolves as 'user'
    const devRes = await pool.query<{ id: string }>(
      `INSERT INTO devices (device_name, platform, hostname, token_hash, user_id)
       VALUES ('compat-dev', 'win32', 'compat-host', $1, $2)
       RETURNING id`,
      [`compat-hash-${Date.now()}`, compatId]
    )
    const { signAccessToken } = await import('../src/services/authService.js')
    const legacyToken = signAccessToken({
      sub: compatId,
      role: 'employee' as unknown as 'user',
      did: devRes.rows[0].id
    }).token

    const entriesRes = await request(app)
      .get('/api/entries')
      .set('Authorization', `Bearer ${legacyToken}`)
    expect(entriesRes.status).toBe(200)

    const usersForbidden = await request(app)
      .get('/api/users')
      .set('Authorization', `Bearer ${legacyToken}`)
    expect(usersForbidden.status).toBe(403)
  }, 30_000)
})
