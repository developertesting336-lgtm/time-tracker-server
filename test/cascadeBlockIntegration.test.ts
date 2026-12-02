// Real-Postgres integration tests for Step 1: additive stats & cascade blocking (migration v9).
// Guarded by TEST_DATABASE_URL + ALLOW_TEST_DB_WIPE=yes + TEST_DB_HOST_ALLOWLIST + distinct DB identity.

import dotenv from 'dotenv'
import fs from 'fs'
import path from 'path'
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import request from 'supertest'
import { createApp } from '../src/app.js'
import { createUser, getPool, initDb, isUsingMemoryFallback } from '../src/db.js'
import { hashPassword } from '../src/services/authService.js'
import * as auditService from '../src/services/auditService.js'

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
  if (!rawUrl) throw new Error('Aborting: TEST_DATABASE_URL is not set in .env.test')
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

describe('Step 1 Cascade Blocking & Stats Postgres integration tests', () => {
  const password = 'CascadeTestPassword123!'
  const createdUserIds: string[] = []
  let superToken = ''
  let adminAId = ''
  let adminBId = ''
  let empActive1Id = ''
  let empActive2Id = ''
  let empAlreadyBlockedId = ''
  let mgrActiveId = ''

  beforeAll(async () => {
    process.env.DATABASE_URL = assertSafeTestDb()
    process.env.JWT_SECRET =
      process.env.JWT_SECRET || 'cascade-test-jwt-secret-must-be-at-least-32-chars'
    process.env.ENABLE_SUPER_ADMIN = 'true'

    await initDb()
    if (isUsingMemoryFallback() || !getPool()) {
      throw new Error('PostgreSQL test database is required')
    }

    const pwHash = await hashPassword(password)
    const suffix = Date.now()

    const sa = await createUser({
      email: `sa-cas-${suffix}@example.com`,
      name: 'Super Cas',
      passwordHash: pwHash,
      role: 'super_admin',
      mustChangePassword: false
    })
    createdUserIds.push(sa.id)

    const admA = await createUser({
      email: `adma-cas-${suffix}@example.com`,
      name: 'Admin A',
      passwordHash: pwHash,
      role: 'admin',
      mustChangePassword: false
    })
    adminAId = admA.id
    createdUserIds.push(admA.id)

    const admB = await createUser({
      email: `admb-cas-${suffix}@example.com`,
      name: 'Admin B',
      passwordHash: pwHash,
      role: 'admin',
      mustChangePassword: false
    })
    adminBId = admB.id
    createdUserIds.push(admB.id)

    const e1 = await createUser({
      email: `e1-cas-${suffix}@example.com`,
      name: 'Emp Active 1',
      passwordHash: pwHash,
      role: 'employee',
      mustChangePassword: false,
      adminId: adminAId
    })
    empActive1Id = e1.id
    createdUserIds.push(e1.id)

    const e2 = await createUser({
      email: `e2-cas-${suffix}@example.com`,
      name: 'Emp Active 2',
      passwordHash: pwHash,
      role: 'employee',
      mustChangePassword: false,
      adminId: adminAId
    })
    empActive2Id = e2.id
    createdUserIds.push(e2.id)

    const eBlk = await createUser({
      email: `eblk-cas-${suffix}@example.com`,
      name: 'Emp Already Blocked',
      passwordHash: pwHash,
      role: 'employee',
      mustChangePassword: false,
      adminId: adminAId
    })
    empAlreadyBlockedId = eBlk.id
    createdUserIds.push(eBlk.id)

    const mgr = await createUser({
      email: `mgr-cas-${suffix}@example.com`,
      name: 'Mgr Active',
      passwordHash: pwHash,
      role: 'manager',
      mustChangePassword: false,
      adminId: adminAId
    })
    mgrActiveId = mgr.id
    createdUserIds.push(mgr.id)

    const pool = getPool()!
    await pool.query(
      `UPDATE users SET status = 'blocked', blocked_at = NOW(), blocked_by = $2, cascade_blocked_by = NULL WHERE id = $1`,
      [empAlreadyBlockedId, sa.id]
    )

    // Stopped entry (120s) + input_bucket for empActive1
    const stoppedId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1'
    // Live running entry (started 30s ago, updated now, accumulated 10s -> >= 40s) for empActive2
    const liveId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2'
    // Stale running entry (updated 5 minutes ago -> ignored -> 0ms) for mgrActive
    const staleId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3'

    await pool.query(
      `INSERT INTO time_entries (id, user_id, started_at, ended_at, duration_ms, status, updated_at)
       VALUES ($1, $2, NOW() - INTERVAL '1 hour', NOW(), 120000, 'stopped', NOW())
       ON CONFLICT (id) DO NOTHING`,
      [stoppedId, empActive1Id]
    )
    await pool.query(
      `INSERT INTO input_buckets (entry_id, bucket_start, user_id, key_count, click_count, mouse_active_seconds)
       VALUES ($1, NOW(), $2, 42, 17, 10)
       ON CONFLICT (entry_id, bucket_start) DO NOTHING`,
      [stoppedId, empActive1Id]
    )
    await pool.query(
      `INSERT INTO time_entries (id, user_id, started_at, ended_at, duration_ms, accumulated_ms, status, updated_at)
       VALUES ($1, $2, NOW() - INTERVAL '30 seconds', NULL, 0, 10000, 'running', NOW())
       ON CONFLICT (id) DO NOTHING`,
      [liveId, empActive2Id]
    )
    await pool.query(
      `INSERT INTO time_entries (id, user_id, started_at, ended_at, duration_ms, accumulated_ms, status, updated_at)
       VALUES ($1, $2, NOW() - INTERVAL '10 minutes', NULL, 0, 50000, 'running', NOW() - INTERVAL '5 minutes')
       ON CONFLICT (id) DO NOTHING`,
      [staleId, mgrActiveId]
    )

    const app = createApp()
    const loginRes = await request(app)
      .post('/api/auth/login')
      .send({
        email: sa.email,
        password,
        device: { name: 'cas-dev', platform: 'win32', hostname: 'cas-host' }
      })
    expect(loginRes.status).toBe(200)
    superToken = loginRes.body.access_token
  })

  afterAll(async () => {
    const pool = getPool()
    if (pool && createdUserIds.length > 0) {
      await pool.query(`DELETE FROM time_entries WHERE user_id = ANY($1::uuid[])`, [createdUserIds])
      await pool.query(
        `DELETE FROM audit_logs WHERE actor_id = ANY($1::uuid[]) OR target_id = ANY($2::text[])`,
        [createdUserIds, createdUserIds]
      )
      await pool.query(`DELETE FROM users WHERE id = ANY($1::uuid[])`, [createdUserIds])
    }
    await pool?.end()
  })

  it('returns additive dashboard, user, and admin stats with tz validation', async () => {
    const app = createApp()
    const dash = await request(app)
      .get('/api/super-admin/dashboard')
      .set('Authorization', `Bearer ${superToken}`)
    expect(dash.status).toBe(200)
    expect(dash.body.total_admins).toBeGreaterThanOrEqual(2)
    expect(dash.body.blocked_admins).toBeGreaterThanOrEqual(0)
    expect(dash.body.total_employees).toBeGreaterThanOrEqual(4)
    expect(dash.body.live_sessions).toBeGreaterThanOrEqual(1)

    const badTz = await request(app)
      .get('/api/super-admin/users?tz=Not/AZone')
      .set('Authorization', `Bearer ${superToken}`)
    expect(badTz.status).toBe(400)

    const usersRes = await request(app)
      .get('/api/super-admin/users?tz=Asia/Kolkata&limit=100')
      .set('Authorization', `Bearer ${superToken}`)
    expect(usersRes.status).toBe(200)
    const e1 = usersRes.body.items.find((u: any) => u.id === empActive1Id)
    expect(e1.admin_name).toBe('Admin A')
    expect(e1.total_duration_ms).toBe(120000)
    expect(e1.today_duration_ms).toBe(120000)
    expect(e1.total_keys).toBe(42)
    expect(e1.total_clicks).toBe(17)
    expect(e1.password_hash).toBeUndefined()
  }, 20_000)

  it('includes live running entries within 2 minutes in Today Time and Total Time and ignores stale running entries', async () => {
    const app = createApp()
    const usersRes = await request(app)
      .get('/api/super-admin/users?tz=Asia/Kolkata&limit=100')
      .set('Authorization', `Bearer ${superToken}`)
    expect(usersRes.status).toBe(200)

    const e2 = usersRes.body.items.find((u: any) => u.id === empActive2Id)
    expect(e2.today_duration_ms).toBeGreaterThanOrEqual(35000)
    expect(e2.total_duration_ms).toBeGreaterThanOrEqual(35000)

    const mgr = usersRes.body.items.find((u: any) => u.id === mgrActiveId)
    expect(mgr.today_duration_ms).toBe(0)
    expect(mgr.total_duration_ms).toBe(0)

    const adminsRes = await request(app)
      .get('/api/admins')
      .set('Authorization', `Bearer ${superToken}`)
    expect(adminsRes.status).toBe(200)
    const admA = adminsRes.body.admins.find((a: any) => a.id === adminAId)
    expect(admA.assigned_users_count).toBe(4)
    expect(admA.total_duration_ms).toBeGreaterThanOrEqual(155000)
  }, 20_000)

  it('rolls back cascade block on forced failure', async () => {
    const app = createApp()
    const pool = getPool()!

    const spy = vi
      .spyOn(auditService, 'recordAuditLog')
      .mockRejectedValueOnce(new Error('forced cascade audit failure'))
    const failRes = await request(app)
      .post(`/api/super-admin/users/${adminAId}/block`)
      .set('Authorization', `Bearer ${superToken}`)
      .send({ reason: 'test rollback' })
    spy.mockRestore()
    expect(failRes.status).toBe(500)

    const afterFail = await pool.query<{ id: string; status: string; cascade_blocked_by: string | null }>(
      `SELECT id, status, cascade_blocked_by FROM users WHERE id = ANY($1::uuid[])`,
      [[adminAId, empActive1Id, empActive2Id, mgrActiveId]]
    )
    for (const r of afterFail.rows) {
      expect(r.status).toBe('active')
      expect(r.cascade_blocked_by).toBeNull()
    }
  })

  it('handles concurrent block of the same admin and cascade blocks only active assigned users', async () => {
    const app = createApp()
    const pool = getPool()!

    const [b1, b2] = await Promise.all([
      request(app)
        .post(`/api/super-admin/users/${adminAId}/block`)
        .set('Authorization', `Bearer ${superToken}`)
        .send({ reason: 'cascade test' }),
      request(app)
        .post(`/api/super-admin/users/${adminAId}/block`)
        .set('Authorization', `Bearer ${superToken}`)
        .send({ reason: 'cascade test' })
    ])
    expect(b1.status).toBe(200)
    expect(b2.status).toBe(200)
    const counts = [b1.body.user.cascade_blocked_count, b2.body.user.cascade_blocked_count].sort()
    expect(counts).toEqual([0, 3])

    const postBlockRows = await pool.query<{
      id: string
      status: string
      cascade_blocked_by: string | null
    }>(`SELECT id, status, cascade_blocked_by FROM users WHERE id = ANY($1::uuid[])`, [
      [adminAId, empActive1Id, empActive2Id, mgrActiveId, empAlreadyBlockedId]
    ])
    const byId = new Map(postBlockRows.rows.map((r) => [r.id, r]))
    expect(byId.get(adminAId)?.status).toBe('blocked')
    expect(byId.get(adminAId)?.cascade_blocked_by).toBeNull()
    expect(byId.get(empActive1Id)?.cascade_blocked_by).toBe(adminAId)
    expect(byId.get(empActive2Id)?.cascade_blocked_by).toBe(adminAId)
    expect(byId.get(mgrActiveId)?.cascade_blocked_by).toBe(adminAId)
    expect(byId.get(empAlreadyBlockedId)?.status).toBe('blocked')
    expect(byId.get(empAlreadyBlockedId)?.cascade_blocked_by).toBeNull()
  })

  it('clears cascade_blocked_by on manual override', async () => {
    const app = createApp()
    const manualBlk = await request(app)
      .post(`/api/super-admin/users/${empActive1Id}/block`)
      .set('Authorization', `Bearer ${superToken}`)
      .send({})
    expect(manualBlk.status).toBe(200)
    expect(manualBlk.body.user.cascade_blocked_by).toBeNull()
  })

  it('clears cascade_blocked_by on reassignment while keeping individual block', async () => {
    const app = createApp()
    const reassignRes = await request(app)
      .patch(`/api/super-admin/users/${empActive2Id}`)
      .set('Authorization', `Bearer ${superToken}`)
      .send({ admin_id: adminBId })
    expect(reassignRes.status).toBe(200)
    expect(reassignRes.body.user.status).toBe('blocked')
    expect(reassignRes.body.user.cascade_blocked_by).toBeNull()
  })

  it('selectively unblocks only cascade-blocked users when unblocking admin', async () => {
    const app = createApp()
    const pool = getPool()!

    const unblockRes = await request(app)
      .post(`/api/super-admin/users/${adminAId}/unblock`)
      .set('Authorization', `Bearer ${superToken}`)
      .send({})
    expect(unblockRes.status).toBe(200)
    expect(unblockRes.body.user.status).toBe('active')
    expect(unblockRes.body.user.cascade_unblocked_count).toBe(1)

    const postUnblockRows = await pool.query<{
      id: string
      status: string
      cascade_blocked_by: string | null
    }>(`SELECT id, status, cascade_blocked_by FROM users WHERE id = ANY($1::uuid[])`, [
      [adminAId, empActive1Id, empActive2Id, mgrActiveId, empAlreadyBlockedId]
    ])
    const afterById = new Map(postUnblockRows.rows.map((r) => [r.id, r]))
    expect(afterById.get(adminAId)?.status).toBe('active')
    expect(afterById.get(mgrActiveId)?.status).toBe('active')
    expect(afterById.get(mgrActiveId)?.cascade_blocked_by).toBeNull()
    expect(afterById.get(empActive1Id)?.status).toBe('blocked')
    expect(afterById.get(empActive2Id)?.status).toBe('blocked')
    expect(afterById.get(empAlreadyBlockedId)?.status).toBe('blocked')
  })
})
