import dotenv from 'dotenv'
dotenv.config({ path: '.env.test' })
if (process.env.TEST_DATABASE_URL) {
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL
}
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-admin-users-list'
process.env.ENABLE_SUPER_ADMIN = 'true'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import request from 'supertest'
import { createApp } from '../src/app.js'
import { createUser, getPool, initDb } from '../src/db.js'
import { hashPassword } from '../src/services/authService.js'

const hasTestDb = Boolean(process.env.TEST_DATABASE_URL)

describe.skipIf(!hasTestDb)('GET /api/admins/users server-side list integration tests', () => {
  const createdUserIds: string[] = []
  const password = 'AdminListTestPassword123!'
  let superAdminToken = ''
  let adminToken = ''
  let managerToken = ''
  let userToken = ''
  let superAdminEmail = ''
  let superAdminName = ''
  let prefix = ''

  async function login(email: string): Promise<string> {
    const app = createApp()
    const res = await request(app)
      .post('/api/auth/login')
      .send({
        email,
        password,
        device: { name: 'admin-list-test-dev', platform: 'win32', hostname: 'test-host' }
      })
    expect(res.status).toBe(200)
    return res.body.access_token as string
  }

  beforeAll(async () => {
    await initDb()
    const pool = getPool()!
    const hash = await hashPassword(password)
    const suffix = Date.now()
    prefix = `admlist-${suffix}`

    superAdminEmail = `${prefix}-sa-unique@example.com`
    superAdminName = `RootUnique_${suffix}`
    const sa = await createUser({
      email: superAdminEmail,
      name: superAdminName,
      passwordHash: hash,
      role: 'super_admin',
      mustChangePassword: false
    })
    createdUserIds.push(sa.id)

    const adm = await createUser({
      email: `${prefix}-adm@example.com`,
      name: `${prefix} Admin`,
      passwordHash: hash,
      role: 'admin',
      mustChangePassword: false
    })
    createdUserIds.push(adm.id)

    const mgr = await createUser({
      email: `${prefix}-mgr@example.com`,
      name: `${prefix} Manager`,
      passwordHash: hash,
      role: 'manager',
      mustChangePassword: false
    })
    createdUserIds.push(mgr.id)

    const usr1 = await createUser({
      email: `${prefix}-u1_literal@example.com`,
      name: `${prefix} User 100%_Match`,
      passwordHash: hash,
      role: 'user',
      mustChangePassword: false
    })
    createdUserIds.push(usr1.id)

    const usr2 = await createUser({
      email: `${prefix}-u2@example.com`,
      name: `${prefix} User Two`,
      passwordHash: hash,
      role: 'user',
      mustChangePassword: false
    })
    createdUserIds.push(usr2.id)

    const usrBlocked = await createUser({
      email: `${prefix}-u3@example.com`,
      name: `${prefix} Blocked User`,
      passwordHash: hash,
      role: 'user',
      mustChangePassword: false
    })
    createdUserIds.push(usrBlocked.id)
    await pool.query(`UPDATE users SET status = 'blocked', blocked_at = NOW() WHERE id = $1`, [
      usrBlocked.id
    ])

    // Seed one time_entry + input_bucket for usr1 to verify stats join
    const entryRes = await pool.query<{ id: string }>(
      `INSERT INTO time_entries (id, user_id, started_at, ended_at, duration_ms, status)
       VALUES (gen_random_uuid(), $1, NOW() - INTERVAL '1 hour', NOW(), 3600000, 'stopped')
       RETURNING id`,
      [usr1.id]
    )
    await pool.query(
      `INSERT INTO input_buckets (entry_id, user_id, bucket_start, click_count, key_count, mouse_active_seconds)
       VALUES ($1, $2, NOW() - INTERVAL '30 minutes', 42, 128, 300)`,
      [entryRes.rows[0].id, usr1.id]
    )

    superAdminToken = await login(superAdminEmail)
    adminToken = await login(adm.email)
    managerToken = await login(mgr.email)
    userToken = await login(usr1.email)
  }, 30_000)

  afterAll(async () => {
    const pool = getPool()
    if (!pool || createdUserIds.length === 0) return
    await pool.query(`DELETE FROM input_buckets WHERE user_id = ANY($1::uuid[])`, [createdUserIds])
    await pool.query(`DELETE FROM time_entries WHERE user_id = ANY($1::uuid[])`, [createdUserIds])
    await pool.query(`DELETE FROM refresh_tokens WHERE user_id = ANY($1::uuid[])`, [createdUserIds])
    await pool.query(`DELETE FROM devices WHERE user_id = ANY($1::uuid[])`, [createdUserIds])
    await pool.query(`DELETE FROM users WHERE id = ANY($1::uuid[])`, [createdUserIds])
  })

  it('enforces role gates: manager/user get 403 on /api/admins/users, and admin gets 403 on other /api/admins routes', async () => {
    const app = createApp()

    const mgrRes = await request(app)
      .get('/api/admins/users')
      .set('Authorization', `Bearer ${managerToken}`)
    expect(mgrRes.status).toBe(403)

    const usrRes = await request(app)
      .get('/api/admins/users')
      .set('Authorization', `Bearer ${userToken}`)
    expect(usrRes.status).toBe(403)

    const otherAdminRoute = await request(app)
      .get('/api/admins')
      .set('Authorization', `Bearer ${adminToken}`)
    expect(otherAdminRoute.status).toBe(403)
  })

  it('always excludes super_admin even when searched or queried by role, and never leaks password_hash', async () => {
    const app = createApp()

    const roleSa = await request(app)
      .get('/api/admins/users?role=super_admin')
      .set('Authorization', `Bearer ${adminToken}`)
    expect(roleSa.status).toBe(400)

    for (const tok of [adminToken, superAdminToken]) {
      const searchSaName = await request(app)
        .get(`/api/admins/users?search=${encodeURIComponent(superAdminName)}`)
        .set('Authorization', `Bearer ${tok}`)
      expect(searchSaName.status).toBe(200)
      expect(searchSaName.body.items).toEqual([])
      expect(searchSaName.body.total).toBe(0)

      const searchSaEmail = await request(app)
        .get(`/api/admins/users?search=${encodeURIComponent(superAdminEmail)}`)
        .set('Authorization', `Bearer ${tok}`)
      expect(searchSaEmail.status).toBe(200)
      expect(searchSaEmail.body.items).toEqual([])
    }
  })

  it('supports pagination without duplicates, clamps out-of-range page, and includes stats & no password_hash', async () => {
    const app = createApp()

    const p1 = await request(app)
      .get(`/api/admins/users?search=${encodeURIComponent(prefix)}&page=1&pageSize=2&sort=name_asc`)
      .set('Authorization', `Bearer ${adminToken}`)
    expect(p1.status).toBe(200)
    expect(p1.body.total).toBe(5)
    expect(p1.body.page).toBe(1)
    expect(p1.body.pageSize).toBe(2)
    expect(p1.body.items).toHaveLength(2)

    const p2 = await request(app)
      .get(`/api/admins/users?search=${encodeURIComponent(prefix)}&page=2&pageSize=2&sort=name_asc`)
      .set('Authorization', `Bearer ${adminToken}`)
    expect(p2.status).toBe(200)
    expect(p2.body.items).toHaveLength(2)

    const p3 = await request(app)
      .get(`/api/admins/users?search=${encodeURIComponent(prefix)}&page=99&pageSize=2&sort=name_asc`)
      .set('Authorization', `Bearer ${adminToken}`)
    expect(p3.status).toBe(200)
    expect(p3.body.page).toBe(3)
    expect(p3.body.items).toHaveLength(1)

    const allIds = [...p1.body.items, ...p2.body.items, ...p3.body.items].map((u: any) => u.id)
    expect(new Set(allIds).size).toBe(5)

    for (const item of [...p1.body.items, ...p2.body.items, ...p3.body.items]) {
      expect(item.password_hash).toBeUndefined()
      expect(item.role).not.toBe('super_admin')
      expect(typeof item.today_duration_ms).toBe('number')
      expect(typeof item.total_clicks).toBe('number')
    }
  })

  it('treats % and _ literally in search, applies role/status filters, and handles injection attempts & invalid tz/dates safely', async () => {
    const app = createApp()

    const literalPct = await request(app)
      .get(`/api/admins/users?search=${encodeURIComponent('100%_Match')}`)
      .set('Authorization', `Bearer ${adminToken}`)
    expect(literalPct.status).toBe(200)
    expect(literalPct.body.items.length).toBe(1)
    expect(literalPct.body.items[0].today_clicks).toBe(42)
    expect(literalPct.body.items[0].today_keys).toBe(128)

    const todaySort = await request(app)
      .get(`/api/admins/users?search=${encodeURIComponent(prefix)}&sort=today_time_desc&page=1&pageSize=5`)
      .set('Authorization', `Bearer ${adminToken}`)
    expect(todaySort.status).toBe(200)
    expect(todaySort.body.items[0].today_duration_ms).toBeGreaterThanOrEqual(
      todaySort.body.items[todaySort.body.items.length - 1].today_duration_ms
    )

    const totalSort = await request(app)
      .get(`/api/admins/users?search=${encodeURIComponent(prefix)}&sort=total_time_desc&page=1&pageSize=5`)
      .set('Authorization', `Bearer ${adminToken}`)
    expect(totalSort.status).toBe(200)
    expect(totalSort.body.items[0].total_duration_ms).toBeGreaterThanOrEqual(
      totalSort.body.items[totalSort.body.items.length - 1].total_duration_ms
    )

    const literalUnderscore = await request(app)
      .get(`/api/admins/users?search=${encodeURIComponent('u1_literal')}`)
      .set('Authorization', `Bearer ${adminToken}`)
    expect(literalUnderscore.status).toBe(200)
    expect(literalUnderscore.body.items.length).toBe(1)

    const blockedOnly = await request(app)
      .get(`/api/admins/users?search=${encodeURIComponent(prefix)}&status=blocked`)
      .set('Authorization', `Bearer ${adminToken}`)
    expect(blockedOnly.status).toBe(200)
    expect(blockedOnly.body.total).toBe(1)
    expect(blockedOnly.body.items[0].status).toBe('blocked')

    const mgrOnly = await request(app)
      .get(`/api/admins/users?search=${encodeURIComponent(prefix)}&role=manager`)
      .set('Authorization', `Bearer ${adminToken}`)
    expect(mgrOnly.status).toBe(200)
    expect(mgrOnly.body.total).toBe(1)
    expect(mgrOnly.body.items[0].role).toBe('manager')

    const sqlInj = await request(app)
      .get(
        `/api/admins/users?search=${encodeURIComponent("'; DROP TABLE users; --")}&sort=${encodeURIComponent('id; DROP TABLE users')}`
      )
      .set('Authorization', `Bearer ${adminToken}`)
    expect(sqlInj.status).toBe(200)
    expect(sqlInj.body.items).toEqual([])

    const badTz = await request(app)
      .get('/api/admins/users?tz=Mars/Olympus')
      .set('Authorization', `Bearer ${adminToken}`)
    expect(badTz.status).toBe(400)

    const badDate = await request(app)
      .get('/api/admins/users?from=not-a-date&to=2026-01-01')
      .set('Authorization', `Bearer ${adminToken}`)
    expect(badDate.status).toBe(400)
  })
})
