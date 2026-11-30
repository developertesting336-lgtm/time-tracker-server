// server/test/reportsDayTz.test.ts
// Real-Postgres integration test for /api/reports/by-day timezone (tz) day grouping.
// Strictly reads .env.test (never .env) and enforces wipe safety guards.

import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import dotenv from 'dotenv'
import fs from 'fs'
import path from 'path'
import pg from 'pg'
import crypto from 'crypto'
import request from 'supertest'
import { createApp } from '../src/app.js'
import { hashPassword } from '../src/services/authService.js'
import { initDb, getPool, setMemoryFallback } from '../src/db.js'

dotenv.config({ path: '.env.test', override: true })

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

  return testUrl
}

async function wipeSchemaSafely(connectionString: string): Promise<void> {
  const client = new pg.Client({ connectionString })
  await client.connect()
  try {
    await client.query('BEGIN')
    const tables = [
      'screenshot_access_log',
      'screenshot_requests',
      'screenshots',
      'screenshot_consents',
      'screenshot_settings',
      'input_buckets',
      'activity_segments',
      'time_entries',
      'project_members',
      'projects',
      'refresh_tokens',
      'users',
      'devices',
      'schema_migrations'
    ]
    for (const table of tables) {
      await client.query(`DELETE FROM "${table}"`)
    }
    await client.query('COMMIT')
  } catch (err) {
    await client.query('ROLLBACK')
    throw err
  } finally {
    await client.end()
  }
}

describe('Reports by-day timezone (tz) day grouping', () => {
  let app: any
  let pool: pg.Pool
  let adminTok: string
  let empTok: string

  beforeAll(async () => {
    const testUrl = assertSafeTestDb()
    process.env.DATABASE_URL = testUrl
    process.env.NODE_ENV = 'test'
    process.env.JWT_SECRET = 'test-secret-do-not-use-in-production-32bytes'
    setMemoryFallback(false)
    await initDb()
    await wipeSchemaSafely(testUrl)
    app = createApp()
    pool = getPool()!

    const pass = 'DayTzTestPass123!'
    const hash = await hashPassword(pass)
    await pool.query(
      `INSERT INTO users (email, name, password_hash, role, must_change_password)
       VALUES
         ($1, 'DayTz Admin', $3, 'admin', false),
         ($2, 'DayTz Emp', $3, 'employee', false)`,
      ['daytz-admin@example.com', 'daytz-emp@example.com', hash]
    )

    const [adminL, empL] = await Promise.all([
      request(app).post('/api/auth/login').send({
        email: 'daytz-admin@example.com',
        password: pass,
        device: { name: 'D', platform: 'win32', hostname: 'd' }
      }),
      request(app).post('/api/auth/login').send({
        email: 'daytz-emp@example.com',
        password: pass,
        device: { name: 'E', platform: 'win32', hostname: 'e' }
      })
    ])
    adminTok = adminL.body.access_token as string
    empTok = empL.body.access_token as string

    const projRes = await request(app)
      .post('/api/projects')
      .set('Authorization', `Bearer ${adminTok}`)
      .send({ name: 'DayTz Project' })
    const projId = projRes.body.project.id as string

    // Entry started at 2026-11-29T19:30:00.000Z = 2026-11-30 01:00 in Asia/Kolkata (+05:30)
    // So in UTC it is 2026-11-29; in Asia/Kolkata it is 2026-11-30.
    await request(app)
      .post('/api/sync/push')
      .set('Authorization', `Bearer ${empTok}`)
      .send({
        entries: [
          {
            id: crypto.randomUUID(),
            project_id: projId,
            started_at: '2026-11-29T19:30:00.000Z',
            ended_at: '2026-11-29T19:35:00.000Z',
            duration_ms: 300_000,
            status: 'stopped',
            updated_at: '2026-11-29T19:35:00.000Z',
            activity_segments: []
          },
          {
            id: crypto.randomUUID(),
            project_id: projId,
            started_at: '2026-11-29T23:30:00.000Z',
            ended_at: '2026-11-29T23:45:00.000Z',
            duration_ms: 900_000,
            status: 'stopped',
            updated_at: '2026-11-29T23:45:00.000Z',
            activity_segments: []
          }
        ]
      })
  })

  afterAll(async () => {
    if (pool) {
      await pool.end()
    }
  })

  it('groups a +05:30 boundary-crossing entry on 2026-11-30 in Asia/Kolkata but on 2026-11-29 in UTC', async () => {
    const kolkataRes = await request(app)
      .get('/api/reports/by-day?from=2026-11-30&to=2026-11-30&tz=Asia%2FKolkata')
      .set('Authorization', `Bearer ${adminTok}`)
    expect(kolkataRes.status).toBe(200)
    const kolkataDates = kolkataRes.body.items.map((r: any) => r.date)
    expect(kolkataDates).toContain('2026-11-30')
    const kolkataEntry = kolkataRes.body.items.find((r: any) => r.date === '2026-11-30')
    expect(kolkataEntry.entry_count).toBeGreaterThanOrEqual(1)

    const utcRes = await request(app)
      .get('/api/reports/by-day?from=2026-11-29&to=2026-11-29&tz=UTC')
      .set('Authorization', `Bearer ${adminTok}`)
    expect(utcRes.status).toBe(200)
    const utcDates = utcRes.body.items.map((r: any) => r.date)
    expect(utcDates).toContain('2026-11-29')
    const utcEntry = utcRes.body.items.find((r: any) => r.date === '2026-11-29')
    expect(utcEntry.entry_count).toBeGreaterThanOrEqual(1)
  })

  it('rejects an invalid tz with 400', async () => {
    const res = await request(app)
      .get('/api/reports/by-day?from=2026-11-29&to=2026-11-29&tz=Invalid/Zone')
      .set('Authorization', `Bearer ${adminTok}`)
    expect(res.status).toBe(400)
  })
})
