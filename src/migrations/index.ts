// Migrations are append-only: never edit a migration once committed.

import pg from 'pg'

export interface Migration {
  version: number
  name: string
  sql: string
}

const MIGRATION_LOCK_ID = 84729104

export const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: 'initial_schema',
    sql: `
      CREATE EXTENSION IF NOT EXISTS "pgcrypto";

      CREATE TABLE IF NOT EXISTS devices (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        device_name VARCHAR(255) NOT NULL,
        platform VARCHAR(50),
        hostname VARCHAR(255),
        token_hash VARCHAR(255) NOT NULL UNIQUE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        last_seen_at TIMESTAMPTZ
      );

      CREATE TABLE IF NOT EXISTS projects (
        id VARCHAR(64) PRIMARY KEY,
        name VARCHAR(255) NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      INSERT INTO projects (id, name)
      VALUES 
        ('proj_internal', 'Internal Tools'),
        ('proj_client_a', 'Client Project A'),
        ('proj_client_b', 'Client Project B')
      ON CONFLICT (id) DO NOTHING;

      CREATE TABLE IF NOT EXISTS time_entries (
        id UUID PRIMARY KEY,
        device_id UUID REFERENCES devices(id) ON DELETE SET NULL,
        project_id VARCHAR(64) REFERENCES projects(id) ON DELETE SET NULL,
        started_at TIMESTAMPTZ NOT NULL,
        ended_at TIMESTAMPTZ,
        duration_ms BIGINT NOT NULL DEFAULT 0,
        accumulated_ms BIGINT NOT NULL DEFAULT 0,
        status VARCHAR(50) NOT NULL DEFAULT 'stopped',
        pause_reason VARCHAR(50),
        idle_seconds INT NOT NULL DEFAULT 0,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS activity_segments (
        id UUID PRIMARY KEY,
        entry_id UUID NOT NULL REFERENCES time_entries(id) ON DELETE CASCADE,
        app_name VARCHAR(255) NOT NULL,
        window_title TEXT NOT NULL,
        started_at TIMESTAMPTZ NOT NULL,
        ended_at TIMESTAMPTZ NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `
  }
]

/**
 * Runs pending SQL migrations under a PostgreSQL advisory lock.
 * Each pending migration executes in its own transaction alongside its schema_migrations record.
 */
export async function runMigrations(pool: pg.Pool): Promise<number[]> {
  const client = await pool.connect()
  const appliedNow: number[] = []
  let lockAcquired = false

  try {
    await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_ID])
    lockAcquired = true

    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `)

    const existingRes = await client.query<{ version: number }>(
      'SELECT version FROM schema_migrations ORDER BY version ASC'
    )
    const appliedVersions = new Set(existingRes.rows.map((r) => r.version))

    for (const migration of MIGRATIONS) {
      if (appliedVersions.has(migration.version)) {
        continue
      }

      await client.query('BEGIN')
      try {
        await client.query(migration.sql)
        await client.query(
          'INSERT INTO schema_migrations (version, name) VALUES ($1, $2)',
          [migration.version, migration.name]
        )
        await client.query('COMMIT')
        appliedNow.push(migration.version)
        console.log(`[server:migrations] Applied migration v${migration.version} (${migration.name}).`)
      } catch (err) {
        try {
          await client.query('ROLLBACK')
        } catch {
          // ignore rollback error
        }
        throw err
      }
    }

    return appliedNow
  } finally {
    if (lockAcquired) {
      try {
        await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_ID])
      } catch {
        // ignore unlock error
      }
    }
    client.release()
  }
}
