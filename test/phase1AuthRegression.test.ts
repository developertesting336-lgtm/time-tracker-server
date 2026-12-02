// Real-route regression tests for Phase 1 login, blocked-account, and RLS inserts.
// Guarded by TEST_DATABASE_URL + ALLOW_TEST_DB_WIPE=yes + TEST_DB_HOST_ALLOWLIST + distinct DB identity.

import dotenv from 'dotenv'
import fs from 'fs'
import path from 'path'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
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

describe('Phase 1 real-route login, blocked-account & RLS regressions', () => {
  const app = createApp()
  const createdUserIds: string[] = []
  const password = 'RegressionTestPassword123!'

  beforeAll(async () => {
    process.env.DATABASE_URL = assertSafeTestDb()
    process.env.JWT_SECRET =
      process.env.JWT_SECRET || 'regression-test-jwt-secret-must-be-at-least-32-chars'
    await initDb()
    if (isUsingMemoryFallback() || !getPool()) {
      throw new Error('PostgreSQL test database is required')
    }
  })

  afterAll(async () => {
    const pool = getPool()
    if (pool && createdUserIds.length > 0) {
      await pool.query('DELETE FROM audit_logs WHERE actor_id = ANY($1::uuid[])', [createdUserIds])
      await pool.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [createdUserIds])
    }
    await pool?.end()
  })

  it('logs in through real POST /api/auth/login as employee, manager, and admin with exact 200 shape', async () => {
    const passwordHash = await hashPassword(password)
    const roles = ['employee', 'manager', 'admin'] as const
    const suffix = Date.now()

    for (const role of roles) {
      const email = `reg-${role}-${suffix}@example.com`
      const user = await createUser({
        email,
        name: `Reg ${role}`,
        passwordHash,
        role,
        mustChangePassword: false
      })
      createdUserIds.push(user.id)

      const res = await request(app)
        .post('/api/auth/login')
        .send({
          email,
          password,
          device: { name: `reg-device-${role}`, platform: 'win32', hostname: 'reg-host' }
        })

      expect(res.status).toBe(200)
      expect(Object.keys(res.body).sort()).toEqual([
        'access_token',
        'device_id',
        'expires_in',
        'refresh_token',
        'user'
      ])
      expect(Object.keys(res.body.user).sort()).toEqual([
        'email',
        'id',
        'must_change_password',
        'name',
        'role'
      ])
      expect(res.body.user).toEqual({
        id: user.id,
        email,
        name: `Reg ${role}`,
        role,
        must_change_password: false
      })
    }
  })

  it('returns 401 on wrong password for blocked user, and 403 ACCOUNT_BLOCKED only after credentials verify', async () => {
    const passwordHash = await hashPassword(password)
    const email = `reg-blocked-${Date.now()}@example.com`
    const user = await createUser({
      email,
      name: 'Blocked User',
      passwordHash,
      role: 'employee',
      mustChangePassword: false
    })
    createdUserIds.push(user.id)

    await getPool()!.query(`UPDATE users SET status = 'blocked', blocked_at = NOW() WHERE id = $1`, [
      user.id
    ])

    const wrongPwRes = await request(app)
      .post('/api/auth/login')
      .send({
        email,
        password: 'WrongPassword999!',
        device: { name: 'reg-device-blocked', platform: 'win32', hostname: 'reg-host' }
      })

    expect(wrongPwRes.status).toBe(401)
    expect(wrongPwRes.body).toEqual({ error: 'Invalid email or password' })

    const rightPwRes = await request(app)
      .post('/api/auth/login')
      .send({
        email,
        password,
        device: { name: 'reg-device-blocked', platform: 'win32', hostname: 'reg-host' }
      })

    expect(rightPwRes.status).toBe(403)
    expect(rightPwRes.body).toEqual({
      code: 'ACCOUNT_BLOCKED',
      error: 'Account is blocked'
    })
  })

  it('allows INSERT into audit_logs and admin_permissions with the server DB role under RLS', async () => {
    const passwordHash = await hashPassword(password)
    const adminUser = await createUser({
      email: `reg-rls-admin-${Date.now()}@example.com`,
      name: 'RLS Admin',
      passwordHash,
      role: 'admin',
      mustChangePassword: false
    })
    createdUserIds.push(adminUser.id)

    const pool = getPool()!
    const roleInfo = await pool.query<{ current_user: string; rolbypassrls: boolean }>(
      `SELECT current_user, r.rolbypassrls
       FROM pg_roles r
       WHERE r.rolname = current_user`
    )
    console.log('[RLS test] DB role:', JSON.stringify(roleInfo.rows[0]))

    const permRes = await pool.query(
      `INSERT INTO admin_permissions (user_id, view_screenshots, create_users, export_reports, edit_projects, updated_by)
       VALUES ($1, true, false, true, false, $1)
       RETURNING user_id, create_users`,
      [adminUser.id]
    )
    expect(permRes.rows[0].user_id).toBe(adminUser.id)
    expect(permRes.rows[0].create_users).toBe(false)

    const auditRes = await pool.query(
      `INSERT INTO audit_logs (actor_id, action, target_type, target_id, metadata)
       VALUES ($1, 'test.rls_check', 'user', $1, '{"ok":true}'::jsonb)
       RETURNING id, action`,
      [adminUser.id]
    )
    expect(auditRes.rows[0].action).toBe('test.rls_check')
  })
})
