// server/src/db.ts
// Database interface supporting PostgreSQL (via pg.Pool) with an in-memory fallback for testing.

import pg from 'pg'
import crypto from 'crypto'
import { DeviceRecord, TimeEntryWire } from './types.js'

const { Pool } = pg

let pool: pg.Pool | null = null
let useMemoryFallback = false

// In-memory tables for fallback/testing
const memDevices = new Map<string, DeviceRecord>()
const memProjects = new Map<string, { id: string; name: string }>()
const memEntries = new Map<string, { entry: TimeEntryWire; deviceId: string }>()
const memSegments = new Map<string, any>()

// Pre-seed projects in memory
memProjects.set('proj_internal', { id: 'proj_internal', name: 'Internal Tools' })
memProjects.set('proj_client_a', { id: 'proj_client_a', name: 'Client Project A' })
memProjects.set('proj_client_b', { id: 'proj_client_b', name: 'Client Project B' })

export function getPool(): pg.Pool | null {
  return pool
}

export function isUsingMemoryFallback(): boolean {
  return useMemoryFallback
}

export function setMemoryFallback(value: boolean): void {
  useMemoryFallback = value
}

/**
 * Initializes database connection pool and schema.
 */
export async function initDb(): Promise<void> {
  const isProd = process.env.NODE_ENV === 'production'
  const allowMemoryFallback = process.env.ALLOW_MEMORY_FALLBACK === 'true'
  const connectionString =
    process.env.DATABASE_URL ||
    (isProd ? '' : 'postgresql://postgres:postgres@localhost:5432/timetracker')

  if (!connectionString) {
    if (isProd && !allowMemoryFallback) {
      throw new Error('[server:db] DATABASE_URL is required when NODE_ENV=production.')
    }
    console.warn(
      '[server:db] DATABASE_URL not set. Falling back to in-memory store; data will not persist.'
    )
    useMemoryFallback = true
    return
  }

  pool = new Pool({
    connectionString,
    connectionTimeoutMillis: 3000
  })

  try {
    const client = await pool.connect()
    try {
      console.log('[server:db] Connected to PostgreSQL. Verifying schema...')
      await client.query(`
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
      `)
      console.log('[server:db] PostgreSQL schema verified successfully.')
      useMemoryFallback = false
    } finally {
      client.release()
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (isProd && !allowMemoryFallback) {
      throw new Error(
        `[server:db] Failed to connect or initialize PostgreSQL in production (${msg}). Refusing to start with in-memory fallback.`
      )
    }
    console.warn(
      `[server:db] PostgreSQL unavailable (${msg}). Falling back to in-memory store; data will not persist.`
    )
    useMemoryFallback = true
  }
}

/**
 * Registers and saves a new device record.
 */
export async function createDevice(device: {
  device_name: string
  platform?: string
  hostname?: string
  token_hash: string
}): Promise<DeviceRecord> {
  const id = crypto.randomUUID()

  if (useMemoryFallback || !pool) {
    const record: DeviceRecord = {
      id,
      device_name: device.device_name,
      platform: device.platform || null,
      hostname: device.hostname || null,
      token_hash: device.token_hash,
      created_at: new Date(),
      last_seen_at: new Date()
    }
    memDevices.set(device.token_hash, record)
    return record
  }

  const res = await pool.query<DeviceRecord>(
    `INSERT INTO devices (id, device_name, platform, hostname, token_hash, created_at, last_seen_at)
     VALUES ($1, $2, $3, $4, $5, NOW(), NOW())
     RETURNING id, device_name, platform, hostname, token_hash, created_at, last_seen_at`,
    [id, device.device_name, device.platform || null, device.hostname || null, device.token_hash]
  )
  return res.rows[0]
}

/**
 * Finds device by token SHA-256 hash.
 */
export async function getDeviceByTokenHash(tokenHash: string): Promise<DeviceRecord | null> {
  if (useMemoryFallback || !pool) {
    const rec = memDevices.get(tokenHash)
    return rec || null
  }

  const res = await pool.query<DeviceRecord>(
    `SELECT id, device_name, platform, hostname, token_hash, created_at, last_seen_at
     FROM devices WHERE token_hash = $1`,
    [tokenHash]
  )
  return res.rows[0] || null
}

/**
 * Updates last_seen_at timestamp for a device.
 */
export async function touchDevice(deviceId: string): Promise<void> {
  if (useMemoryFallback || !pool) {
    for (const rec of memDevices.values()) {
      if (rec.id === deviceId) {
        rec.last_seen_at = new Date()
      }
    }
    return
  }

  await pool.query('UPDATE devices SET last_seen_at = NOW() WHERE id = $1', [deviceId])
}

/**
 * Batch upserts time entries and their child activity segments.
 * Uses LWW (Last-Write-Wins) conflict resolution: updates only if incoming updated_at > existing updated_at.
 */
export async function upsertTimeEntries(
  deviceId: string,
  entries: TimeEntryWire[]
): Promise<{ accepted_ids: string[]; rejected: Array<{ id: string; error: string }> }> {
  const accepted_ids: string[] = []
  const rejected: Array<{ id: string; error: string }> = []

  if (useMemoryFallback || !pool) {
    for (const entry of entries) {
      try {
        if (entry.project_id && !memProjects.has(entry.project_id)) {
          memProjects.set(entry.project_id, { id: entry.project_id, name: 'Project' })
        }

        const existing = memEntries.get(entry.id)
        if (existing) {
          const existingUpdatedAt = new Date(existing.entry.updated_at).getTime()
          const incomingUpdatedAt = new Date(entry.updated_at).getTime()
          if (incomingUpdatedAt >= existingUpdatedAt) {
            memEntries.set(entry.id, { entry, deviceId })
          }
        } else {
          memEntries.set(entry.id, { entry, deviceId })
        }

        if (entry.activity_segments && Array.isArray(entry.activity_segments)) {
          for (const seg of entry.activity_segments) {
            memSegments.set(seg.id, { ...seg, entry_id: entry.id })
          }
        }
        accepted_ids.push(entry.id)
      } catch (err) {
        rejected.push({ id: entry.id, error: err instanceof Error ? err.message : String(err) })
      }
    }
    return { accepted_ids, rejected }
  }

  // PostgreSQL client transaction
  const client = await pool.connect()
  try {
    await client.query('BEGIN')

    for (const entry of entries) {
      try {
        if (entry.project_id) {
          await client.query(
            `INSERT INTO projects (id, name) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING`,
            [entry.project_id, 'Project']
          )
        }

        // Upsert time_entry with updated_at guard
        await client.query(
          `INSERT INTO time_entries (
            id, device_id, project_id, started_at, ended_at,
            duration_ms, accumulated_ms, status, pause_reason,
            idle_seconds, updated_at
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
          ON CONFLICT (id) DO UPDATE SET
            project_id = EXCLUDED.project_id,
            started_at = EXCLUDED.started_at,
            ended_at = EXCLUDED.ended_at,
            duration_ms = EXCLUDED.duration_ms,
            accumulated_ms = EXCLUDED.accumulated_ms,
            status = EXCLUDED.status,
            pause_reason = EXCLUDED.pause_reason,
            idle_seconds = EXCLUDED.idle_seconds,
            updated_at = EXCLUDED.updated_at
          WHERE EXCLUDED.updated_at > time_entries.updated_at`,
          [
            entry.id,
            deviceId,
            entry.project_id || null,
            entry.started_at,
            entry.ended_at,
            entry.duration_ms || 0,
            entry.accumulated_ms || 0,
            entry.status || 'stopped',
            entry.pause_reason || null,
            entry.idle_seconds || 0,
            entry.updated_at
          ]
        )

        // Upsert child activity_segments
        if (entry.activity_segments && entry.activity_segments.length > 0) {
          for (const seg of entry.activity_segments) {
            await client.query(
              `INSERT INTO activity_segments (
                id, entry_id, app_name, window_title, started_at, ended_at
              ) VALUES ($1, $2, $3, $4, $5, $6)
              ON CONFLICT (id) DO UPDATE SET
                app_name = EXCLUDED.app_name,
                window_title = EXCLUDED.window_title,
                started_at = EXCLUDED.started_at,
                ended_at = EXCLUDED.ended_at`,
              [seg.id, entry.id, seg.app_name, seg.window_title, seg.started_at, seg.ended_at]
            )
          }
        }

        accepted_ids.push(entry.id)
      } catch (entryErr) {
        rejected.push({
          id: entry.id,
          error: entryErr instanceof Error ? entryErr.message : String(entryErr)
        })
      }
    }

    await client.query('COMMIT')
  } catch (txErr) {
    await client.query('ROLLBACK')
    throw txErr
  } finally {
    client.release()
  }

  return { accepted_ids, rejected }
}

/**
 * Returns all time entries with their activity segments for verification (GET /api/entries).
 */
export async function getAllEntries(limit = 100): Promise<any[]> {
  if (useMemoryFallback || !pool) {
    const list: any[] = []
    for (const { entry } of memEntries.values()) {
      const segs = Array.from(memSegments.values()).filter((s) => s.entry_id === entry.id)
      list.push({
        ...entry,
        activity_segments: segs
      })
      if (list.length >= limit) break
    }
    return list
  }

  const entriesRes = await pool.query(
    `SELECT t.id, t.device_id, t.project_id, p.name AS project_name,
            t.started_at, t.ended_at, t.duration_ms, t.accumulated_ms,
            t.status, t.pause_reason, t.idle_seconds, t.created_at, t.updated_at
     FROM time_entries t
     LEFT JOIN projects p ON p.id = t.project_id
     ORDER BY t.started_at DESC
     LIMIT $1`,
    [limit]
  )

  const entries = entriesRes.rows
  if (entries.length === 0) return []

  const entryIds = entries.map((e) => e.id)
  const segmentsRes = await pool.query(
    `SELECT id, entry_id, app_name, window_title, started_at, ended_at
     FROM activity_segments
     WHERE entry_id = ANY($1::uuid[])
     ORDER BY started_at ASC`,
    [entryIds]
  )

  const segmentsByEntry = new Map<string, any[]>()
  for (const seg of segmentsRes.rows) {
    if (!segmentsByEntry.has(seg.entry_id)) {
      segmentsByEntry.set(seg.entry_id, [])
    }
    segmentsByEntry.get(seg.entry_id)!.push(seg)
  }

  return entries.map((e) => ({
    ...e,
    activity_segments: segmentsByEntry.get(e.id) || []
  }))
}

/**
 * Returns all available projects.
 */
export async function getAllProjects(): Promise<Array<{ id: string; name: string }>> {
  if (useMemoryFallback || !pool) {
    return Array.from(memProjects.values())
  }

  const res = await pool.query('SELECT id, name FROM projects ORDER BY name ASC')
  return res.rows
}
