// server/test/postgres.test.ts
// Real-Postgres integration tests for migrations and savepoints.
// Strictly reads .env.test (never .env) and enforces wipe safety guards.

import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import dotenv from 'dotenv'
import pg from 'pg'
import { initDb, getPool, isUsingMemoryFallback, setMemoryFallback } from '../src/db.js'

dotenv.config({ path: '.env.test', override: true })

const ALLOWED_TABLES = new Set([
  'schema_migrations',
  'devices',
  'projects',
  'time_entries',
  'activity_segments'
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

function assertSafeTestDb(): string {
  const rawUrl = process.env.TEST_DATABASE_URL
  if (!rawUrl) {
    throw new Error('Aborting: TEST_DATABASE_URL is not set in .env.test')
  }
  const testUrl = stripQuotesAndTrim(rawUrl)

  const allowWipe = stripQuotesAndTrim(process.env.ALLOW_TEST_DB_WIPE || '')
  if (allowWipe !== 'yes') {
    throw new Error('Aborting: ALLOW_TEST_DB_WIPE must equal "yes"')
  }
  const rawAllowlist = process.env.TEST_DB_HOST_ALLOWLIST
  if (!rawAllowlist) {
    throw new Error('Aborting: TEST_DB_HOST_ALLOWLIST is not set')
  }
  const allowlistHost = stripQuotesAndTrim(rawAllowlist)

  const parsedHost = new URL(testUrl).hostname
  if (parsedHost !== allowlistHost) {
    throw new Error('Aborting: host mismatch')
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
    expect(migRes1.rows).toHaveLength(1)
    expect(migRes1.rows[0].version).toBe(1)
    expect(migRes1.rows[0].name).toBe('initial_schema')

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
    expect(migRes2.rows).toHaveLength(1)
    expect(migRes2.rows[0].applied_at.getTime()).toBe(migRes1.rows[0].applied_at.getTime())

    const projRes2 = await pool2.query<{ count: string }>('SELECT COUNT(*) as count FROM projects')
    expect(Number(projRes2.rows[0].count)).toBe(3)
  })
})
