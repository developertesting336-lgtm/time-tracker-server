// server/test/postgres.test.ts
// Real-Postgres integration tests for migrations and savepoints.
// Strictly reads .env.test (never .env) and enforces wipe safety guards.

import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import dotenv from 'dotenv'
import fs from 'fs'
import path from 'path'
import pg from 'pg'
import crypto from 'crypto'
import { spawnSync } from 'child_process'
import request from 'supertest'
import { createApp } from '../src/app.js'
import { hashPassword } from '../src/services/authService.js'
import { seedDevUsers } from '../scripts/seed-dev.js'
import {
  InMemoryScreenshotStorage,
  setScreenshotStorageForTest
} from '../src/services/screenshotStorage.js'
import { purgeExpiredScreenshots } from '../src/services/screenshotsService.js'
import {
  initDb,
  getPool,
  isUsingMemoryFallback,
  setMemoryFallback,
  createDevice,
  upsertTimeEntries
} from '../src/db.js'
import type { TimeEntryWire } from '../src/types.js'

dotenv.config({ path: '.env.test', override: true })

const ALLOWED_TABLES = new Set([
  'schema_migrations',
  'devices',
  'projects',
  'time_entries',
  'activity_segments',
  'users',
  'refresh_tokens',
  'project_members',
  'input_buckets',
  'admin_permissions',
  'audit_logs',
  'system_settings',
  'screenshot_settings',
  'screenshot_consents',
  'screenshots',
  'screenshot_access_log',
  'screenshot_requests'
])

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
  if ((process.env.NODE_ENV || '').trim().toLowerCase() === 'production') {
    throw new Error('Aborting: refusing to run Postgres tests when NODE_ENV is production')
  }

  const rawUrl = process.env.TEST_DATABASE_URL
  if (!rawUrl) {
    throw new Error('Aborting: TEST_DATABASE_URL is not set in .env.test')
  }
  const testUrl = stripQuotesAndTrim(rawUrl)

  const envPath = path.resolve(process.cwd(), '.env')
  if (fs.existsSync(envPath)) {
    const envParsed = dotenv.parse(fs.readFileSync(envPath, 'utf8'))
    const prodUrl = envParsed.DATABASE_URL ? stripQuotesAndTrim(envParsed.DATABASE_URL) : ''
    if (prodUrl && prodUrl === testUrl) {
      throw new Error('Aborting: TEST_DATABASE_URL must not match DATABASE_URL in .env')
    }
  }

  const allowWipe = stripQuotesAndTrim(process.env.ALLOW_TEST_DB_WIPE || '')
  if (allowWipe !== 'yes') {
    throw new Error('Aborting: ALLOW_TEST_DB_WIPE must equal "yes"')
  }

  const rawAllowlist =
    process.env.TEST_DATABASE_ALLOWED_HOST || process.env.TEST_DB_HOST_ALLOWLIST
  if (!rawAllowlist) {
    throw new Error('Aborting: TEST_DATABASE_ALLOWED_HOST is not set in .env.test')
  }
  const allowedHosts = stripQuotesAndTrim(rawAllowlist)
    .split(',')
    .map((h) => h.trim())
    .filter(Boolean)

  let parsed: URL
  try {
    parsed = new URL(testUrl)
  } catch {
    throw new Error('Aborting: TEST_DATABASE_URL is not a valid URL')
  }

  const parsedHost = parsed.hostname
  const parsedDbName = parsed.pathname.replace(/^\/+/, '')

  if (!allowedHosts.includes(parsedHost)) {
    throw new Error('Aborting: test database host does not match TEST_DATABASE_ALLOWED_HOST')
  }

  if (!parsedDbName.toLowerCase().includes('test')) {
    throw new Error('Aborting: test database name must contain "test"')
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

async function wipeSchemaSafely(connectionString: string): Promise<void> {
  const client = new pg.Client({ connectionString })
  await client.connect()
  try {
    const tablesRes = await client.query<{ tablename: string }>(
      "SELECT tablename FROM pg_tables WHERE schemaname = 'public'"
    )
    const unknownTables = tablesRes.rows
      .map((r) => r.tablename)
      .filter((t) => !ALLOWED_TABLES.has(t))

    if (unknownTables.length > 0) {
      throw new Error(
        `Aborting wipe: public schema contains unknown tables: ${unknownTables.join(', ')}`
      )
    }

    await client.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;')
  } finally {
    await client.end()
  }
}

describe('PostgreSQL Migrations (real Postgres)', () => {
  let testDbUrl: string

  beforeAll(async () => {
    testDbUrl = assertSafeTestDb()
    await wipeSchemaSafely(testDbUrl)
    process.env.DATABASE_URL = testDbUrl
    process.env.NODE_ENV = 'test'
    process.env.JWT_SECRET = 'test-only-jwt-secret-at-least-32-chars-long-123456'
    setMemoryFallback(false)
  })

  afterAll(async () => {
    const pool = getPool()
    if (pool) {
      await pool.end()
    }
  })

  it('runs migration v1 once on a clean DB and applies nothing on second start', async () => {
    await initDb()
    expect(isUsingMemoryFallback()).toBe(false)

    const pool = getPool()!
    const migRes1 = await pool.query<{ version: number; name: string; applied_at: Date }>(
      'SELECT version, name, applied_at FROM schema_migrations ORDER BY version ASC'
    )
    expect(migRes1.rows.map((r) => r.version)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11])
    expect(migRes1.rows[0].name).toBe('initial_schema')
    expect(migRes1.rows[1].name).toBe('auth_roles_and_rls')
    expect(migRes1.rows[2].name).toBe('projects_members_and_flags')
    expect(migRes1.rows[3].name).toBe('input_buckets_and_rls')
    expect(migRes1.rows[4].name).toBe('reporting_indexes')
    expect(migRes1.rows[5].name).toBe('screenshots_and_consent')
    expect(migRes1.rows[6].name).toBe('screenshot_requests_and_cap')
    expect(migRes1.rows[7].name).toBe('super_admin_and_audit')
    expect(migRes1.rows[8].name).toBe('cascade_block_marker')
    expect(migRes1.rows[9].name).toBe('default_password_and_remove_forced_change')
    expect(migRes1.rows[10].name).toBe('rename_employee_to_user')

    const rlsRes = await pool.query<{ relname: string; relrowsecurity: boolean }>(
      `SELECT relname, relrowsecurity FROM pg_class
       WHERE relnamespace = 'public'::regnamespace AND relkind = 'r'
       ORDER BY relname ASC`
    )
    const rlsMap = new Map(rlsRes.rows.map((r) => [r.relname, r.relrowsecurity]))
    for (const tbl of ALLOWED_TABLES) {
      expect(rlsMap.get(tbl)).toBe(true)
    }

    const projRes1 = await pool.query<{ count: string }>('SELECT COUNT(*) as count FROM projects')
    expect(Number(projRes1.rows[0].count)).toBe(3)

    // Second start against the same DB
    await pool.end()
    await initDb()
    expect(isUsingMemoryFallback()).toBe(false)

    const pool2 = getPool()!
    const migRes2 = await pool2.query<{ version: number; name: string; applied_at: Date }>(
      'SELECT version, name, applied_at FROM schema_migrations ORDER BY version ASC'
    )
    expect(migRes2.rows).toHaveLength(11)
    expect(migRes2.rows[0].applied_at.getTime()).toBe(migRes1.rows[0].applied_at.getTime())
    expect(migRes2.rows[1].applied_at.getTime()).toBe(migRes1.rows[1].applied_at.getTime())
    expect(migRes2.rows[2].applied_at.getTime()).toBe(migRes1.rows[2].applied_at.getTime())
    expect(migRes2.rows[3].applied_at.getTime()).toBe(migRes1.rows[3].applied_at.getTime())
    expect(migRes2.rows[4].applied_at.getTime()).toBe(migRes1.rows[4].applied_at.getTime())
    expect(migRes2.rows[5].applied_at.getTime()).toBe(migRes1.rows[5].applied_at.getTime())

    const projRes2 = await pool2.query<{ count: string }>('SELECT COUNT(*) as count FROM projects')
    expect(Number(projRes2.rows[0].count)).toBe(3)
  }, 20_000)

  it('isolates failed entries with SAVEPOINT, is idempotent on re-push, and guards stale updated_at', async () => {
    const device = await createDevice({
      device_name: 'PG Test Device',
      platform: 'win32',
      hostname: 'pg-test',
      token_hash: crypto.createHash('sha256').update('pg-test-token').digest('hex')
    })

    const entry1Id = crypto.randomUUID()
    const entry2Id = crypto.randomUUID()
    const entry3Id = crypto.randomUUID()
    const seg1Id = crypto.randomUUID()
    const seg3Id = crypto.randomUUID()

    const entry1: TimeEntryWire = {
      id: entry1Id,
      project_id: 'proj_internal',
      started_at: '2026-11-26T08:00:00.000Z',
      ended_at: '2026-11-26T08:10:00.000Z',
      duration_ms: 600_000,
      accumulated_ms: 600_000,
      status: 'stopped',
      pause_reason: null,
      idle_seconds: 0,
      updated_at: '2026-11-26T08:10:05.000Z',
      activity_segments: [
        {
          id: seg1Id,
          entry_id: entry1Id,
          app_name: 'Code',
          window_title: 'editor',
          started_at: '2026-11-26T08:00:00.000Z',
          ended_at: '2026-11-26T08:05:00.000Z'
        }
      ]
    }

    // Entry 2 violates VARCHAR(50) on status -> should roll back to SAVEPOINT without aborting tx
    const entry2Bad: TimeEntryWire = {
      id: entry2Id,
      project_id: 'proj_internal',
      started_at: '2026-11-26T08:15:00.000Z',
      ended_at: '2026-11-26T08:20:00.000Z',
      duration_ms: 300_000,
      accumulated_ms: 300_000,
      status: 'invalid_status_exceeding_fifty_characters_varchar_limit_12345',
      pause_reason: null,
      idle_seconds: 0,
      updated_at: '2026-11-26T08:20:05.000Z',
      activity_segments: []
    }

    const entry3: TimeEntryWire = {
      id: entry3Id,
      project_id: 'proj_client_a',
      started_at: '2026-11-26T08:25:00.000Z',
      ended_at: '2026-11-26T08:35:00.000Z',
      duration_ms: 600_000,
      accumulated_ms: 600_000,
      status: 'stopped',
      pause_reason: null,
      idle_seconds: 0,
      updated_at: '2026-11-26T08:35:05.000Z',
      activity_segments: [
        {
          id: seg3Id,
          entry_id: entry3Id,
          app_name: 'Chrome',
          window_title: 'docs',
          started_at: '2026-11-26T08:25:00.000Z',
          ended_at: '2026-11-26T08:30:00.000Z'
        }
      ]
    }

    // 1. 3-entry batch: 1 and 3 accepted, 2 rejected, transaction commits
    const batchRes = await upsertTimeEntries(device.id, [entry1, entry2Bad, entry3])
    expect(batchRes.accepted_ids).toEqual([entry1Id, entry3Id])
    expect(batchRes.rejected).toHaveLength(1)
    expect(batchRes.rejected[0].id).toBe(entry2Id)
    expect(batchRes.rejected[0].error.length).toBeGreaterThan(0)

    const pool = getPool()!
    const rowsAfterBatch = await pool.query<{ id: string }>(
      'SELECT id FROM time_entries ORDER BY started_at ASC'
    )
    expect(rowsAfterBatch.rows.map((r) => r.id)).toEqual([entry1Id, entry3Id])

    // 2. Idempotent re-push: no duplicates
    const repushRes = await upsertTimeEntries(device.id, [entry1, entry3])
    expect(repushRes.accepted_ids).toEqual([entry1Id, entry3Id])
    expect(repushRes.rejected).toEqual([])

    const entryCount = await pool.query<{ count: string }>('SELECT COUNT(*) as count FROM time_entries')
    const segCount = await pool.query<{ count: string }>('SELECT COUNT(*) as count FROM activity_segments')
    expect(Number(entryCount.rows[0].count)).toBe(2)
    expect(Number(segCount.rows[0].count)).toBe(2)

    // 3. Stale updated_at does not overwrite newer row
    const staleEntry1: TimeEntryWire = {
      ...entry1,
      duration_ms: 999,
      updated_at: '2026-11-26T08:09:00.000Z' // older than 08:10:05
    }
    const staleRes = await upsertTimeEntries(device.id, [staleEntry1])
    expect(staleRes.accepted_ids).toEqual([entry1Id])

    const row1 = await pool.query<{ duration_ms: string }>(
      'SELECT duration_ms FROM time_entries WHERE id = $1',
      [entry1Id]
    )
    expect(Number(row1.rows[0].duration_ms)).toBe(600_000)
  }, 20_000)

  it('handles login, identical 401 responses, lockout after 5 failures, inactive user, refresh rotation & reuse detection, immediate revocation, and legacy gating', async () => {
    const app = createApp()
    const pool = getPool()!
    const password = 'Valid-Test-Password-1234!'
    const pwHash = await hashPassword(password)

    const userRes = await pool.query<{ id: string }>(
      `INSERT INTO users (email, name, password_hash, role, must_change_password)
       VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      ['worker@test.local', 'Worker One', pwHash, 'user', true]
    )
    const userId = userRes.rows[0].id

    // 1. Unknown email vs wrong password -> identical 401 body
    const unknownRes = await request(app).post('/api/auth/login').send({
      email: 'nobody@test.local',
      password: 'WrongPassword123',
      device: { name: 'Laptop' }
    })
    const wrongPwRes = await request(app).post('/api/auth/login').send({
      email: 'worker@test.local',
      password: 'WrongPassword123',
      device: { name: 'Laptop' }
    })
    expect(unknownRes.status).toBe(401)
    expect(wrongPwRes.status).toBe(401)
    expect(unknownRes.body).toEqual(wrongPwRes.body)

    // 2. Successful login
    const loginRes = await request(app).post('/api/auth/login').send({
      email: 'WORKER@TEST.LOCAL',
      password,
      device: { name: 'Laptop', platform: 'win32', hostname: 'ws-1' }
    })
    expect(loginRes.status).toBe(200)
    expect(loginRes.body.user.email).toBe('worker@test.local')
    expect(loginRes.body.user.must_change_password).toBe(true)
    expect(typeof loginRes.body.access_token).toBe('string')
    expect(typeof loginRes.body.refresh_token).toBe('string')
    const deviceId = loginRes.body.device_id as string

    // /api/auth/me works with access token
    const meRes = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${loginRes.body.access_token}`)
    expect(meRes.status).toBe(200)
    expect(meRes.body.user.id).toBe(userId)

    // 3. Refresh rotation & reuse detection (beyond 10s grace window)
    const refresh1 = await request(app).post('/api/auth/refresh').send({
      refresh_token: loginRes.body.refresh_token
    })
    expect(refresh1.status).toBe(200)
    expect(refresh1.body.refresh_token).not.toBe(loginRes.body.refresh_token)

    // Within 10s grace window: old token returns 401 WITHOUT revoking device's new token
    const graceReuseRes = await request(app).post('/api/auth/refresh').send({
      refresh_token: loginRes.body.refresh_token
    })
    expect(graceReuseRes.status).toBe(401)

    const refresh2 = await request(app).post('/api/auth/refresh').send({
      refresh_token: refresh1.body.refresh_token
    })
    expect(refresh2.status).toBe(200)

    // Beyond 10s grace window: reuse triggers full device revocation
    const oldHash = crypto.createHash('sha256').update(loginRes.body.refresh_token).digest('hex')
    await pool.query("UPDATE refresh_tokens SET revoked_at = NOW() - INTERVAL '15 seconds' WHERE token_hash = $1", [oldHash])

    const reuseRes = await request(app).post('/api/auth/refresh').send({
      refresh_token: loginRes.body.refresh_token
    })
    expect(reuseRes.status).toBe(401)

    const afterReuseRes = await request(app).post('/api/auth/refresh').send({
      refresh_token: refresh2.body.refresh_token
    })
    expect(afterReuseRes.status).toBe(401)

    // 4. Revoked device gets 401 immediately even on unexpired access token
    await pool.query('UPDATE devices SET revoked_at = NOW() WHERE id = $1', [deviceId])
    const revokedDevMe = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${refresh1.body.access_token}`)
    expect(revokedDevMe.status).toBe(401)

    // Un-revoke device, then deactivate user -> 401 immediately on unexpired access token
    await pool.query('UPDATE devices SET revoked_at = NULL WHERE id = $1', [deviceId])
    await pool.query('UPDATE users SET is_active = false WHERE id = $1', [userId])
    const inactiveMe = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${refresh1.body.access_token}`)
    expect(inactiveMe.status).toBe(401)

    // Inactive user cannot log in
    const inactiveLogin = await request(app).post('/api/auth/login').send({
      email: 'worker@test.local',
      password,
      device: { name: 'Laptop' }
    })
    expect(inactiveLogin.status).toBe(401)

    // 5. Lockout after 5 consecutive failures
    await pool.query('UPDATE users SET is_active = true, failed_login_count = 0, locked_until = NULL WHERE id = $1', [userId])
    for (let i = 0; i < 5; i++) {
      const failRes = await request(app).post('/api/auth/login').send({
        email: 'worker@test.local',
        password: 'WrongPassword123',
        device: { name: 'Laptop' }
      })
      expect(failRes.status).toBe(401)
    }
    const lockedRes = await request(app).post('/api/auth/login').send({
      email: 'worker@test.local',
      password,
      device: { name: 'Laptop' }
    })
    expect(lockedRes.status).toBe(401)
  }, 30_000)

  it('protects entries/projects, attaches user_id on push, and scopes entries by role', async () => {
    const app = createApp()
    const pool = getPool()!
    const password = 'Role-Scope-Test-Password-123!'
    const pwHash = await hashPassword(password)

    await pool.query(
      `INSERT INTO users (email, name, password_hash, role) VALUES ($1, $2, $3, $4), ($5, $6, $7, $8)`,
      [
        'emp1@test.local',
        'Employee One',
        pwHash,
        'user',
        'admin1@test.local',
        'Admin One',
        pwHash,
        'admin'
      ]
    )

    // Unauthenticated -> 401
    expect((await request(app).get('/api/entries')).status).toBe(401)
    expect((await request(app).get('/api/projects')).status).toBe(401)

    const empLogin = await request(app).post('/api/auth/login').send({
      email: 'emp1@test.local',
      password,
      device: { name: 'EmpPC' }
    })
    const adminLogin = await request(app).post('/api/auth/login').send({
      email: 'admin1@test.local',
      password,
      device: { name: 'AdminPC' }
    })
    expect(empLogin.status).toBe(200)
    expect(adminLogin.status).toBe(200)

    const empEntryId = crypto.randomUUID()
    const adminEntryId = crypto.randomUUID()
    const baseEntry = {
      project_id: 'proj_internal',
      started_at: '2026-11-26T09:00:00.000Z',
      ended_at: '2026-11-26T09:05:00.000Z',
      duration_ms: 300_000,
      accumulated_ms: 300_000,
      status: 'stopped',
      updated_at: '2026-11-26T09:05:01.000Z',
      activity_segments: []
    }

    const empPush = await request(app)
      .post('/api/sync/push')
      .set('Authorization', `Bearer ${empLogin.body.access_token}`)
      .send({ entries: [{ ...baseEntry, id: empEntryId }] })
    expect(empPush.status).toBe(200)
    expect(empPush.body.accepted_ids).toEqual([empEntryId])

    const adminPush = await request(app)
      .post('/api/sync/push')
      .set('Authorization', `Bearer ${adminLogin.body.access_token}`)
      .send({ entries: [{ ...baseEntry, id: adminEntryId }] })
    expect(adminPush.status).toBe(200)
    expect(adminPush.body.accepted_ids).toEqual([adminEntryId])

    // Verify user_id attached in DB
    const dbEntry = await pool.query<{ user_id: string }>(
      'SELECT user_id FROM time_entries WHERE id = $1',
      [empEntryId]
    )
    expect(dbEntry.rows[0].user_id).toBe(empLogin.body.user.id)

    // Employee sees only own entry
    const empEntries = await request(app)
      .get('/api/entries')
      .set('Authorization', `Bearer ${empLogin.body.access_token}`)
    expect(empEntries.status).toBe(200)
    const empIds = empEntries.body.entries.map((e: any) => e.id)
    expect(empIds).toContain(empEntryId)
    expect(empIds).not.toContain(adminEntryId)

    // Admin sees both
    const adminEntries = await request(app)
      .get('/api/entries')
      .set('Authorization', `Bearer ${adminLogin.body.access_token}`)
    expect(adminEntries.status).toBe(200)
    const adminIds = adminEntries.body.entries.map((e: any) => e.id)
    expect(adminIds).toContain(empEntryId)
    expect(adminIds).toContain(adminEntryId)
  }, 30_000)

  it('enforces admin-only user/device endpoints, self-protection, and idempotent dev seed', async () => {
    const app = createApp()
    const pool = getPool()!
    const seedPw = 'Seed-Test-Password-12345!'

    // Seed refuses in production
    const prevEnv = process.env.NODE_ENV
    process.env.NODE_ENV = 'production'
    await expect(seedDevUsers(seedPw)).rejects.toThrow('NODE_ENV=production')
    process.env.NODE_ENV = prevEnv

    // Seed is idempotent
    await seedDevUsers(seedPw)
    await seedDevUsers(seedPw)
    const seededCount = await pool.query<{ count: string }>(
      "SELECT COUNT(*) as count FROM users WHERE email IN ('admin@test.local', 'manager@test.local', 'employee@test.local')"
    )
    expect(Number(seededCount.rows[0].count)).toBe(3)

    const empLogin = await request(app).post('/api/auth/login').send({
      email: 'employee@test.local',
      password: seedPw,
      device: { name: 'SeedEmpPC' }
    })
    const adminLogin = await request(app).post('/api/auth/login').send({
      email: 'admin@test.local',
      password: seedPw,
      device: { name: 'SeedAdminPC' }
    })
    expect(empLogin.status).toBe(200)
    expect(adminLogin.status).toBe(200)

    // Employee gets 403 on /api/users
    const empUsersRes = await request(app)
      .get('/api/users')
      .set('Authorization', `Bearer ${empLogin.body.access_token}`)
    expect(empUsersRes.status).toBe(403)

    // Admin cannot demote or deactivate self
    const selfDemote = await request(app)
      .patch(`/api/users/${adminLogin.body.user.id}`)
      .set('Authorization', `Bearer ${adminLogin.body.access_token}`)
      .send({ role: 'user' })
    expect(selfDemote.status).toBe(400)

    const selfDeactivate = await request(app)
      .patch(`/api/users/${adminLogin.body.user.id}`)
      .set('Authorization', `Bearer ${adminLogin.body.access_token}`)
      .send({ is_active: false })
    expect(selfDeactivate.status).toBe(400)

    // Admin creates a new user (sets must_change_password=true)
    const createdRes = await request(app)
      .post('/api/users')
      .set('Authorization', `Bearer ${adminLogin.body.access_token}`)
      .send({
        email: 'newbie@test.local',
        name: 'Newbie',
        role: 'user',
        temporary_password: 'Temp-Password-12345!'
      })
    expect(createdRes.status).toBe(201)
    expect(createdRes.body.user.must_change_password).toBe(true)

    // Admin revokes employee device -> employee access token immediately returns 401
    const revokeRes = await request(app)
      .post(`/api/devices/${empLogin.body.device_id}/revoke`)
      .set('Authorization', `Bearer ${adminLogin.body.access_token}`)
    expect(revokeRes.status).toBe(200)

    const afterRevoke = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${empLogin.body.access_token}`)
    expect(afterRevoke.status).toBe(401)
  }, 30_000)

  it('verifies change-password, reset-password, concurrent refresh race, and CLI seed/create-admin scripts', async () => {
    const app = createApp()
    const pool = getPool()!
    const initialPw = 'Initial-Test-Password-123!'
    const nextPw = 'Updated-Test-Password-456!'

    // Ensure admin exists
    await seedDevUsers(initialPw)

    // Login employee on two devices
    const dev1 = await request(app).post('/api/auth/login').send({
      email: 'employee@test.local',
      password: initialPw,
      device: { name: 'Dev1' }
    })
    const dev2 = await request(app).post('/api/auth/login').send({
      email: 'employee@test.local',
      password: initialPw,
      device: { name: 'Dev2' }
    })
    expect(dev1.status).toBe(200)
    expect(dev2.status).toBe(200)

    // Change password: wrong current -> 401, short new -> 400
    expect(
      (
        await request(app)
          .post('/api/auth/change-password')
          .set('Authorization', `Bearer ${dev1.body.access_token}`)
          .send({ current_password: 'WrongPassword123!', new_password: nextPw })
      ).status
    ).toBe(401)

    expect(
      (
        await request(app)
          .post('/api/auth/change-password')
          .set('Authorization', `Bearer ${dev1.body.access_token}`)
          .send({ current_password: initialPw, new_password: 'short' })
      ).status
    ).toBe(400)

    // Valid change-password clears must_change_password and revokes OTHER devices' refresh tokens
    const cpRes = await request(app)
      .post('/api/auth/change-password')
      .set('Authorization', `Bearer ${dev1.body.access_token}`)
      .send({ current_password: initialPw, new_password: nextPw })
    expect(cpRes.status).toBe(200)

    const dev2Refresh = await request(app)
      .post('/api/auth/refresh')
      .send({ refresh_token: dev2.body.refresh_token })
    expect(dev2Refresh.status).toBe(401)

    // Current device's refresh token still works
    const dev1Refresh = await request(app)
      .post('/api/auth/refresh')
      .send({ refresh_token: dev1.body.refresh_token })
    expect(dev1Refresh.status).toBe(200)

    // Concurrent refresh race on dev1Refresh.body.refresh_token -> 1x 200, 1x 401
    const [raceA, raceB] = await Promise.all([
      request(app).post('/api/auth/refresh').send({ refresh_token: dev1Refresh.body.refresh_token }),
      request(app).post('/api/auth/refresh').send({ refresh_token: dev1Refresh.body.refresh_token })
    ])
    const raceStatuses = [raceA.status, raceB.status].sort()
    expect(raceStatuses).toEqual([200, 401])
    const winner = raceA.status === 200 ? raceA : raceB

    // Winning token remains usable (not revoked by the losing concurrent call)
    const afterRace = await request(app)
      .post('/api/auth/refresh')
      .send({ refresh_token: winner.body.refresh_token })
    expect(afterRace.status).toBe(200)

    // Reset-password: employee gets 403, admin succeeds and revokes all user refresh tokens
    const adminLogin = await request(app).post('/api/auth/login').send({
      email: 'admin@test.local',
      password: initialPw,
      device: { name: 'AdminDev' }
    })
    expect(adminLogin.status).toBe(200)

    const empResetAttempt = await request(app)
      .post(`/api/users/${dev1.body.user.id}/reset-password`)
      .set('Authorization', `Bearer ${afterRace.body.access_token}`)
      .send({ temporary_password: 'Reset-Temp-Password-123!' })
    expect(empResetAttempt.status).toBe(403)

    const adminReset = await request(app)
      .post(`/api/users/${dev1.body.user.id}/reset-password`)
      .set('Authorization', `Bearer ${adminLogin.body.access_token}`)
      .send({ temporary_password: 'Reset-Temp-Password-123!' })
    expect(adminReset.status).toBe(200)

    const empAfterReset = await request(app)
      .post('/api/auth/refresh')
      .send({ refresh_token: afterRace.body.refresh_token })
    expect(empAfterReset.status).toBe(401)

    const empRow = await pool.query<{ must_change_password: boolean }>(
      'SELECT must_change_password FROM users WHERE id = $1',
      [dev1.body.user.id]
    )
    expect(empRow.rows[0].must_change_password).toBe(true)

    // CLI child process tests (seed:dev & create-admin)
    const childEnvBase = {
      ...process.env,
      DATABASE_URL: testDbUrl,
      NODE_ENV: 'test',
      SEED_PASSWORD: 'Cli-Seed-Password-12345!',
      ADMIN_PASSWORD: 'Cli-Admin-Password-12345!'
    }

    const seed1 = spawnSync('npm.cmd', ['run', 'seed:dev'], {
      shell: true,
      env: childEnvBase,
      encoding: 'utf-8'
    })
    expect(seed1.status).toBe(0)

    const seed2 = spawnSync('npm.cmd', ['run', 'seed:dev'], {
      shell: true,
      env: childEnvBase,
      encoding: 'utf-8'
    })
    expect(seed2.status).toBe(0)

    const seedProd = spawnSync('npm.cmd', ['run', 'seed:dev'], {
      shell: true,
      env: { ...childEnvBase, NODE_ENV: 'production' },
      encoding: 'utf-8'
    })
    expect(seedProd.status).not.toBe(0)

    const createAdmin1 = spawnSync(
      'npm.cmd',
      ['run', 'create-admin', '--', '--email', 'cli-admin@test.local', '--name', 'CLI Admin'],
      { shell: true, env: childEnvBase, encoding: 'utf-8' }
    )
    expect(createAdmin1.status).toBe(0)

    const createAdminDup = spawnSync(
      'npm.cmd',
      ['run', 'create-admin', '--', '--email', 'cli-admin@test.local', '--name', 'CLI Admin'],
      { shell: true, env: childEnvBase, encoding: 'utf-8' }
    )
    expect(createAdminDup.status).not.toBe(0)

    // Verify every user created via createUser / seed:dev / create-admin / POST /api/users has a Personal project
    const personalCheck = await pool.query<{ u_count: string; p_count: string }>(
      `SELECT
         COUNT(u.id) AS u_count,
         COUNT(p.id) AS p_count
       FROM users u
       LEFT JOIN projects p ON p.owner_id = u.id AND p.is_personal = true
       WHERE u.email IN ('admin@test.local', 'manager@test.local', 'employee@test.local', 'newbie@test.local', 'cli-admin@test.local')`
    )
    expect(Number(personalCheck.rows[0].u_count)).toBe(5)
    expect(Number(personalCheck.rows[0].p_count)).toBe(5)
  }, 45_000)

  it('enforces project/member RBAC, Personal project isolation, last-manager rule, and archive filtering', async () => {
    const app = createApp()
    const pw = 'Project-Rbac-Test-Password-123!'
    await seedDevUsers(pw)

    const adminLogin = await request(app).post('/api/auth/login').send({
      email: 'admin@test.local',
      password: pw,
      device: { name: 'A' }
    })
    const mgrLogin = await request(app).post('/api/auth/login').send({
      email: 'manager@test.local',
      password: pw,
      device: { name: 'M' }
    })
    const empLogin = await request(app).post('/api/auth/login').send({
      email: 'employee@test.local',
      password: pw,
      device: { name: 'E' }
    })

    // Employee gets 403 on write endpoints
    const empCreate = await request(app)
      .post('/api/projects')
      .set('Authorization', `Bearer ${empLogin.body.access_token}`)
      .send({ name: 'Emp Project' })
    expect(empCreate.status).toBe(403)

    // Manager creates a project (creator auto-added as manager)
    const mgrCreate = await request(app)
      .post('/api/projects')
      .set('Authorization', `Bearer ${mgrLogin.body.access_token}`)
      .send({ name: 'Alpha Project' })
    expect(mgrCreate.status).toBe(201)
    const alphaId = mgrCreate.body.project.id as string
    expect(alphaId.startsWith('proj_')).toBe(true)

    // Duplicate non-archived project name (case-insensitive) -> 409
    const dupCreate = await request(app)
      .post('/api/projects')
      .set('Authorization', `Bearer ${adminLogin.body.access_token}`)
      .send({ name: 'alpha project' })
    expect(dupCreate.status).toBe(409)

    // Admin creates a second project without adding manager@test.local
    const adminCreate = await request(app)
      .post('/api/projects')
      .set('Authorization', `Bearer ${adminLogin.body.access_token}`)
      .send({ name: 'Beta Project' })
    expect(adminCreate.status).toBe(201)
    const betaId = adminCreate.body.project.id as string

    // Manager cannot manage Beta Project (not a project manager of Beta)
    const mgrPatchBeta = await request(app)
      .patch(`/api/projects/${betaId}`)
      .set('Authorization', `Bearer ${mgrLogin.body.access_token}`)
      .send({ name: 'Hijacked' })
    expect(mgrPatchBeta.status).toBe(403)

    // Manager adds employee to Alpha as member (trying role_in_project='manager' for employee -> 400)
    const addEmpAsMgr = await request(app)
      .post(`/api/projects/${alphaId}/members`)
      .set('Authorization', `Bearer ${mgrLogin.body.access_token}`)
      .send({ user_id: empLogin.body.user.id, role_in_project: 'manager' })
    expect(addEmpAsMgr.status).toBe(400)

    const addEmp = await request(app)
      .post(`/api/projects/${alphaId}/members`)
      .set('Authorization', `Bearer ${mgrLogin.body.access_token}`)
      .send({ user_id: empLogin.body.user.id, role_in_project: 'member' })
    expect(addEmp.status).toBe(201)

    // Employee /mine shows Personal first, then Alpha (and NOT Beta, NOT other users' Personal)
    const empMine = await request(app)
      .get('/api/projects/mine')
      .set('Authorization', `Bearer ${empLogin.body.access_token}`)
    expect(empMine.status).toBe(200)
    expect(empMine.body.projects[0].is_personal).toBe(true)
    expect(empMine.body.projects[0].id).toBe(`personal_${empLogin.body.user.id}`)
    const empProjIds = empMine.body.projects.map((p: any) => p.id)
    expect(empProjIds).toContain(alphaId)
    expect(empProjIds).not.toContain(betaId)
    expect(empProjIds).not.toContain(`personal_${mgrLogin.body.user.id}`)

    // Manager cannot remove the last project manager (themselves) -> 400
    const removeLastMgr = await request(app)
      .delete(`/api/projects/${alphaId}/members/${mgrLogin.body.user.id}`)
      .set('Authorization', `Bearer ${mgrLogin.body.access_token}`)
    expect(removeLastMgr.status).toBe(400)

    // Personal projects cannot be modified/archived -> 400
    const patchPersonal = await request(app)
      .patch(`/api/projects/personal_${empLogin.body.user.id}`)
      .set('Authorization', `Bearer ${adminLogin.body.access_token}`)
      .send({ archived: true })
    expect(patchPersonal.status).toBe(400)

    // Archive Alpha -> excluded from /mine by default, included with ?include_archived=true
    const archiveAlpha = await request(app)
      .patch(`/api/projects/${alphaId}`)
      .set('Authorization', `Bearer ${mgrLogin.body.access_token}`)
      .send({ archived: true })
    expect(archiveAlpha.status).toBe(200)
    expect(archiveAlpha.body.project.archived).toBe(true)

    const empMineAfterArchive = await request(app)
      .get('/api/projects/mine')
      .set('Authorization', `Bearer ${empLogin.body.access_token}`)
    expect(empMineAfterArchive.body.projects.map((p: any) => p.id)).not.toContain(alphaId)

    const empMineInclArchived = await request(app)
      .get('/api/projects/mine?include_archived=true')
      .set('Authorization', `Bearer ${empLogin.body.access_token}`)
    expect(empMineInclArchived.body.projects.map((p: any) => p.id)).toContain(alphaId)
  }, 45_000)

  it('flags unknown, invalid_personal, not_assigned, and archived projects on push without rejecting, re-evaluates on upsert, and preserves legacy token', async () => {
    const app = createApp()
    const pw = 'Push-Flag-Test-Password-123!'
    await seedDevUsers(pw)

    const adminLogin = await request(app).post('/api/auth/login').send({
      email: 'admin@test.local',
      password: pw,
      device: { name: 'FlagAdmin' }
    })
    const empLogin = await request(app).post('/api/auth/login').send({
      email: 'employee@test.local',
      password: pw,
      device: { name: 'FlagEmp' }
    })

    // Create active project (unassigned to employee initially) and archived project
    const activeProjRes = await request(app)
      .post('/api/projects')
      .set('Authorization', `Bearer ${adminLogin.body.access_token}`)
      .send({ name: 'Unassigned Active' })
    const activeProjId = activeProjRes.body.project.id as string

    const archProjRes = await request(app)
      .post('/api/projects')
      .set('Authorization', `Bearer ${adminLogin.body.access_token}`)
      .send({ name: 'Archived Target' })
    const archProjId = archProjRes.body.project.id as string
    await request(app)
      .patch(`/api/projects/${archProjId}`)
      .set('Authorization', `Bearer ${adminLogin.body.access_token}`)
      .send({ archived: true })

    const makeEntry = (id: string, projectId: string | null, updatedAt = '2026-11-26T10:00:00.000Z') => ({
      id,
      project_id: projectId,
      started_at: '2026-11-26T09:50:00.000Z',
      ended_at: '2026-11-26T09:55:00.000Z',
      duration_ms: 300_000,
      accumulated_ms: 300_000,
      status: 'stopped',
      updated_at: updatedAt,
      activity_segments: []
    })

    const eUnknown = crypto.randomUUID()
    const eInvalidPers = crypto.randomUUID()
    const eNotAssigned = crypto.randomUUID()
    const eArchived = crypto.randomUUID()
    const eOwnPersonal = crypto.randomUUID()

    const pushRes = await request(app)
      .post('/api/sync/push')
      .set('Authorization', `Bearer ${empLogin.body.access_token}`)
      .send({
        entries: [
          makeEntry(eUnknown, 'proj_does_not_exist'),
          makeEntry(eInvalidPers, `personal_${adminLogin.body.user.id}`),
          makeEntry(eNotAssigned, activeProjId),
          makeEntry(eArchived, archProjId),
          makeEntry(eOwnPersonal, `personal_${empLogin.body.user.id}`)
        ]
      })

    expect(pushRes.status).toBe(200)
    expect(pushRes.body.accepted_ids).toHaveLength(5)
    expect(pushRes.body.rejected).toHaveLength(0)
    expect(pushRes.body.flagged).toEqual([
      { id: eUnknown, reason: 'unknown_project' },
      { id: eInvalidPers, reason: 'invalid_personal' },
      { id: eNotAssigned, reason: 'not_assigned' },
      { id: eArchived, reason: 'archived' }
    ])

    // Flagged entries endpoint on activeProjId shows eNotAssigned
    const flaggedListRes = await request(app)
      .get(`/api/projects/${activeProjId}/flagged-entries`)
      .set('Authorization', `Bearer ${adminLogin.body.access_token}`)
    expect(flaggedListRes.status).toBe(200)
    expect(flaggedListRes.body.entries.map((e: any) => e.id)).toContain(eNotAssigned)

    // Assign employee to activeProjId, then re-push eNotAssigned with newer updated_at -> flag clears!
    await request(app)
      .post(`/api/projects/${activeProjId}/members`)
      .set('Authorization', `Bearer ${adminLogin.body.access_token}`)
      .send({ user_id: empLogin.body.user.id, role_in_project: 'member' })

    const repushRes = await request(app)
      .post('/api/sync/push')
      .set('Authorization', `Bearer ${empLogin.body.access_token}`)
      .send({
        entries: [makeEntry(eNotAssigned, activeProjId, '2026-11-26T10:05:00.000Z')]
      })
    expect(repushRes.status).toBe(200)
    expect(repushRes.body.flagged).toEqual([])

    const empEntries = await request(app)
      .get('/api/entries')
      .set('Authorization', `Bearer ${empLogin.body.access_token}`)
    const clearedEntry = empEntries.body.entries.find((e: any) => e.id === eNotAssigned)
    expect(clearedEntry.flag_reason).toBeNull()
  }, 45_000)

  it('supports open entry lifecycle (running -> paused -> stopped + stale guard) and input_buckets push with savepoints & ownership checks', async () => {
    const app = createApp()
    const pool = getPool()!

    const emp1Email = 'buckets-emp1@example.com'
    const emp2Email = 'buckets-emp2@example.com'
    const empPass = 'BucketsTestPassword123!'
    const hash = await hashPassword(empPass)

    await pool.query(
      `INSERT INTO users (email, name, password_hash, role, must_change_password)
       VALUES ($1, 'Emp One', $3, 'user', false), ($2, 'Emp Two', $3, 'user', false)`,
      [emp1Email, emp2Email, hash]
    )

    const login1 = await request(app).post('/api/auth/login').send({
      email: emp1Email,
      password: empPass,
      device: { name: 'Emp1PC', platform: 'win32', hostname: 'e1' }
    })
    const login2 = await request(app).post('/api/auth/login').send({
      email: emp2Email,
      password: empPass,
      device: { name: 'Emp2PC', platform: 'win32', hostname: 'e2' }
    })
    const tok1 = login1.body.access_token as string
    const tok2 = login2.body.access_token as string
    const user1Id = login1.body.user.id as string

    // 1. Open entry lifecycle: running -> paused -> stopped -> stale running ignored
    const openEntryId = crypto.randomUUID()
    const pushRunning = await request(app)
      .post('/api/sync/push')
      .set('Authorization', `Bearer ${tok1}`)
      .send({
        entries: [
          {
            id: openEntryId,
            project_id: `personal_${user1Id}`,
            started_at: '2026-11-26T10:00:00.000Z',
            ended_at: null,
            duration_ms: 0,
            accumulated_ms: 0,
            status: 'running',
            updated_at: '2026-11-26T10:01:00.000Z',
            activity_segments: []
          }
        ]
      })
    expect(pushRunning.status).toBe(200)
    expect(pushRunning.body.accepted_ids).toEqual([openEntryId])
    expect(pushRunning.body.accepted_input_bucket_ids).toBeUndefined()
    expect(pushRunning.body.rejected_input_buckets).toBeUndefined()

    const pushPaused = await request(app)
      .post('/api/sync/push')
      .set('Authorization', `Bearer ${tok1}`)
      .send({
        entries: [
          {
            id: openEntryId,
            project_id: `personal_${user1Id}`,
            started_at: '2026-11-26T10:00:00.000Z',
            ended_at: null,
            duration_ms: 60_000,
            accumulated_ms: 60_000,
            status: 'paused',
            pause_reason: 'manual',
            updated_at: '2026-11-26T10:02:00.000Z',
            activity_segments: []
          }
        ]
      })
    expect(pushPaused.status).toBe(200)

    const pushStopped = await request(app)
      .post('/api/sync/push')
      .set('Authorization', `Bearer ${tok1}`)
      .send({
        entries: [
          {
            id: openEntryId,
            project_id: `personal_${user1Id}`,
            started_at: '2026-11-26T10:00:00.000Z',
            ended_at: '2026-11-26T10:05:00.000Z',
            duration_ms: 240_000,
            accumulated_ms: 240_000,
            status: 'stopped',
            updated_at: '2026-11-26T10:05:00.000Z',
            activity_segments: []
          }
        ]
      })
    expect(pushStopped.status).toBe(200)

    // Re-push older running version -> must NOT overwrite stopped entry
    await request(app)
      .post('/api/sync/push')
      .set('Authorization', `Bearer ${tok1}`)
      .send({
        entries: [
          {
            id: openEntryId,
            project_id: `personal_${user1Id}`,
            started_at: '2026-11-26T10:00:00.000Z',
            ended_at: null,
            duration_ms: 0,
            accumulated_ms: 0,
            status: 'running',
            updated_at: '2026-11-26T10:01:00.000Z',
            activity_segments: []
          }
        ]
      })

    const entryRow = await pool.query<{ status: string; ended_at: Date | null }>(
      'SELECT status, ended_at FROM time_entries WHERE id = $1',
      [openEntryId]
    )
    expect(entryRow.rows[0].status).toBe('stopped')
    expect(entryRow.rows[0].ended_at).not.toBeNull()

    // 2. Emp2 creates an entry to test cross-user rejection
    const emp2EntryId = crypto.randomUUID()
    await request(app)
      .post('/api/sync/push')
      .set('Authorization', `Bearer ${tok2}`)
      .send({
        entries: [
          {
            id: emp2EntryId,
            project_id: `personal_${login2.body.user.id}`,
            started_at: '2026-11-26T10:00:00.000Z',
            ended_at: '2026-11-26T10:05:00.000Z',
            duration_ms: 300_000,
            status: 'stopped',
            updated_at: '2026-11-26T10:05:00.000Z',
            activity_segments: []
          }
        ]
      })

    // 3. Batch with: same-batch entry bucket, existing-server entry bucket, other-user bucket, nonexistent-entry bucket
    const sameBatchEntryId = crypto.randomUUID()
    const missingEntryId = crypto.randomUUID()
    const bucketBatchRes = await request(app)
      .post('/api/sync/push')
      .set('Authorization', `Bearer ${tok1}`)
      .send({
        entries: [
          {
            id: sameBatchEntryId,
            project_id: `personal_${user1Id}`,
            started_at: '2026-11-26T11:00:00.000Z',
            ended_at: null,
            duration_ms: 0,
            status: 'running',
            updated_at: '2026-11-26T11:01:00.000Z',
            activity_segments: []
          }
        ],
        input_buckets: [
          {
            id: 'b-same-batch',
            entry_id: sameBatchEntryId,
            bucket_start: '2026-11-26T11:00:00.000Z',
            key_count: 10,
            click_count: 4,
            mouse_active_seconds: 30,
            extra_ignored_field: 'ignored'
          },
          {
            id: 'b-other-user',
            entry_id: emp2EntryId,
            bucket_start: '2026-11-26T10:00:00.000Z',
            key_count: 5,
            click_count: 2,
            mouse_active_seconds: 10
          },
          {
            id: 'b-missing-entry',
            entry_id: missingEntryId,
            bucket_start: '2026-11-26T10:00:00.000Z',
            key_count: 1,
            click_count: 1,
            mouse_active_seconds: 5
          },
          {
            id: 'b-existing-server',
            entry_id: openEntryId,
            bucket_start: '2026-11-26T10:00:00.000Z',
            key_count: 42,
            click_count: 12,
            mouse_active_seconds: 55
          }
        ]
      })

    expect(bucketBatchRes.status).toBe(200)
    expect(bucketBatchRes.body.accepted_ids).toEqual([sameBatchEntryId])
    expect(bucketBatchRes.body.accepted_input_bucket_ids).toEqual([
      'b-same-batch',
      'b-existing-server'
    ])
    expect(bucketBatchRes.body.rejected_input_buckets.map((r: any) => r.id)).toEqual([
      'b-other-user',
      'b-missing-entry'
    ])

    // 4. Re-push idempotency (updates counts, row count stays 2)
    const repushBucket = await request(app)
      .post('/api/sync/push')
      .set('Authorization', `Bearer ${tok1}`)
      .send({
        entries: [],
        input_buckets: [
          {
            id: 'b-existing-server',
            entry_id: openEntryId,
            bucket_start: '2026-11-26T10:00:00.000Z',
            key_count: 50,
            click_count: 15,
            mouse_active_seconds: 58
          }
        ]
      })
    expect(repushBucket.status).toBe(200)
    expect(repushBucket.body.accepted_input_bucket_ids).toEqual(['b-existing-server'])

    const countRes = await pool.query<{ count: string }>(
      'SELECT COUNT(*) as count FROM input_buckets'
    )
    expect(Number(countRes.rows[0].count)).toBe(2)

    // 6. GET /api/entries returns input_totals (zeros if none) and optional ?include=input_buckets, scoped by user
    const emp1EntriesRes = await request(app)
      .get('/api/entries')
      .set('Authorization', `Bearer ${tok1}`)
    expect(emp1EntriesRes.status).toBe(200)
    const emp1OpenEntry = emp1EntriesRes.body.entries.find((e: any) => e.id === openEntryId)
    expect(emp1OpenEntry.input_totals).toEqual({
      key_count: 50,
      click_count: 15,
      mouse_active_seconds: 58
    })
    expect(emp1OpenEntry.input_buckets).toBeUndefined()

    const emp1IncludeRes = await request(app)
      .get('/api/entries?include=input_buckets')
      .set('Authorization', `Bearer ${tok1}`)
    expect(emp1IncludeRes.status).toBe(200)
    const emp1WithBuckets = emp1IncludeRes.body.entries.find((e: any) => e.id === openEntryId)
    expect(emp1WithBuckets.input_buckets).toHaveLength(1)
    expect(emp1WithBuckets.input_buckets[0].key_count).toBe(50)

    // Emp2 cannot see Emp1's entries or buckets
    const emp2IncludeRes = await request(app)
      .get('/api/entries?include=input_buckets')
      .set('Authorization', `Bearer ${tok2}`)
    expect(emp2IncludeRes.status).toBe(200)
    expect(emp2IncludeRes.body.entries.map((e: any) => e.id)).toEqual([emp2EntryId])
    expect(emp2IncludeRes.body.entries[0].input_totals).toEqual({
      key_count: 0,
      click_count: 0,
      mouse_active_seconds: 0
    })
    expect(emp2IncludeRes.body.entries[0].input_buckets).toEqual([])
  }, 45_000)

  describe('Legacy device auth removed', () => {
    it('POST /api/auth/register-device is gone (401 or 404, no crash)', async () => {
      const app = createApp()
      const res = await request(app)
        .post('/api/auth/register-device')
        .send({ device_name: 'Anything' })
      expect([401, 404]).toContain(res.status)
    })

    it('an old device token is rejected with 401 (no crash)', async () => {
      const app = createApp()
      const pool = getPool()!
      const rawToken = 'old-device-token-issued-before-removal'
      const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex')
      await pool.query(
        `INSERT INTO devices (id, device_name, platform, hostname, token_hash, created_at, last_seen_at)
         VALUES ($1, $2, $3, $4, $5, NOW(), NOW())`,
        [crypto.randomUUID(), 'Old PC', 'win32', 'host', tokenHash]
      )

      const res = await request(app)
        .get('/api/entries')
        .set('Authorization', `Bearer ${rawToken}`)
      expect(res.status).toBe(401)

      const healthRes = await request(app).get('/api/health')
      expect(healthRes.status).toBe(200)
    })
  })

  it('supports cookie-based web-auth (/api/web-auth/*) with CSRF header, rotation, reuse detection, logout, and employee 403', async () => {
    const app = createApp()
    const pool = getPool()!

    const mgrEmail = 'web-mgr@example.com'
    const empEmail = 'web-emp@example.com'
    const pass = 'WebAuthPassword123!'
    const hash = await hashPassword(pass)

    await pool.query(
      `INSERT INTO users (email, name, password_hash, role, must_change_password)
       VALUES ($1, 'Web Manager', $3, 'manager', false), ($2, 'Web Emp', $3, 'employee', false)`,
      [mgrEmail, empEmail, hash]
    )

    // 1. Employee is rejected with 403
    const empRes = await request(app)
      .post('/api/web-auth/login')
      .send({ email: empEmail, password: pass })
    expect(empRes.status).toBe(403)

    // 2. Manager login sets httpOnly refresh cookie scoped to /api/web-auth and omits refresh_token from JSON
    const loginRes = await request(app)
      .post('/api/web-auth/login')
      .send({ email: mgrEmail, password: pass })
    expect(loginRes.status).toBe(200)
    expect(loginRes.body.access_token).toBeTruthy()
    expect(loginRes.body.refresh_token).toBeUndefined()
    expect(loginRes.body.user.role).toBe('manager')

    const setCookies = loginRes.headers['set-cookie'] as unknown as string[]
    expect(Array.isArray(setCookies)).toBe(true)
    const refreshCookie = setCookies.find((c) => c.startsWith('tt_web_refresh='))!
    expect(refreshCookie).toContain('HttpOnly')
    expect(refreshCookie).toContain('Path=/api/web-auth')
    expect(refreshCookie).toContain('SameSite=Lax')
    const cookiePair1 = refreshCookie.split(';')[0]

    // 3. /api/web-auth/me returns manager user
    const meRes = await request(app)
      .get('/api/web-auth/me')
      .set('Authorization', `Bearer ${loginRes.body.access_token}`)
    expect(meRes.status).toBe(200)
    expect(meRes.body.user.email).toBe(mgrEmail)

    // 4. Refresh without X-Requested-With is rejected with 403
    const noCsrfRes = await request(app)
      .post('/api/web-auth/refresh')
      .set('Cookie', cookiePair1)
    expect(noCsrfRes.status).toBe(403)

    // 5. Refresh with cookie + X-Requested-With rotates cookie & returns new access_token
    const refreshRes = await request(app)
      .post('/api/web-auth/refresh')
      .set('Cookie', cookiePair1)
      .set('X-Requested-With', 'XMLHttpRequest')
    expect(refreshRes.status).toBe(200)
    expect(refreshRes.body.access_token).toBeTruthy()
    expect(refreshRes.body.refresh_token).toBeUndefined()
    const setCookies2 = refreshRes.headers['set-cookie'] as unknown as string[]
    const cookiePair2 = setCookies2.find((c) => c.startsWith('tt_web_refresh='))!.split(';')[0]
    expect(cookiePair2).not.toBe(cookiePair1)

    // 6. Reuse of old refresh cookie after 10s revokes device refresh tokens
    await pool.query(
      `UPDATE refresh_tokens SET revoked_at = NOW() - INTERVAL '15 seconds' WHERE user_id = $1 AND revoked_at IS NOT NULL`,
      [loginRes.body.user.id]
    )
    const reuseRes = await request(app)
      .post('/api/web-auth/refresh')
      .set('Cookie', cookiePair1)
      .set('X-Requested-With', 'XMLHttpRequest')
    expect(reuseRes.status).toBe(401)

    const revokedFollowup = await request(app)
      .post('/api/web-auth/refresh')
      .set('Cookie', cookiePair2)
      .set('X-Requested-With', 'XMLHttpRequest')
    expect(revokedFollowup.status).toBe(401)

    // 7. Re-login & logout without CSRF fails (403); with CSRF clears cookie and revokes token
    const loginRes2 = await request(app)
      .post('/api/web-auth/login')
      .send({ email: mgrEmail, password: pass })
    const cookiePair3 = (loginRes2.headers['set-cookie'] as unknown as string[])
      .find((c) => c.startsWith('tt_web_refresh='))!
      .split(';')[0]

    const logoutNoCsrf = await request(app)
      .post('/api/web-auth/logout')
      .set('Cookie', cookiePair3)
    expect(logoutNoCsrf.status).toBe(403)

    const logoutRes = await request(app)
      .post('/api/web-auth/logout')
      .set('Cookie', cookiePair3)
      .set('X-Requested-With', 'XMLHttpRequest')
    expect(logoutRes.status).toBe(200)
    expect(logoutRes.body.success).toBe(true)
    const clearedCookie = (logoutRes.headers['set-cookie'] as unknown as string[]).find((c) =>
      c.startsWith('tt_web_refresh=')
    )!
    expect(clearedCookie).toMatch(/Expires=Thu, 01 Jan 1970|Max-Age=0/i)

    // 8. Desktop /api/auth/login still returns refresh_token in JSON
    const desktopLogin = await request(app)
      .post('/api/auth/login')
      .send({
        email: empEmail,
        password: pass,
        device: { name: 'DesktopPC', platform: 'win32', hostname: 'desk' }
      })
    expect(desktopLogin.status).toBe(200)
    expect(desktopLogin.body.refresh_token).toBeTruthy()
  }, 30_000)

  it('provides scoped /api/reports/* (summary, by-user, by-project, by-day) with open_entries separation, bucket totals, employee 403, and 366-day cap', async () => {
    const app = createApp()
    const pool = getPool()!

    const adminEmail = 'rep-admin@example.com'
    const mgrEmail = 'rep-mgr@example.com'
    const emp1Email = 'rep-emp1@example.com'
    const emp2Email = 'rep-emp2@example.com'
    const pass = 'ReportsTestPass123!'
    const hash = await hashPassword(pass)

    await pool.query(
      `INSERT INTO users (email, name, password_hash, role, must_change_password)
       VALUES
         ($1, 'Rep Admin', $5, 'admin', false),
         ($2, 'Rep Manager', $5, 'manager', false),
         ($3, 'Rep Emp1', $5, 'employee', false),
         ($4, 'Rep Emp2', $5, 'employee', false)`,
      [adminEmail, mgrEmail, emp1Email, emp2Email, hash]
    )

    const [adminL, mgrL, emp1L, emp2L] = await Promise.all([
      request(app).post('/api/auth/login').send({
        email: adminEmail,
        password: pass,
        device: { name: 'A', platform: 'win32', hostname: 'a' }
      }),
      request(app).post('/api/auth/login').send({
        email: mgrEmail,
        password: pass,
        device: { name: 'M', platform: 'win32', hostname: 'm' }
      }),
      request(app).post('/api/auth/login').send({
        email: emp1Email,
        password: pass,
        device: { name: 'E1', platform: 'win32', hostname: 'e1' }
      }),
      request(app).post('/api/auth/login').send({
        email: emp2Email,
        password: pass,
        device: { name: 'E2', platform: 'win32', hostname: 'e2' }
      })
    ])

    const adminTok = adminL.body.access_token as string
    const mgrTok = mgrL.body.access_token as string
    const emp1Tok = emp1L.body.access_token as string
    const emp2Tok = emp2L.body.access_token as string

    // Admin creates two projects: managedProj (mgr is manager) and otherProj (mgr is NOT manager)
    const managedProjRes = await request(app)
      .post('/api/projects')
      .set('Authorization', `Bearer ${adminTok}`)
      .send({ name: 'Managed Report Project' })
    const otherProjRes = await request(app)
      .post('/api/projects')
      .set('Authorization', `Bearer ${adminTok}`)
      .send({ name: 'Other Report Project' })

    const managedProjId = managedProjRes.body.project.id as string
    const otherProjId = otherProjRes.body.project.id as string

    // Assign mgr as manager of managedProjId, and emp1 as member of managedProjId
    await request(app)
      .post(`/api/projects/${managedProjId}/members`)
      .set('Authorization', `Bearer ${adminTok}`)
      .send({ user_id: mgrL.body.user.id, role_in_project: 'manager' })
    await request(app)
      .post(`/api/projects/${managedProjId}/members`)
      .set('Authorization', `Bearer ${adminTok}`)
      .send({ user_id: emp1L.body.user.id, role_in_project: 'member' })

    // Assign emp2 to otherProjId
    await request(app)
      .post(`/api/projects/${otherProjId}/members`)
      .set('Authorization', `Bearer ${adminTok}`)
      .send({ user_id: emp2L.body.user.id, role_in_project: 'member' })

    // Emp1 pushes: 1 closed entry (120_000ms) with 2 input buckets + 1 running entry (duration_ms: 0) on managedProjId
    const e1Closed = crypto.randomUUID()
    const e1Open = crypto.randomUUID()
    await request(app)
      .post('/api/sync/push')
      .set('Authorization', `Bearer ${emp1Tok}`)
      .send({
        entries: [
          {
            id: e1Closed,
            project_id: managedProjId,
            started_at: '2026-11-20T09:00:00.000Z',
            ended_at: '2026-11-20T09:02:00.000Z',
            duration_ms: 120_000,
            status: 'stopped',
            updated_at: '2026-11-20T09:02:00.000Z',
            activity_segments: []
          },
          {
            id: e1Open,
            project_id: managedProjId,
            started_at: '2026-11-20T10:00:00.000Z',
            ended_at: null,
            duration_ms: 0,
            status: 'running',
            updated_at: '2026-11-20T10:01:00.000Z',
            activity_segments: []
          }
        ],
        input_buckets: [
          {
            id: 'rb-1',
            entry_id: e1Closed,
            bucket_start: '2026-11-20T09:00:00.000Z',
            key_count: 100,
            click_count: 20,
            mouse_active_seconds: 40
          },
          {
            id: 'rb-2',
            entry_id: e1Closed,
            bucket_start: '2026-11-20T09:01:00.000Z',
            key_count: 50,
            click_count: 10,
            mouse_active_seconds: 20
          }
        ]
      })

    // Emp2 pushes: 1 closed entry (60_000ms) on otherProjId + 1 flagged (unknown project) entry (30_000ms)
    const e2Other = crypto.randomUUID()
    const e2Flagged = crypto.randomUUID()
    await request(app)
      .post('/api/sync/push')
      .set('Authorization', `Bearer ${emp2Tok}`)
      .send({
        entries: [
          {
            id: e2Other,
            project_id: otherProjId,
            started_at: '2026-11-20T11:00:00.000Z',
            ended_at: '2026-11-20T11:01:00.000Z',
            duration_ms: 60_000,
            status: 'stopped',
            updated_at: '2026-11-20T11:01:00.000Z',
            activity_segments: []
          },
          {
            id: e2Flagged,
            project_id: 'proj_does_not_exist',
            started_at: '2026-11-21T12:00:00.000Z',
            ended_at: '2026-11-21T12:00:30.000Z',
            duration_ms: 30_000,
            status: 'stopped',
            updated_at: '2026-11-21T12:00:30.000Z',
            activity_segments: []
          }
        ]
      })

    // 1. Employee gets 403 on all /api/reports/*
    const empSummary = await request(app)
      .get('/api/reports/summary?from=2026-11-19&to=2026-11-22')
      .set('Authorization', `Bearer ${emp1Tok}`)
    expect(empSummary.status).toBe(403)

    // 2. Date range > 366 days is rejected with 400
    const tooLongRes = await request(app)
      .get('/api/reports/summary?from=2025-01-01&to=2026-11-22')
      .set('Authorization', `Bearer ${adminTok}`)
    expect(tooLongRes.status).toBe(400)

    // 3. Manager sees ONLY managedProjId (120_000ms closed, 1 open entry, 150 keys / 30 clicks / 60s)
    const mgrSummary = await request(app)
      .get('/api/reports/summary?from=2026-11-19&to=2026-11-22')
      .set('Authorization', `Bearer ${mgrTok}`)
    expect(mgrSummary.status).toBe(200)
    expect(mgrSummary.body.totals).toEqual({
      entry_count: 1,
      total_duration_ms: 120_000,
      flagged_entries_count: 0,
      input_totals: {
        key_count: 150,
        click_count: 30,
        mouse_active_seconds: 60
      }
    })
    expect(mgrSummary.body.open_entries.count).toBe(1)
    expect(mgrSummary.body.open_entries.entries[0].id).toBe(e1Open)

    // 4. Admin sees all closed entries in range (120_000 + 60_000 + 30_000 = 210_000ms), 1 flagged, 1 open
    const adminSummary = await request(app)
      .get('/api/reports/summary?from=2026-11-19&to=2026-11-22')
      .set('Authorization', `Bearer ${adminTok}`)
    expect(adminSummary.status).toBe(200)
    expect(adminSummary.body.totals.entry_count).toBe(3)
    expect(adminSummary.body.totals.total_duration_ms).toBe(210_000)
    expect(adminSummary.body.totals.flagged_entries_count).toBe(1)
    expect(adminSummary.body.totals.input_totals).toEqual({
      key_count: 150,
      click_count: 30,
      mouse_active_seconds: 60
    })

    // 5. /by-user, /by-project, /by-day with pagination
    const byUserRes = await request(app)
      .get('/api/reports/by-user?from=2026-11-19&to=2026-11-22&limit=1&offset=0')
      .set('Authorization', `Bearer ${adminTok}`)
    expect(byUserRes.status).toBe(200)
    expect(byUserRes.body.total).toBe(2)
    expect(byUserRes.body.items).toHaveLength(1)

    const byProjectRes = await request(app)
      .get('/api/reports/by-project?from=2026-11-19&to=2026-11-22')
      .set('Authorization', `Bearer ${mgrTok}`)
    expect(byProjectRes.status).toBe(200)
    expect(byProjectRes.body.items.map((p: any) => p.project_id)).toEqual([managedProjId])

    const byDayRes = await request(app)
      .get('/api/reports/by-day?from=2026-11-19&to=2026-11-22')
      .set('Authorization', `Bearer ${adminTok}`)
    expect(byDayRes.status).toBe(200)
    expect(byDayRes.body.items.map((d: any) => d.date)).toEqual(['2026-11-20', '2026-11-21'])
  }, 45_000)

  it('supports screenshots lifecycle (settings, consent, upload validation, idempotency, scoping, signed URL log, delete, purge, deactivation cascade)', async () => {
    const fakeStorage = new InMemoryScreenshotStorage()
    setScreenshotStorageForTest(fakeStorage)
    const app = createApp()
    const pool = getPool()!

    const adminEmail = 'ss-admin@example.com'
    const mgrEmail = 'ss-mgr@example.com'
    const emp1Email = 'ss-emp1@example.com'
    const emp2Email = 'ss-emp2@example.com'
    const pass = 'ScreenshotPass123!'
    const hash = await hashPassword(pass)

    await pool.query(
      `INSERT INTO users (email, name, password_hash, role, must_change_password)
       VALUES
         ($1, 'SS Admin', $5, 'admin', false),
         ($2, 'SS Manager', $5, 'manager', false),
         ($3, 'SS Emp1', $5, 'employee', false),
         ($4, 'SS Emp2', $5, 'employee', false)`,
      [adminEmail, mgrEmail, emp1Email, emp2Email, hash]
    )

    const [adminL, mgrL, emp1L, emp2L] = await Promise.all([
      request(app).post('/api/auth/login').send({
        email: adminEmail,
        password: pass,
        device: { name: 'A', platform: 'win32', hostname: 'a' }
      }),
      request(app).post('/api/auth/login').send({
        email: mgrEmail,
        password: pass,
        device: { name: 'M', platform: 'win32', hostname: 'm' }
      }),
      request(app).post('/api/auth/login').send({
        email: emp1Email,
        password: pass,
        device: { name: 'E1', platform: 'win32', hostname: 'e1' }
      }),
      request(app).post('/api/auth/login').send({
        email: emp2Email,
        password: pass,
        device: { name: 'E2', platform: 'win32', hostname: 'e2' }
      })
    ])

    const adminTok = adminL.body.access_token as string
    const mgrTok = mgrL.body.access_token as string
    const emp1Tok = emp1L.body.access_token as string
    const emp2Tok = emp2L.body.access_token as string
    const emp1Id = emp1L.body.user.id as string
    const emp2Id = emp2L.body.user.id as string

    // Manager manages a project with emp1, NOT emp2
    const projRes = await request(app)
      .post('/api/projects')
      .set('Authorization', `Bearer ${adminTok}`)
      .send({ name: 'SS Managed Project' })
    const projId = projRes.body.project.id as string
    await request(app)
      .post(`/api/projects/${projId}/members`)
      .set('Authorization', `Bearer ${adminTok}`)
      .send({ user_id: mgrL.body.user.id, role_in_project: 'manager' })
    await request(app)
      .post(`/api/projects/${projId}/members`)
      .set('Authorization', `Bearer ${adminTok}`)
      .send({ user_id: emp1Id, role_in_project: 'member' })

    // 1. Settings default off
    const defaultSettings = await request(app)
      .get('/api/screenshots/settings')
      .set('Authorization', `Bearer ${emp1Tok}`)
    expect(defaultSettings.status).toBe(200)
    expect(defaultSettings.body).toEqual({
      enabled: false,
      interval_minutes: 10,
      consent_version_required: 1,
      consent_accepted: false
    })

    // 2. Manager cannot change settings (403); admin can
    const mgrSet = await request(app)
      .put(`/api/admin/users/${emp1Id}/screenshot-settings`)
      .set('Authorization', `Bearer ${mgrTok}`)
      .send({ enabled: true, interval_minutes: 5 })
    expect(mgrSet.status).toBe(403)

    const adminSet = await request(app)
      .put(`/api/admin/users/${emp1Id}/screenshot-settings`)
      .set('Authorization', `Bearer ${adminTok}`)
      .send({ enabled: true, interval_minutes: 5 })
    expect(adminSet.status).toBe(200)
    expect(adminSet.body.settings.enabled).toBe(true)

    await request(app)
      .put(`/api/admin/users/${emp2Id}/screenshot-settings`)
      .set('Authorization', `Bearer ${adminTok}`)
      .send({ enabled: true, interval_minutes: 10 })

    // Create open and stopped entries for emp1 and open entry for emp2
    const emp1OpenEntry = crypto.randomUUID()
    const emp1StoppedEntry = crypto.randomUUID()
    const emp2OpenEntry = crypto.randomUUID()
    const nowIso = new Date().toISOString()
    const startedIso = new Date(Date.now() - 120_000).toISOString()

    await request(app)
      .post('/api/sync/push')
      .set('Authorization', `Bearer ${emp1Tok}`)
      .send({
        entries: [
          {
            id: emp1OpenEntry,
            project_id: projId,
            started_at: startedIso,
            ended_at: null,
            duration_ms: 0,
            status: 'running',
            updated_at: nowIso,
            activity_segments: []
          },
          {
            id: emp1StoppedEntry,
            project_id: projId,
            started_at: startedIso,
            ended_at: nowIso,
            duration_ms: 120_000,
            status: 'stopped',
            updated_at: nowIso,
            activity_segments: []
          }
        ]
      })

    await request(app)
      .post('/api/sync/push')
      .set('Authorization', `Bearer ${emp2Tok}`)
      .send({
        entries: [
          {
            id: emp2OpenEntry,
            project_id: `personal_${emp2Id}`,
            started_at: startedIso,
            ended_at: null,
            duration_ms: 0,
            status: 'running',
            updated_at: nowIso,
            activity_segments: []
          }
        ]
      })

    const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46])
    const ss1Id = crypto.randomUUID()

    // 3. Consent required before upload
    const noConsentRes = await request(app)
      .post(`/api/screenshots/${ss1Id}?entry_id=${emp1OpenEntry}&captured_at=${encodeURIComponent(nowIso)}`)
      .set('Authorization', `Bearer ${emp1Tok}`)
      .set('Content-Type', 'image/jpeg')
      .send(fakeJpeg)
    expect(noConsentRes.status).toBe(403)
    expect(noConsentRes.body.error).toBe('consent_required')

    // Accept consent for emp1 and emp2
    const consentRes = await request(app)
      .post('/api/screenshots/consent')
      .set('Authorization', `Bearer ${emp1Tok}`)
    expect(consentRes.status).toBe(200)
    expect(consentRes.body.accepted).toBe(true)

    await request(app).post('/api/screenshots/consent').set('Authorization', `Bearer ${emp2Tok}`)

    // 4. Upload happy path
    const uploadRes = await request(app)
      .post(`/api/screenshots/${ss1Id}?entry_id=${emp1OpenEntry}&captured_at=${encodeURIComponent(nowIso)}&width=1280&height=720`)
      .set('Authorization', `Bearer ${emp1Tok}`)
      .set('Content-Type', 'image/jpeg')
      .send(fakeJpeg)
    expect(uploadRes.status).toBe(201)
    expect(fakeStorage.objects.size).toBe(1)

    // 5. Idempotent re-upload returns 200 and does not store twice
    const reuploadRes = await request(app)
      .post(`/api/screenshots/${ss1Id}?entry_id=${emp1OpenEntry}&captured_at=${encodeURIComponent(nowIso)}`)
      .set('Authorization', `Bearer ${emp1Tok}`)
      .set('Content-Type', 'image/jpeg')
      .send(fakeJpeg)
    expect(reuploadRes.status).toBe(200)
    expect(reuploadRes.body.deduplicated).toBe(true)
    expect(fakeStorage.objects.size).toBe(1)

    // 6. Wrong owner entry rejected (403), stopped entry (409), non-JPEG (400), oversize (413)
    const wrongOwner = await request(app)
      .post(`/api/screenshots/${crypto.randomUUID()}?entry_id=${emp2OpenEntry}&captured_at=${encodeURIComponent(nowIso)}`)
      .set('Authorization', `Bearer ${emp1Tok}`)
      .set('Content-Type', 'image/jpeg')
      .send(fakeJpeg)
    expect(wrongOwner.status).toBe(403)

    const stoppedErr = await request(app)
      .post(`/api/screenshots/${crypto.randomUUID()}?entry_id=${emp1StoppedEntry}&captured_at=${encodeURIComponent(nowIso)}`)
      .set('Authorization', `Bearer ${emp1Tok}`)
      .set('Content-Type', 'image/jpeg')
      .send(fakeJpeg)
    expect(stoppedErr.status).toBe(409)
    expect(stoppedErr.body.error).toBe('entry_not_open')

    const nonJpeg = await request(app)
      .post(`/api/screenshots/${crypto.randomUUID()}?entry_id=${emp1OpenEntry}&captured_at=${encodeURIComponent(nowIso)}`)
      .set('Authorization', `Bearer ${emp1Tok}`)
      .set('Content-Type', 'image/jpeg')
      .send(Buffer.from('not-a-jpeg-image'))
    expect(nonJpeg.status).toBe(400)
    expect(nonJpeg.body.error).toBe('invalid_image')

    const oversize = await request(app)
      .post(`/api/screenshots/${crypto.randomUUID()}?entry_id=${emp1OpenEntry}&captured_at=${encodeURIComponent(nowIso)}`)
      .set('Authorization', `Bearer ${emp1Tok}`)
      .set('Content-Type', 'image/jpeg')
      .send(Buffer.alloc(512_001, 0xff))
    expect(oversize.status).toBe(413)
    expect(oversize.body.error).toBe('too_large')

    // Emp2 uploads a screenshot
    const ss2Id = crypto.randomUUID()
    const upload2 = await request(app)
      .post(`/api/screenshots/${ss2Id}?entry_id=${emp2OpenEntry}&captured_at=${encodeURIComponent(nowIso)}`)
      .set('Authorization', `Bearer ${emp2Tok}`)
      .set('Content-Type', 'image/jpeg')
      .send(fakeJpeg)
    expect(upload2.status).toBe(201)

    // 7. Scoping: manager sees emp1 only, employee sees own only, admin sees all
    const mgrList = await request(app)
      .get('/api/screenshots')
      .set('Authorization', `Bearer ${mgrTok}`)
    expect(mgrList.status).toBe(200)
    expect(mgrList.body.items.map((i: any) => i.id)).toEqual([ss1Id])

    const emp1List = await request(app)
      .get('/api/screenshots')
      .set('Authorization', `Bearer ${emp1Tok}`)
    expect(emp1List.body.items.map((i: any) => i.id)).toEqual([ss1Id])

    const adminList = await request(app)
      .get('/api/screenshots')
      .set('Authorization', `Bearer ${adminTok}`)
    expect(adminList.body.items).toHaveLength(2)

    // 8. Signed URL scope + access log
    const mgrUrlAllowed = await request(app)
      .get(`/api/screenshots/${ss1Id}/url`)
      .set('Authorization', `Bearer ${mgrTok}`)
    expect(mgrUrlAllowed.status).toBe(200)
    expect(mgrUrlAllowed.body.url).toContain('fake-storage.local/sign/')

    const mgrUrlDenied = await request(app)
      .get(`/api/screenshots/${ss2Id}/url`)
      .set('Authorization', `Bearer ${mgrTok}`)
    expect(mgrUrlDenied.status).toBe(403)

    const logRes = await pool.query(
      `SELECT action FROM screenshot_access_log WHERE screenshot_id = $1`,
      [ss1Id]
    )
    expect(logRes.rows.map((r) => r.action)).toContain('url')

    // 9. Delete: manager cannot delete emp1's screenshot; owner/admin can
    const mgrDel = await request(app)
      .delete(`/api/screenshots/${ss1Id}`)
      .set('Authorization', `Bearer ${mgrTok}`)
    expect(mgrDel.status).toBe(403)

    const ownerDel = await request(app)
      .delete(`/api/screenshots/${ss1Id}`)
      .set('Authorization', `Bearer ${emp1Tok}`)
    expect(ownerDel.status).toBe(200)
    expect(fakeStorage.objects.size).toBe(1)

    // 10. Purge removes only old rows
    await pool.query(
      `UPDATE screenshots SET captured_at = NOW() - INTERVAL '45 days' WHERE id = $1`,
      [ss2Id]
    )
    const purgeRes = await purgeExpiredScreenshots(30)
    expect(purgeRes.deletedCount).toBe(1)
    expect(fakeStorage.objects.size).toBe(0)

    // 11. Deactivation cascade removes remaining screenshots for user
    const ss3Id = crypto.randomUUID()
    await request(app)
      .post(`/api/screenshots/${ss3Id}?entry_id=${emp2OpenEntry}&captured_at=${encodeURIComponent(nowIso)}`)
      .set('Authorization', `Bearer ${emp2Tok}`)
      .set('Content-Type', 'image/jpeg')
      .send(fakeJpeg)
    expect(fakeStorage.objects.size).toBe(1)

    await request(app)
      .patch(`/api/users/${emp2Id}`)
      .set('Authorization', `Bearer ${adminTok}`)
      .send({ is_active: false })
    expect(fakeStorage.objects.size).toBe(0)

    setScreenshotStorageForTest(null)
  }, 45_000)

  it('supports on-demand screenshot requests, 10-per-user cap (including concurrency), bulk delete, download/download-all, and request expiration', async () => {
    const fakeStorage = new InMemoryScreenshotStorage()
    setScreenshotStorageForTest(fakeStorage)
    try {
      const app = createApp()
      const pool = getPool()!

      const adminRes = await pool.query<{ id: string }>(
        `INSERT INTO users (email, name, password_hash, role, must_change_password)
         VALUES ('ss-req-admin@example.com', 'SS Req Admin', $1, 'admin', false) RETURNING id`,
        [await hashPassword('ReqPass123!')]
      )
      const mgrRes = await pool.query<{ id: string }>(
        `INSERT INTO users (email, name, password_hash, role, must_change_password)
         VALUES ('ss-req-mgr@example.com', 'SS Req Mgr', $1, 'manager', false) RETURNING id`,
        [await hashPassword('ReqPass123!')]
      )
      const emp1Res = await pool.query<{ id: string }>(
        `INSERT INTO users (email, name, password_hash, role, must_change_password)
         VALUES ('ss-req-emp1@example.com', 'SS Req Emp1', $1, 'employee', false) RETURNING id`,
        [await hashPassword('ReqPass123!')]
      )
      const emp2Res = await pool.query<{ id: string }>(
        `INSERT INTO users (email, name, password_hash, role, must_change_password)
         VALUES ('ss-req-emp2@example.com', 'SS Req Emp2', $1, 'employee', false) RETURNING id`,
        [await hashPassword('ReqPass123!')]
      )
      const adminId = adminRes.rows[0].id
      const mgrId = mgrRes.rows[0].id
      const emp1Id = emp1Res.rows[0].id
      const emp2Id = emp2Res.rows[0].id

      const projId = 'proj_ss_req'
      await pool.query(`INSERT INTO projects (id, name, is_personal) VALUES ($1, 'SS Req Proj', false)`, [projId])
      await pool.query(
        `INSERT INTO project_members (project_id, user_id, role_in_project)
         VALUES ($1, $2, 'manager'), ($1, $3, 'member')`,
        [projId, mgrId, emp1Id]
      )

      const login = async (email: string): Promise<string> => {
        const res = await request(app).post('/api/auth/login').send({ email, password: 'ReqPass123!' })
        expect(res.status).toBe(200)
        return res.body.access_token as string
      }

      const adminTok = await login('ss-req-admin@example.com')
      const mgrTok = await login('ss-req-mgr@example.com')
      const emp1Tok = await login('ss-req-emp1@example.com')
      const emp2Tok = await login('ss-req-emp2@example.com')

      // Open entry for emp1
      const emp1EntryId = crypto.randomUUID()
      const nowIso = new Date().toISOString()
      await request(app)
        .post('/api/sync/push')
        .set('Authorization', `Bearer ${emp1Tok}`)
        .send({
          entries: [{
            id: emp1EntryId,
            project_id: projId,
            started_at: new Date(Date.now() - 120_000).toISOString(),
            ended_at: null,
            duration_ms: null,
            status: 'running',
            updated_at: nowIso
          }]
        })

      // 1. Manager cannot request for non-member (emp2); employee cannot request at all
      const empReq = await request(app)
        .post('/api/screenshots/requests')
        .set('Authorization', `Bearer ${emp1Tok}`)
        .send({ user_id: emp1Id })
      expect(empReq.status).toBe(403)

      const mgrNonMember = await request(app)
        .post('/api/screenshots/requests')
        .set('Authorization', `Bearer ${mgrTok}`)
        .send({ user_id: emp2Id })
      expect(mgrNonMember.status).toBe(403)

      // 2. No request when disabled or without consent
      const disabledReq = await request(app)
        .post('/api/screenshots/requests')
        .set('Authorization', `Bearer ${mgrTok}`)
        .send({ user_id: emp1Id })
      expect(disabledReq.status).toBe(403)
      expect(disabledReq.body.error).toBe('disabled')

      await request(app)
        .put(`/api/admin/users/${emp1Id}/screenshot-settings`)
        .set('Authorization', `Bearer ${adminTok}`)
        .send({ enabled: true })

      const noConsentReq = await request(app)
        .post('/api/screenshots/requests')
        .set('Authorization', `Bearer ${mgrTok}`)
        .send({ user_id: emp1Id })
      expect(noConsentReq.status).toBe(403)
      expect(noConsentReq.body.error).toBe('consent_required')

      await request(app)
        .post('/api/screenshots/consent')
        .set('Authorization', `Bearer ${emp1Tok}`)

      // 3. Manager creates request for emp1, second call deduplicates, emp1 polls pending
      const reqCreate1 = await request(app)
        .post('/api/screenshots/requests')
        .set('Authorization', `Bearer ${mgrTok}`)
        .send({ user_id: emp1Id })
      expect(reqCreate1.status).toBe(201)
      const requestId1 = reqCreate1.body.request.id as string
      expect(reqCreate1.body.request.status).toBe('pending')

      const reqCreate2 = await request(app)
        .post('/api/screenshots/requests')
        .set('Authorization', `Bearer ${adminTok}`)
        .send({ user_id: emp1Id })
      expect(reqCreate2.status).toBe(200)
      expect(reqCreate2.body.deduplicated).toBe(true)
      expect(reqCreate2.body.request.id).toBe(requestId1)

      const pendingEmp1 = await request(app)
        .get('/api/screenshots/requests/pending')
        .set('Authorization', `Bearer ${emp1Tok}`)
      expect(pendingEmp1.status).toBe(200)
      expect(pendingEmp1.body.requests.map((r: { id: string }) => r.id)).toEqual([requestId1])

      const pendingEmp2 = await request(app)
        .get('/api/screenshots/requests/pending')
        .set('Authorization', `Bearer ${emp2Tok}`)
      expect(pendingEmp2.status).toBe(200)
      expect(pendingEmp2.body.requests).toEqual([])

      // Request status polling: requester/admin allowed, non-member emp2 denied
      const statusMgr = await request(app)
        .get(`/api/screenshots/requests/${requestId1}`)
        .set('Authorization', `Bearer ${mgrTok}`)
      expect(statusMgr.status).toBe(200)
      expect(statusMgr.body.request.status).toBe('pending')

      const statusOther = await request(app)
        .get(`/api/screenshots/requests/${requestId1}`)
        .set('Authorization', `Bearer ${emp2Tok}`)
      expect(statusOther.status).toBe(403)

      // 4. Upload fulfilling requestId1
      const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46])
      const shotIds: string[] = []
      const firstShotId = crypto.randomUUID()
      shotIds.push(firstShotId)
      const up1 = await request(app)
        .post(`/api/screenshots/${firstShotId}?entry_id=${emp1EntryId}&captured_at=${encodeURIComponent(new Date(Date.now() - 10_000).toISOString())}&request_id=${requestId1}`)
        .set('Authorization', `Bearer ${emp1Tok}`)
        .set('Content-Type', 'image/jpeg')
        .send(fakeJpeg)
      expect(up1.status).toBe(201)

      const statusDone = await request(app)
        .get(`/api/screenshots/requests/${requestId1}`)
        .set('Authorization', `Bearer ${mgrTok}`)
      expect(statusDone.status).toBe(200)
      expect(statusDone.body.request.status).toBe('completed')
      expect(statusDone.body.request.screenshot_id).toBe(firstShotId)

      // 5. Upload 7 more screenshots (total 8), then create pending request, then upload 9th, then 2 concurrent uploads at 9/10
      for (let i = 0; i < 7; i += 1) {
        const sid = crypto.randomUUID()
        shotIds.push(sid)
        const r = await request(app)
          .post(`/api/screenshots/${sid}?entry_id=${emp1EntryId}&captured_at=${encodeURIComponent(new Date(Date.now() - (9 - i) * 1000).toISOString())}`)
          .set('Authorization', `Bearer ${emp1Tok}`)
          .set('Content-Type', 'image/jpeg')
          .send(fakeJpeg)
        expect(r.status).toBe(201)
      }

      // Create pending request while at 8/10
      const reqCapRes = await request(app)
        .post('/api/screenshots/requests')
        .set('Authorization', `Bearer ${adminTok}`)
        .send({ user_id: emp1Id })
      expect(reqCapRes.status).toBe(201)
      const reqCapId = reqCapRes.body.request.id as string

      // Upload 9th screenshot
      const ninthId = crypto.randomUUID()
      shotIds.push(ninthId)
      const up9 = await request(app)
        .post(`/api/screenshots/${ninthId}?entry_id=${emp1EntryId}&captured_at=${encodeURIComponent(new Date().toISOString())}`)
        .set('Authorization', `Bearer ${emp1Tok}`)
        .set('Content-Type', 'image/jpeg')
        .send(fakeJpeg)
      expect(up9.status).toBe(201)

      // At 9/10: fire two concurrent uploads; only one can succeed, the other gets 409 LIMIT_REACHED
      const concIdA = crypto.randomUUID()
      const concIdB = crypto.randomUUID()
      const [concResA, concResB] = await Promise.all([
        request(app)
          .post(`/api/screenshots/${concIdA}?entry_id=${emp1EntryId}&captured_at=${encodeURIComponent(new Date().toISOString())}`)
          .set('Authorization', `Bearer ${emp1Tok}`)
          .set('Content-Type', 'image/jpeg')
          .send(fakeJpeg),
        request(app)
          .post(`/api/screenshots/${concIdB}?entry_id=${emp1EntryId}&captured_at=${encodeURIComponent(new Date().toISOString())}`)
          .set('Authorization', `Bearer ${emp1Tok}`)
          .set('Content-Type', 'image/jpeg')
          .send(fakeJpeg)
      ])
      const statuses = [concResA.status, concResB.status].sort((a, b) => a - b)
      expect(statuses).toEqual([201, 409])
      const rejected = concResA.status === 409 ? concResA : concResB
      expect(rejected.body.code).toBe('LIMIT_REACHED')
      expect(rejected.body.count).toBe(10)
      expect(rejected.body.max).toBe(10)
      expect(fakeStorage.objects.size).toBe(10)
      const winnerId = concResA.status === 201 ? concIdA : concIdB
      shotIds.push(winnerId)

      // Now at 10/10, fulfilling reqCapId fails with LIMIT_REACHED and marks request failed
      const reqFailUpload = await request(app)
        .post(`/api/screenshots/${crypto.randomUUID()}?entry_id=${emp1EntryId}&captured_at=${encodeURIComponent(new Date().toISOString())}&request_id=${reqCapId}`)
        .set('Authorization', `Bearer ${emp1Tok}`)
        .set('Content-Type', 'image/jpeg')
        .send(fakeJpeg)
      expect(reqFailUpload.status).toBe(409)
      expect(reqFailUpload.body.code).toBe('LIMIT_REACHED')
      expect(fakeStorage.objects.size).toBe(10)

      const failedReqStatus = await request(app)
        .get(`/api/screenshots/requests/${reqCapId}`)
        .set('Authorization', `Bearer ${adminTok}`)
      expect(failedReqStatus.status).toBe(200)
      expect(failedReqStatus.body.request.status).toBe('failed')
      expect(failedReqStatus.body.request.failure_reason).toBe('LIMIT_REACHED')

      // 6. Download and download-all are role-scoped and logged
      const dlMgr = await request(app)
        .get(`/api/screenshots/${firstShotId}/download`)
        .set('Authorization', `Bearer ${mgrTok}`)
      expect(dlMgr.status).toBe(200)
      expect(dlMgr.body.filename).toMatch(/^ss-req-emp1_\d{4}-\d{2}-\d{2}_\d{2}-\d{2}\.jpg$/)
      expect(dlMgr.body.url).toContain('download=')

      const dlOther = await request(app)
        .get(`/api/screenshots/${firstShotId}/download`)
        .set('Authorization', `Bearer ${emp2Tok}`)
      expect(dlOther.status).toBe(403)

      const dlAllMgr = await request(app)
        .get(`/api/screenshots/download-all?user_id=${emp1Id}`)
        .set('Authorization', `Bearer ${mgrTok}`)
      expect(dlAllMgr.status).toBe(200)
      expect(dlAllMgr.body.items).toHaveLength(10)
      expect(dlAllMgr.body.items[0].signed_url).toContain('download=')

      const dlAllEmp2 = await request(app)
        .get(`/api/screenshots/download-all?user_id=${emp1Id}`)
        .set('Authorization', `Bearer ${emp2Tok}`)
      expect(dlAllEmp2.status).toBe(403)

      // 7. Single delete frees cap; bulk delete (ids and oldest) respects permissions and audits
      const delOne = await request(app)
        .delete(`/api/screenshots/${firstShotId}`)
        .set('Authorization', `Bearer ${emp1Tok}`)
      expect(delOne.status).toBe(200)
      expect(fakeStorage.objects.size).toBe(9)

      const upAfterDelete = await request(app)
        .post(`/api/screenshots/${crypto.randomUUID()}?entry_id=${emp1EntryId}&captured_at=${encodeURIComponent(new Date().toISOString())}`)
        .set('Authorization', `Bearer ${emp1Tok}`)
        .set('Content-Type', 'image/jpeg')
        .send(fakeJpeg)
      expect(upAfterDelete.status).toBe(201)
      expect(fakeStorage.objects.size).toBe(10)

      const mgrBulkDel = await request(app)
        .delete(`/api/screenshots?user_id=${emp1Id}&oldest=2`)
        .set('Authorization', `Bearer ${mgrTok}`)
      expect(mgrBulkDel.status).toBe(403)

      const bulkOldest = await request(app)
        .delete(`/api/screenshots?user_id=${emp1Id}&oldest=2`)
        .set('Authorization', `Bearer ${adminTok}`)
      expect(bulkOldest.status).toBe(200)
      expect(bulkOldest.body.deleted_count).toBe(2)
      expect(fakeStorage.objects.size).toBe(8)

      const bulkByIds = await request(app)
        .delete(`/api/screenshots?user_id=${emp1Id}&ids=${ninthId},${winnerId}`)
        .set('Authorization', `Bearer ${emp1Tok}`)
      expect(bulkByIds.status).toBe(200)
      expect(bulkByIds.body.deleted_count).toBe(2)
      expect(fakeStorage.objects.size).toBe(6)

      // 8. Expired request transitions to 'expired' on read
      const expReqRes = await request(app)
        .post('/api/screenshots/requests')
        .set('Authorization', `Bearer ${adminTok}`)
        .send({ user_id: emp1Id })
      expect(expReqRes.status).toBe(201)
      const expReqId = expReqRes.body.request.id as string

      await pool.query(
        `UPDATE screenshot_requests SET expires_at = NOW() - INTERVAL '10 seconds' WHERE id = $1`,
        [expReqId]
      )
      const pendingAfterExp = await request(app)
        .get('/api/screenshots/requests/pending')
        .set('Authorization', `Bearer ${emp1Tok}`)
      expect(pendingAfterExp.status).toBe(200)
      expect(pendingAfterExp.body.requests).toEqual([])

      const expStatus = await request(app)
        .get(`/api/screenshots/requests/${expReqId}`)
        .set('Authorization', `Bearer ${adminTok}`)
      expect(expStatus.status).toBe(200)
      expect(expStatus.body.request.status).toBe('expired')

      // Audit actions recorded
      const auditRes = await pool.query<{ action: string }>(
        `SELECT DISTINCT action FROM screenshot_access_log WHERE viewer_user_id IN ($1, $2, $3)`,
        [adminId, mgrId, emp1Id]
      )
      const actions = new Set(auditRes.rows.map((r) => r.action))
      expect(actions.has('request')).toBe(true)
      expect(actions.has('download')).toBe(true)
      expect(actions.has('download_all')).toBe(true)
      expect(actions.has('delete')).toBe(true)
    } finally {
      setScreenshotStorageForTest(null)
    }
  }, 45_000)

  it('includes open-entry input buckets, avoids double counting on stop, respects manager scoping, and supports IANA tz (+05:30)', async () => {
    const app = createApp()
    const pool = getPool()!
    const adminEmail = `open-inputs-admin-${Date.now()}@example.com`
    const adminPassword = 'TempPassword123!'
    const adminHash = await hashPassword(adminPassword)
    await pool.query(
      `INSERT INTO users (email, name, password_hash, role, must_change_password)
       VALUES ($1, 'Reports Admin', $2, 'admin', false)`,
      [adminEmail, adminHash]
    )

    const adminLogin = await request(app)
      .post('/api/auth/login')
      .send({
        email: adminEmail,
        password: adminPassword,
        device: { name: 'Reports Admin PC', platform: 'win32' }
      })
    expect(adminLogin.status).toBe(200)
    const adminTok = adminLogin.body.access_token

    const empRes = await request(app)
      .post('/api/users')
      .set('Authorization', `Bearer ${adminTok}`)
      .send({
        email: `open-inputs-emp-${Date.now()}@example.com`,
        name: 'Open Inputs Emp',
        role: 'employee',
        temporary_password: 'TempPassword123!'
      })
    expect(empRes.status).toBe(201)
    const empId = empRes.body.user.id

    const otherEmpRes = await request(app)
      .post('/api/users')
      .set('Authorization', `Bearer ${adminTok}`)
      .send({
        email: `open-inputs-other-${Date.now()}@example.com`,
        name: 'Other Scoped Emp',
        role: 'employee',
        temporary_password: 'TempPassword123!'
      })
    expect(otherEmpRes.status).toBe(201)
    const otherEmpId = otherEmpRes.body.user.id

    const mgrRes = await request(app)
      .post('/api/users')
      .set('Authorization', `Bearer ${adminTok}`)
      .send({
        email: `open-inputs-mgr-${Date.now()}@example.com`,
        name: 'Scoped Manager',
        role: 'manager',
        temporary_password: 'TempPassword123!'
      })
    expect(mgrRes.status).toBe(201)
    const mgrId = mgrRes.body.user.id

    // Clear must_change_password for test logins
    await pool.query('UPDATE users SET must_change_password = false WHERE id = ANY($1::uuid[])', [
      [empId, otherEmpId, mgrId]
    ])

    const [empLogin, otherLogin, mgrLogin] = await Promise.all([
      request(app)
        .post('/api/auth/login')
        .send({
          email: empRes.body.user.email,
          password: 'TempPassword123!',
          device: { name: 'Emp PC' }
        }),
      request(app)
        .post('/api/auth/login')
        .send({
          email: otherEmpRes.body.user.email,
          password: 'TempPassword123!',
          device: { name: 'Other PC' }
        }),
      request(app)
        .post('/api/auth/login')
        .send({
          email: mgrRes.body.user.email,
          password: 'TempPassword123!',
          device: { name: 'Mgr PC' }
        })
    ])

    const empTok = empLogin.body.access_token
    const otherTok = otherLogin.body.access_token
    const mgrTok = mgrLogin.body.access_token

    const projRes = await request(app)
      .post('/api/projects')
      .set('Authorization', `Bearer ${adminTok}`)
      .send({ name: `Managed Report Proj ${Date.now()}` })
    expect(projRes.status).toBe(201)
    const managedProjId = projRes.body.project.id

    await request(app)
      .post(`/api/projects/${managedProjId}/members`)
      .set('Authorization', `Bearer ${adminTok}`)
      .send({ user_id: mgrId, role_in_project: 'manager' })
    await request(app)
      .post(`/api/projects/${managedProjId}/members`)
      .set('Authorization', `Bearer ${adminTok}`)
      .send({ user_id: empId, role_in_project: 'member' })

    // (a) Open entry started before today's UTC start (overlap rule) with input buckets
    const openEntryId = crypto.randomUUID()
    const bucket1Id = crypto.randomUUID()
    const bucket1Start = new Date().toISOString()
    const yesterdayIso = new Date(Date.now() - 25 * 3600_000).toISOString()
    const todayIso = new Date().toISOString().slice(0, 10)

    const pushOpen = await request(app)
      .post('/api/sync/push')
      .set('Authorization', `Bearer ${empTok}`)
      .send({
        entries: [
          {
            id: openEntryId,
            project_id: managedProjId,
            started_at: yesterdayIso,
            ended_at: null,
            duration_ms: 0,
            status: 'running',
            updated_at: bucket1Start,
            activity_segments: []
          }
        ],
        input_buckets: [
          {
            id: bucket1Id,
            entry_id: openEntryId,
            bucket_start: bucket1Start,
            key_count: 42,
            click_count: 15,
            mouse_active_seconds: 20
          }
        ]
      })
    expect(pushOpen.status).toBe(200)

    // Unmanaged entry for otherEmpId (should NOT appear in manager's report)
    const otherEntryId = crypto.randomUUID()
    await request(app)
      .post('/api/sync/push')
      .set('Authorization', `Bearer ${otherTok}`)
      .send({
        entries: [
          {
            id: otherEntryId,
            project_id: `personal_${otherEmpId}`,
            started_at: new Date().toISOString(),
            ended_at: null,
            duration_ms: 0,
            status: 'running',
            updated_at: new Date().toISOString(),
            activity_segments: []
          }
        ],
        input_buckets: [
          {
            id: crypto.randomUUID(),
            entry_id: otherEntryId,
            bucket_start: new Date().toISOString(),
            key_count: 99,
            click_count: 88,
            mouse_active_seconds: 77
          }
        ]
      })

    const byUserOpen = await request(app)
      .get(`/api/reports/by-user?from=${todayIso}&to=${todayIso}&user_id=${empId}`)
      .set('Authorization', `Bearer ${adminTok}`)
    expect(byUserOpen.status).toBe(200)
    expect(byUserOpen.body.items).toHaveLength(1)
    expect(byUserOpen.body.items[0].entry_count).toBe(0)
    expect(byUserOpen.body.items[0].total_duration_ms).toBe(0)
    expect(byUserOpen.body.items[0].input_totals).toEqual({
      key_count: 42,
      click_count: 15,
      mouse_active_seconds: 20
    })

    const summaryOpen = await request(app)
      .get(`/api/reports/summary?from=${todayIso}&to=${todayIso}&user_id=${empId}`)
      .set('Authorization', `Bearer ${adminTok}`)
    expect(summaryOpen.status).toBe(200)
    expect(summaryOpen.body.totals.entry_count).toBe(0)
    expect(summaryOpen.body.totals.total_duration_ms).toBe(0)
    expect(summaryOpen.body.totals.input_totals).toEqual({
      key_count: 42,
      click_count: 15,
      mouse_active_seconds: 20
    })

    // (b) & (c) Stop the open entry and re-push same bucket + verify no double counting
    const stoppedEndIso = new Date().toISOString()
    const from2DaysAgo = new Date(Date.now() - 48 * 3600_000).toISOString().slice(0, 10)
    await request(app)
      .post('/api/sync/push')
      .set('Authorization', `Bearer ${empTok}`)
      .send({
        entries: [
          {
            id: openEntryId,
            project_id: managedProjId,
            started_at: yesterdayIso,
            ended_at: stoppedEndIso,
            duration_ms: 60_000,
            status: 'stopped',
            updated_at: stoppedEndIso,
            activity_segments: []
          }
        ],
        input_buckets: [
          {
            id: bucket1Id,
            entry_id: openEntryId,
            bucket_start: bucket1Start,
            key_count: 42,
            click_count: 15,
            mouse_active_seconds: 20
          }
        ]
      })

    const byUserClosed = await request(app)
      .get(`/api/reports/by-user?from=${from2DaysAgo}&to=${todayIso}&user_id=${empId}`)
      .set('Authorization', `Bearer ${adminTok}`)
    expect(byUserClosed.status).toBe(200)
    expect(byUserClosed.body.items[0].entry_count).toBe(1)
    expect(byUserClosed.body.items[0].total_duration_ms).toBe(60_000)
    expect(byUserClosed.body.items[0].input_totals).toEqual({
      key_count: 42,
      click_count: 15,
      mouse_active_seconds: 20
    })

    // (d) Manager scoping unchanged (sees empId on managedProjId, not otherEmpId)
    const mgrByUser = await request(app)
      .get(`/api/reports/by-user?from=${from2DaysAgo}&to=${todayIso}`)
      .set('Authorization', `Bearer ${mgrTok}`)
    expect(mgrByUser.status).toBe(200)
    const mgrUserIds = mgrByUser.body.items.map((i: any) => i.user_id)
    expect(mgrUserIds).toContain(empId)
    expect(mgrUserIds).not.toContain(otherEmpId)

    // (e) +05:30 timezone test: entry at 2026-11-29T19:30:00.000Z is 2026-11-30 01:00 IST
    const istEntryId = crypto.randomUUID()
    await request(app)
      .post('/api/sync/push')
      .set('Authorization', `Bearer ${empTok}`)
      .send({
        entries: [
          {
            id: istEntryId,
            project_id: managedProjId,
            started_at: '2026-11-29T19:30:00.000Z',
            ended_at: '2026-11-29T19:45:00.000Z',
            duration_ms: 900_000,
            status: 'stopped',
            updated_at: '2026-11-29T19:45:00.000Z',
            activity_segments: []
          }
        ]
      })

    const istRes = await request(app)
      .get(`/api/reports/by-user?from=2026-11-30&to=2026-11-30&tz=Asia%2FKolkata&user_id=${empId}`)
      .set('Authorization', `Bearer ${adminTok}`)
    expect(istRes.status).toBe(200)
    expect(istRes.body.items).toHaveLength(1)
    expect(istRes.body.items[0].total_duration_ms).toBe(900_000)

    const utcRes = await request(app)
      .get(`/api/reports/by-user?from=2026-11-30&to=2026-11-30&tz=UTC&user_id=${empId}`)
      .set('Authorization', `Bearer ${adminTok}`)
    expect(utcRes.status).toBe(200)
    expect(utcRes.body.items).toHaveLength(0)
  }, 30_000)
})
