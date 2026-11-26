// server/test/postgres.test.ts
// Real-Postgres integration tests for migrations and savepoints.
// Strictly reads .env.test (never .env) and enforces wipe safety guards.

import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import dotenv from 'dotenv'
import pg from 'pg'
import crypto from 'crypto'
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
  'refresh_tokens'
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
    expect(migRes1.rows.map((r) => r.version)).toEqual([1, 2])
    expect(migRes1.rows[0].name).toBe('initial_schema')
    expect(migRes1.rows[1].name).toBe('auth_roles_and_rls')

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
    expect(migRes2.rows).toHaveLength(2)
    expect(migRes2.rows[0].applied_at.getTime()).toBe(migRes1.rows[0].applied_at.getTime())
    expect(migRes2.rows[1].applied_at.getTime()).toBe(migRes1.rows[1].applied_at.getTime())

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
})
