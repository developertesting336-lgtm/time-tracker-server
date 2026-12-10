// server/src/db.ts
// Database interface supporting PostgreSQL (via pg.Pool) with an in-memory fallback for testing.

import pg from 'pg'
import crypto from 'crypto'
import {
  DeviceRecord,
  InputBucketWire,
  RefreshTokenRecord,
  TaskSessionWire,
  TimeEntryWire,
  UserRecord
} from './types.js'
import { runMigrations } from './migrations/index.js'

const { Pool } = pg

let pool: pg.Pool | null = null
let useMemoryFallback = false

// In-memory tables for fallback/testing
const memDevices = new Map<string, DeviceRecord>()
const memUsers = new Map<string, UserRecord>()
const memProjects = new Map<string, { id: string; name: string }>()
const memEntries = new Map<string, { entry: TimeEntryWire; deviceId: string }>()
const memSegments = new Map<string, any>()
const memInputBuckets = new Map<string, any>()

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
    console.log('[server:db] Connecting to PostgreSQL and running migrations...')
    await runMigrations(pool)
    console.log('[server:db] PostgreSQL schema verified successfully.')
    useMemoryFallback = false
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
      user_id: null,
      device_name: device.device_name,
      platform: device.platform || null,
      hostname: device.hostname || null,
      token_hash: device.token_hash,
      revoked_at: null,
      created_at: new Date(),
      last_seen_at: new Date()
    }
    memDevices.set(device.token_hash, record)
    return record
  }

  const res = await pool.query<DeviceRecord>(
    `INSERT INTO devices (id, device_name, platform, hostname, token_hash, created_at, last_seen_at)
     VALUES ($1, $2, $3, $4, $5, NOW(), NOW())
     RETURNING id, user_id, device_name, platform, hostname, token_hash, revoked_at, created_at, last_seen_at`,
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
    `SELECT id, user_id, device_name, platform, hostname, token_hash, revoked_at, created_at, last_seen_at
     FROM devices WHERE token_hash = $1`,
    [tokenHash]
  )
  return res.rows[0] || null
}

export async function getDeviceById(deviceId: string): Promise<DeviceRecord | null> {
  if (useMemoryFallback || !pool) {
    for (const rec of memDevices.values()) {
      if (rec.id === deviceId) return rec
    }
    return null
  }

  const res = await pool.query<DeviceRecord>(
    `SELECT id, user_id, device_name, platform, hostname, token_hash, revoked_at, created_at, last_seen_at
     FROM devices WHERE id = $1`,
    [deviceId]
  )
  return res.rows[0] || null
}

export async function findOrCreateUserDevice(
  userId: string,
  device: { name: string; platform?: string; hostname?: string }
): Promise<DeviceRecord> {
  if (!pool) {
    throw new Error('PostgreSQL is required for user device binding')
  }

  const existing = await pool.query<DeviceRecord>(
    `SELECT id, user_id, device_name, platform, hostname, token_hash, revoked_at, created_at, last_seen_at
     FROM devices
     WHERE user_id = $1
       AND device_name = $2
       AND COALESCE(hostname, '') = COALESCE($3, '')
       AND revoked_at IS NULL
     ORDER BY created_at DESC
     LIMIT 1`,
    [userId, device.name, device.hostname || null]
  )
  if (existing.rows[0]) {
    await touchDevice(existing.rows[0].id)
    return existing.rows[0]
  }

  const id = crypto.randomUUID()
  const tokenHash = crypto
    .createHash('sha256')
    .update(crypto.randomBytes(32).toString('hex'))
    .digest('hex')

  const inserted = await pool.query<DeviceRecord>(
    `INSERT INTO devices (id, user_id, device_name, platform, hostname, token_hash, created_at, last_seen_at)
     VALUES ($1, $2, $3, $4, $5, $6, NOW(), NOW())
     RETURNING id, user_id, device_name, platform, hostname, token_hash, revoked_at, created_at, last_seen_at`,
    [id, userId, device.name, device.platform || null, device.hostname || null, tokenHash]
  )
  return inserted.rows[0]
}

export async function getUserByEmail(email: string): Promise<UserRecord | null> {
  if (useMemoryFallback || !pool) {
    const target = email.trim().toLowerCase()
    for (const u of memUsers.values()) {
      if (u.email.toLowerCase() === target) return u
    }
    return null
  }
  const res = await pool.query<UserRecord>(
    `SELECT id, email, name, password_hash, uses_default_password, role, is_active, must_change_password,
            failed_login_count, locked_until, status, blocked_at, blocked_by, admin_id, scope_mode,
            created_at, updated_at
     FROM users WHERE lower(email) = lower($1) LIMIT 1`,
    [email]
  )
  return res.rows[0] || null
}

export async function getUserById(userId: string): Promise<UserRecord | null> {
  if (useMemoryFallback || !pool) {
    return memUsers.get(userId) || null
  }
  const res = await pool.query<UserRecord>(
    `SELECT id, email, name, password_hash, uses_default_password, role, is_active, must_change_password,
            failed_login_count, locked_until, status, blocked_at, blocked_by, admin_id, scope_mode,
            created_at, updated_at
     FROM users WHERE id = $1 LIMIT 1`,
    [userId]
  )
  return res.rows[0] || null
}

export async function recordFailedLogin(
  userId: string,
  maxAttempts: number = 5,
  lockMinutes: number = 15
): Promise<void> {
  if (!pool) return
  await pool.query(
    `UPDATE users
     SET failed_login_count = failed_login_count + 1,
         locked_until = CASE
           WHEN failed_login_count + 1 >= $2 THEN NOW() + ($3 * INTERVAL '1 minute')
           ELSE locked_until
         END,
         updated_at = NOW()
     WHERE id = $1`,
    [userId, maxAttempts, lockMinutes]
  )
}

export async function resetLoginFailures(userId: string): Promise<void> {
  if (!pool) return
  await pool.query(
    `UPDATE users
     SET failed_login_count = 0, locked_until = NULL, updated_at = NOW()
     WHERE id = $1`,
    [userId]
  )
}

export async function createRefreshToken(input: {
  userId: string
  deviceId: string
  tokenHash: string
  expiresAt: Date
}): Promise<RefreshTokenRecord> {
  if (!pool) {
    throw new Error('PostgreSQL is required for refresh tokens')
  }
  const id = crypto.randomUUID()
  const res = await pool.query<RefreshTokenRecord>(
    `INSERT INTO refresh_tokens (id, user_id, device_id, token_hash, expires_at)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING id, user_id, device_id, token_hash, expires_at, revoked_at, replaced_by, created_at`,
    [id, input.userId, input.deviceId, input.tokenHash, input.expiresAt]
  )
  return res.rows[0]
}

export async function getRefreshTokenByHash(tokenHash: string): Promise<RefreshTokenRecord | null> {
  if (!pool) return null
  const res = await pool.query<RefreshTokenRecord>(
    `SELECT id, user_id, device_id, token_hash, expires_at, revoked_at,
            CASE WHEN revoked_at IS NOT NULL THEN EXTRACT(EPOCH FROM (NOW() - revoked_at)) * 1000 ELSE NULL END AS revoked_age_ms,
            replaced_by, created_at
     FROM refresh_tokens WHERE token_hash = $1 LIMIT 1`,
    [tokenHash]
  )
  return res.rows[0] || null
}

export async function rotateRefreshToken(
  oldTokenId: string,
  nextToken: {
    userId: string
    deviceId: string
    tokenHash: string
    expiresAt: Date
  }
): Promise<RefreshTokenRecord | null> {
  if (!pool) return null
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const newId = crypto.randomUUID()
    const revoked = await client.query<{ id: string }>(
      `UPDATE refresh_tokens
       SET revoked_at = NOW(), replaced_by = $1
       WHERE id = $2 AND revoked_at IS NULL
       RETURNING id`,
      [newId, oldTokenId]
    )
    if (revoked.rowCount === 0) {
      await client.query('ROLLBACK')
      return null
    }
    const inserted = await client.query<RefreshTokenRecord>(
      `INSERT INTO refresh_tokens (id, user_id, device_id, token_hash, expires_at)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, user_id, device_id, token_hash, expires_at, revoked_at, replaced_by, created_at`,
      [newId, nextToken.userId, nextToken.deviceId, nextToken.tokenHash, nextToken.expiresAt]
    )
    await client.query('COMMIT')
    return inserted.rows[0]
  } catch (err) {
    try {
      await client.query('ROLLBACK')
    } catch {
      // ignore
    }
    throw err
  } finally {
    client.release()
  }
}

export async function revokeRefreshTokenByHash(tokenHash: string): Promise<void> {
  if (!pool) return
  await pool.query(
    `UPDATE refresh_tokens SET revoked_at = COALESCE(revoked_at, NOW()) WHERE token_hash = $1`,
    [tokenHash]
  )
}

export async function revokeAllDeviceRefreshTokens(deviceId: string): Promise<void> {
  if (!pool) return
  await pool.query(
    `UPDATE refresh_tokens SET revoked_at = COALESCE(revoked_at, NOW()) WHERE device_id = $1`,
    [deviceId]
  )
}

export async function updateUserPasswordAndRevokeOtherTokens(
  userId: string,
  newPasswordHash: string,
  keepDeviceId?: string
): Promise<void> {
  if (!pool) {
    throw new Error('PostgreSQL is required for password updates')
  }
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    await client.query(
      `UPDATE users
       SET password_hash = $1, uses_default_password = false, must_change_password = false, updated_at = NOW()
       WHERE id = $2`,
      [newPasswordHash, userId]
    )
    if (keepDeviceId) {
      await client.query(
        `UPDATE refresh_tokens
         SET revoked_at = COALESCE(revoked_at, NOW())
         WHERE user_id = $1 AND device_id <> $2`,
        [userId, keepDeviceId]
      )
    } else {
      await client.query(
        `UPDATE refresh_tokens
         SET revoked_at = COALESCE(revoked_at, NOW())
         WHERE user_id = $1`,
        [userId]
      )
    }
    await client.query('COMMIT')
  } catch (err) {
    try {
      await client.query('ROLLBACK')
    } catch {
      // ignore
    }
    throw err
  } finally {
    client.release()
  }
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
  entries: TimeEntryWire[],
  userId: string | null = null,
  inputBuckets?: InputBucketWire[]
): Promise<{
  accepted_ids: string[]
  rejected: Array<{ id: string; error: string }>
  flagged: Array<{ id: string; reason: string }>
  accepted_input_bucket_ids?: string[]
  rejected_input_buckets?: Array<{ id: string; error: string }>
}> {
  const accepted_ids: string[] = []
  const rejected: Array<{ id: string; error: string }> = []
  const flagged: Array<{ id: string; reason: string }> = []
  const accepted_input_bucket_ids: string[] = []
  const rejected_input_buckets: Array<{ id: string; error: string }> = []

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
    if (inputBuckets && userId) {
      for (const bucket of inputBuckets) {
        if (!memEntries.has(bucket.entry_id)) {
          rejected_input_buckets.push({ id: bucket.id, error: 'Parent entry not found' })
          continue
        }
        memInputBuckets.set(`${bucket.entry_id}:${bucket.bucket_start}`, {
          ...bucket,
          user_id: userId
        })
        accepted_input_bucket_ids.push(bucket.id)
      }
    }
    return {
      accepted_ids,
      rejected,
      flagged,
      ...(inputBuckets !== undefined ? { accepted_input_bucket_ids, rejected_input_buckets } : {})
    }
  }

  // PostgreSQL client transaction
  const client = await pool.connect()
  try {
    await client.query('BEGIN')

    let userPersonalProjectId: string | null = null
    if (userId) {
      const personalRes = await client.query<{ id: string }>(
        `SELECT id FROM projects WHERE is_personal = true AND owner_id = $1 LIMIT 1`,
        [userId]
      )
      if (personalRes.rows[0]) {
        userPersonalProjectId = personalRes.rows[0].id
      } else {
        userPersonalProjectId = `personal_${userId}`
        await client.query(
          `INSERT INTO projects (id, name, owner_id, is_personal, created_by)
           VALUES ($1, 'Personal', $2, true, $2)
           ON CONFLICT (id) DO NOTHING`,
          [userPersonalProjectId, userId]
        )
      }
    }

    let validTaskIds: Set<string> | null = null
    if (userId) {
      const requestedTaskIds = Array.from(
        new Set(entries.map((e) => e.task_id).filter((id): id is string => typeof id === 'string' && id.length > 0))
      )
      if (requestedTaskIds.length > 0) {
        const taskRes = await client.query<{ id: string }>(
          `SELECT id FROM tasks WHERE id = ANY($1::uuid[]) AND assignee_id = $2`,
          [requestedTaskIds, userId]
        )
        validTaskIds = new Set(taskRes.rows.map((r) => r.id))
      }
    }
    const tasksToActivate = new Set<string>()

    for (const entry of entries) {
      await client.query('SAVEPOINT sp_entry')
      try {
        let effectiveProjectId: string | null = entry.project_id || null
        let originalProjectId: string | null = null
        let flagReason: string | null = null

        if (userId) {
          if (!effectiveProjectId) {
            effectiveProjectId = userPersonalProjectId
            originalProjectId = null
            flagReason = 'unknown_project'
          } else {
            const projRes = await client.query<{
              id: string
              is_personal: boolean
              owner_id: string | null
              archived_at: Date | null
            }>(
              `SELECT id, is_personal, owner_id, archived_at FROM projects WHERE id = $1 LIMIT 1`,
              [effectiveProjectId]
            )
            const proj = projRes.rows[0]
            if (!proj) {
              originalProjectId = effectiveProjectId
              effectiveProjectId = userPersonalProjectId
              flagReason = 'unknown_project'
            } else if (proj.is_personal) {
              if (proj.owner_id !== userId) {
                originalProjectId = effectiveProjectId
                effectiveProjectId = userPersonalProjectId
                flagReason = 'invalid_personal'
              }
            } else if (proj.archived_at !== null) {
              flagReason = 'archived'
            } else {
              const memberRes = await client.query(
                `SELECT 1 FROM project_members WHERE project_id = $1 AND user_id = $2 LIMIT 1`,
                [proj.id, userId]
              )
              if (memberRes.rowCount === 0) {
                flagReason = 'not_assigned'
              }
            }
          }
        } else {
          // TODO: remove legacy auto-create project behavior in legacy-auth cleanup
          if (effectiveProjectId) {
            await client.query(
              `INSERT INTO projects (id, name) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING`,
              [effectiveProjectId, 'Project']
            )
          }
        }

        const effectiveTaskId =
          entry.task_id && validTaskIds && validTaskIds.has(entry.task_id) ? entry.task_id : null

        // Upsert time_entry with updated_at guard
        await client.query(
          `INSERT INTO time_entries (
            id, device_id, user_id, project_id, task_id, started_at, ended_at,
            duration_ms, accumulated_ms, status, pause_reason,
            idle_seconds, original_project_id, flag_reason, flagged_at, updated_at
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
          ON CONFLICT (id) DO UPDATE SET
            user_id = COALESCE(EXCLUDED.user_id, time_entries.user_id),
            project_id = EXCLUDED.project_id,
            task_id = EXCLUDED.task_id,
            started_at = EXCLUDED.started_at,
            ended_at = EXCLUDED.ended_at,
            duration_ms = EXCLUDED.duration_ms,
            accumulated_ms = EXCLUDED.accumulated_ms,
            status = EXCLUDED.status,
            pause_reason = EXCLUDED.pause_reason,
            idle_seconds = EXCLUDED.idle_seconds,
            original_project_id = EXCLUDED.original_project_id,
            flag_reason = EXCLUDED.flag_reason,
            flagged_at = EXCLUDED.flagged_at,
            updated_at = EXCLUDED.updated_at
          WHERE EXCLUDED.updated_at > time_entries.updated_at`,
          [
            entry.id,
            deviceId,
            userId,
            effectiveProjectId,
            effectiveTaskId,
            entry.started_at,
            entry.ended_at,
            entry.duration_ms || 0,
            entry.accumulated_ms || 0,
            entry.status || 'stopped',
            entry.pause_reason || null,
            entry.idle_seconds || 0,
            originalProjectId,
            flagReason,
            flagReason ? new Date().toISOString() : null,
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

        await client.query('RELEASE SAVEPOINT sp_entry')
        accepted_ids.push(entry.id)
        if (effectiveTaskId) {
          tasksToActivate.add(effectiveTaskId)
        }
        if (flagReason) {
          flagged.push({ id: entry.id, reason: flagReason })
        }
      } catch (entryErr) {
        await client.query('ROLLBACK TO SAVEPOINT sp_entry')
        await client.query('RELEASE SAVEPOINT sp_entry')
        rejected.push({
          id: entry.id,
          error: entryErr instanceof Error ? entryErr.message : String(entryErr)
        })
      }
    }

    if (tasksToActivate.size > 0) {
      await client.query(
        `UPDATE tasks
         SET status = 'in_progress', updated_at = NOW()
         WHERE id = ANY($1::uuid[]) AND status = 'pending'`,
        [Array.from(tasksToActivate)]
      )
    }

    // Process input_buckets after entries in the same transaction, each in its own savepoint.
    // Legacy device tokens (userId === null) ignore buckets without error.
    if (inputBuckets !== undefined && userId !== null) {
      for (const bucket of inputBuckets) {
        await client.query('SAVEPOINT sp_bucket')
        try {
          const parentRes = await client.query<{ user_id: string | null }>(
            `SELECT user_id FROM time_entries WHERE id = $1 LIMIT 1`,
            [bucket.entry_id]
          )
          const parent = parentRes.rows[0]
          if (!parent) {
            throw new Error('Parent time entry does not exist')
          }
          if (parent.user_id !== userId) {
            throw new Error('Parent time entry belongs to another user')
          }

          await client.query(
            `INSERT INTO input_buckets (
              entry_id, bucket_start, user_id, key_count, click_count, mouse_active_seconds
            ) VALUES ($1, $2, $3, $4, $5, $6)
            ON CONFLICT (entry_id, bucket_start) DO UPDATE SET
              user_id = EXCLUDED.user_id,
              key_count = EXCLUDED.key_count,
              click_count = EXCLUDED.click_count,
              mouse_active_seconds = EXCLUDED.mouse_active_seconds,
              updated_at = NOW()`,
            [
              bucket.entry_id,
              bucket.bucket_start,
              userId,
              bucket.key_count,
              bucket.click_count,
              bucket.mouse_active_seconds
            ]
          )

          await client.query('RELEASE SAVEPOINT sp_bucket')
          accepted_input_bucket_ids.push(bucket.id)
        } catch (bucketErr) {
          await client.query('ROLLBACK TO SAVEPOINT sp_bucket')
          await client.query('RELEASE SAVEPOINT sp_bucket')
          rejected_input_buckets.push({
            id: bucket.id,
            error: bucketErr instanceof Error ? bucketErr.message : String(bucketErr)
          })
        }
      }
    }

    await client.query('COMMIT')
  } catch (txErr) {
    await client.query('ROLLBACK')
    throw txErr
  } finally {
    client.release()
  }

  return {
    accepted_ids,
    rejected,
    flagged,
    ...(inputBuckets !== undefined ? { accepted_input_bucket_ids, rejected_input_buckets } : {})
  }
}

/**
 * Isolated task_sessions upsert: runs in its own transaction AFTER entry sync commits.
 * Invalid sessions are dropped without rejecting the batch.
 */
export async function upsertTaskSessions(
  sessions: TaskSessionWire[],
  userId: string | null = null
): Promise<{ accepted_session_ids: string[]; rejected_session_ids: string[] }> {
  if (useMemoryFallback || !pool || !userId || sessions.length === 0) {
    return { accepted_session_ids: [], rejected_session_ids: [] }
  }

  const client = await pool.connect()
  const accepted_session_ids: string[] = []
  const rejected_session_ids: string[] = []
  try {
    await client.query('BEGIN')

    const requestedTaskIds = Array.from(new Set(sessions.map((s) => s.task_id)))
    const taskRes = await client.query<{ id: string }>(
      `SELECT id FROM tasks WHERE id = ANY($1::uuid[]) AND assignee_id = $2`,
      [requestedTaskIds, userId]
    )
    const validTaskIds = new Set(taskRes.rows.map((r) => r.id))
    const tasksToActivate = new Set<string>()

    for (const s of sessions) {
      if (!validTaskIds.has(s.task_id)) {
        rejected_session_ids.push(s.id)
        continue
      }
      const startMs = new Date(s.started_at).getTime()
      const endMs = new Date(s.ended_at).getTime()
      if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) {
        rejected_session_ids.push(s.id)
        continue
      }

      const timestampSeconds = Math.max(0, Math.floor((endMs - startMs) / 1000))
      const clampedActiveSeconds = Math.min(
        Math.max(0, Math.trunc(s.active_seconds)),
        timestampSeconds
      )

      const upsertRes = await client.query<{ id: string }>(
        `INSERT INTO task_sessions (
          id, task_id, user_id, time_entry_id, started_at, ended_at, active_seconds
        ) VALUES ($1, $2, $3, $4, $5, $6, $7)
        ON CONFLICT (id) DO UPDATE SET
          time_entry_id = EXCLUDED.time_entry_id,
          started_at = EXCLUDED.started_at,
          ended_at = EXCLUDED.ended_at,
          active_seconds = EXCLUDED.active_seconds
        WHERE task_sessions.user_id = EXCLUDED.user_id
        RETURNING id`,
        [
          s.id,
          s.task_id,
          userId,
          s.time_entry_id ?? null,
          s.started_at,
          s.ended_at,
          clampedActiveSeconds
        ]
      )
      if ((upsertRes.rowCount ?? 0) > 0) {
        accepted_session_ids.push(s.id)
        tasksToActivate.add(s.task_id)
      } else {
        rejected_session_ids.push(s.id)
      }
    }

    if (tasksToActivate.size > 0) {
      await client.query(
        `UPDATE tasks
         SET status = 'in_progress', updated_at = NOW()
         WHERE id = ANY($1::uuid[]) AND status = 'pending'`,
        [Array.from(tasksToActivate)]
      )
    }

    await client.query('COMMIT')
    return { accepted_session_ids, rejected_session_ids }
  } catch (err) {
    await client.query('ROLLBACK')
    throw err
  } finally {
    client.release()
  }
}

/**
 * Returns all time entries with their activity segments for verification (GET /api/entries).
 */
export async function getAllEntries(
  limit = 100,
  scope?: { userId?: string; deviceId?: string; excludeSuperAdmin?: boolean },
  options?: { includeInputBuckets?: boolean }
): Promise<any[]> {
  const includeInputBuckets = Boolean(options?.includeInputBuckets)

  if (useMemoryFallback || !pool) {
    const list: any[] = []
    for (const { entry, deviceId } of memEntries.values()) {
      if (scope?.deviceId && deviceId !== scope.deviceId) continue
      const segs = Array.from(memSegments.values()).filter((s) => s.entry_id === entry.id)
      const buckets = Array.from(memInputBuckets.values()).filter((b) => b.entry_id === entry.id)
      const input_totals = buckets.reduce(
        (acc, b) => ({
          key_count: acc.key_count + (b.key_count || 0),
          click_count: acc.click_count + (b.click_count || 0),
          mouse_active_seconds: acc.mouse_active_seconds + (b.mouse_active_seconds || 0)
        }),
        { key_count: 0, click_count: 0, mouse_active_seconds: 0 }
      )
      list.push({
        ...entry,
        activity_segments: segs,
        input_totals,
        ...(includeInputBuckets
          ? {
              input_buckets: buckets.map((b) => ({
                bucket_start: b.bucket_start,
                key_count: b.key_count,
                click_count: b.click_count,
                mouse_active_seconds: b.mouse_active_seconds
              }))
            }
          : {})
      })
      if (list.length >= limit) break
    }
    return list
  }

  let whereClause = ''
  const params: unknown[] = [limit]
  if (scope?.userId) {
    params.push(scope.userId)
    whereClause = 'WHERE t.user_id = $2'
  } else if (scope?.deviceId) {
    params.push(scope.deviceId)
    whereClause = 'WHERE t.device_id = $2'
  } else if (scope?.excludeSuperAdmin) {
    whereClause = `WHERE EXISTS (SELECT 1 FROM users u_vis WHERE u_vis.id = t.user_id AND u_vis.role <> 'super_admin')`
  }

  const entriesRes = await pool.query(
    `SELECT t.id, t.device_id, t.user_id, t.project_id, p.name AS project_name,
            t.started_at, t.ended_at, t.duration_ms, t.accumulated_ms,
            t.status, t.pause_reason, t.idle_seconds,
            t.original_project_id, t.flag_reason, t.flagged_at,
            t.created_at, t.updated_at
     FROM time_entries t
     LEFT JOIN projects p ON p.id = t.project_id
     ${whereClause}
     ORDER BY t.started_at DESC
     LIMIT $1`,
    params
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

  const totalsRes = await pool.query<{
    entry_id: string
    key_count: number
    click_count: number
    mouse_active_seconds: number
  }>(
    `SELECT entry_id,
            COALESCE(SUM(key_count), 0)::int AS key_count,
            COALESCE(SUM(click_count), 0)::int AS click_count,
            COALESCE(SUM(mouse_active_seconds), 0)::int AS mouse_active_seconds
     FROM input_buckets
     WHERE entry_id = ANY($1::uuid[])
     GROUP BY entry_id`,
    [entryIds]
  )
  const totalsByEntry = new Map<
    string,
    { key_count: number; click_count: number; mouse_active_seconds: number }
  >()
  for (const row of totalsRes.rows) {
    totalsByEntry.set(row.entry_id, {
      key_count: row.key_count,
      click_count: row.click_count,
      mouse_active_seconds: row.mouse_active_seconds
    })
  }

  const bucketsByEntry = new Map<string, any[]>()
  if (includeInputBuckets) {
    const bucketsRes = await pool.query<{
      entry_id: string
      bucket_start: Date
      key_count: number
      click_count: number
      mouse_active_seconds: number
    }>(
      `SELECT entry_id, bucket_start, key_count, click_count, mouse_active_seconds
       FROM input_buckets
       WHERE entry_id = ANY($1::uuid[])
       ORDER BY bucket_start ASC`,
      [entryIds]
    )
    for (const b of bucketsRes.rows) {
      if (!bucketsByEntry.has(b.entry_id)) {
        bucketsByEntry.set(b.entry_id, [])
      }
      bucketsByEntry.get(b.entry_id)!.push({
        bucket_start: b.bucket_start,
        key_count: b.key_count,
        click_count: b.click_count,
        mouse_active_seconds: b.mouse_active_seconds
      })
    }
  }

  return entries.map((e) => ({
    ...e,
    activity_segments: segmentsByEntry.get(e.id) || [],
    input_totals: totalsByEntry.get(e.id) || {
      key_count: 0,
      click_count: 0,
      mouse_active_seconds: 0
    },
    ...(includeInputBuckets ? { input_buckets: bucketsByEntry.get(e.id) || [] } : {})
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

export type PublicUserRecord = Omit<UserRecord, 'password_hash'>

export async function createUser(input: {
  email: string
  name: string
  passwordHash: string | null
  usesDefaultPassword?: boolean
  role: 'super_admin' | 'admin' | 'manager' | 'user'
  mustChangePassword?: boolean
  adminId?: string | null
  scopeMode?: 'all' | 'assigned'
}): Promise<PublicUserRecord> {
  const normalizedEmail = input.email.trim().toLowerCase()
  const usesDefault = Boolean(input.usesDefaultPassword)
  if (useMemoryFallback || !pool) {
    const now = new Date()
    const created: UserRecord = {
      id: crypto.randomUUID(),
      email: normalizedEmail,
      name: input.name.trim(),
      password_hash: input.passwordHash,
      uses_default_password: usesDefault,
      role: input.role,
      is_active: true,
      must_change_password: input.mustChangePassword ?? false,
      failed_login_count: 0,
      locked_until: null,
      status: 'active',
      blocked_at: null,
      blocked_by: null,
      admin_id: input.adminId ?? null,
      scope_mode: input.scopeMode ?? 'all',
      created_at: now,
      updated_at: now
    }
    memUsers.set(created.id, created)
    const { password_hash: _ph, ...pub } = created
    return pub
  }
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const res = await client.query<PublicUserRecord>(
      `INSERT INTO users (email, name, password_hash, uses_default_password, role, must_change_password, admin_id, scope_mode)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING id, email, name, role, is_active, must_change_password, uses_default_password, failed_login_count, locked_until,
                 status, blocked_at, blocked_by, admin_id, scope_mode, created_at, updated_at`,
      [
        normalizedEmail,
        input.name.trim(),
        input.passwordHash,
        usesDefault,
        input.role,
        input.mustChangePassword ?? false,
        input.adminId ?? null,
        input.scopeMode ?? 'all'
      ]
    )
    const created = res.rows[0]
    await client.query(
      `INSERT INTO projects (id, name, owner_id, is_personal, created_by)
       VALUES ($1, 'Personal', $2, true, $2)
       ON CONFLICT (id) DO NOTHING`,
      [`personal_${created.id}`, created.id]
    )
    await client.query('COMMIT')
    return created
  } catch (err) {
    try {
      await client.query('ROLLBACK')
    } catch {
      // ignore
    }
    throw err
  } finally {
    client.release()
  }
}

export async function listUsers(options?: { excludeSuperAdmin?: boolean }): Promise<PublicUserRecord[]> {
  if (useMemoryFallback || !pool) {
    return Array.from(memUsers.values())
      .filter((u) => !options?.excludeSuperAdmin || u.role !== 'super_admin')
      .sort((a, b) => b.created_at.getTime() - a.created_at.getTime())
      .map(({ password_hash: _ph, ...pub }) => pub)
  }
  const whereSql = options?.excludeSuperAdmin ? `WHERE role <> 'super_admin'` : ''
  const res = await pool.query<PublicUserRecord>(
    `SELECT id, email, name, role, is_active, must_change_password, uses_default_password, failed_login_count, locked_until,
            status, blocked_at, blocked_by, admin_id, scope_mode, created_at, updated_at
     FROM users ${whereSql} ORDER BY created_at DESC`
  )
  return res.rows
}

export async function updateUser(
  userId: string,
  updates: { name?: string; role?: 'admin' | 'manager' | 'user'; is_active?: boolean }
): Promise<PublicUserRecord | null> {
  if (useMemoryFallback || !pool) {
    const existing = memUsers.get(userId)
    if (!existing) return null
    if (updates.name !== undefined) existing.name = updates.name.trim()
    if (updates.role !== undefined) existing.role = updates.role
    if (updates.is_active !== undefined) existing.is_active = updates.is_active
    existing.updated_at = new Date()
    const { password_hash: _ph, ...pub } = existing
    return pub
  }
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const res = await client.query<PublicUserRecord>(
      `UPDATE users
       SET name = COALESCE($2, name),
           role = COALESCE($3, role),
           is_active = COALESCE($4, is_active),
           updated_at = NOW()
       WHERE id = $1
       RETURNING id, email, name, role, is_active, must_change_password, failed_login_count, locked_until,
                 status, blocked_at, blocked_by, admin_id, scope_mode, created_at, updated_at`,
      [userId, updates.name?.trim() ?? null, updates.role ?? null, updates.is_active ?? null]
    )
    if (!res.rows[0]) {
      await client.query('ROLLBACK')
      return null
    }
    if (updates.is_active === false) {
      await client.query(
        `UPDATE refresh_tokens SET revoked_at = COALESCE(revoked_at, NOW()) WHERE user_id = $1`,
        [userId]
      )
    }
    await client.query('COMMIT')
    return res.rows[0]
  } catch (err) {
    try {
      await client.query('ROLLBACK')
    } catch {
      // ignore
    }
    throw err
  } finally {
    client.release()
  }
}

export async function resetUserPassword(
  userId: string,
  newPasswordHash: string | null,
  useDefaultPassword: boolean = false
): Promise<boolean> {
  if (!pool) throw new Error('PostgreSQL is required for user management')
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const res = await client.query(
      `UPDATE users
       SET password_hash = $2,
           uses_default_password = $3,
           must_change_password = false,
           failed_login_count = 0,
           locked_until = NULL,
           updated_at = NOW()
       WHERE id = $1`,
      [userId, useDefaultPassword ? null : newPasswordHash, useDefaultPassword]
    )
    if (res.rowCount === 0) {
      await client.query('ROLLBACK')
      return false
    }
    await client.query(
      `UPDATE refresh_tokens SET revoked_at = COALESCE(revoked_at, NOW()) WHERE user_id = $1`,
      [userId]
    )
    await client.query('COMMIT')
    return true
  } catch (err) {
    try {
      await client.query('ROLLBACK')
    } catch {
      // ignore
    }
    throw err
  } finally {
    client.release()
  }
}

export async function getDefaultPasswordHash(): Promise<string | null> {
  if (!pool) return null
  const res = await pool.query<{ value: string }>(
    `SELECT value FROM system_settings WHERE key = 'default_password_hash' LIMIT 1`
  )
  return res.rows[0]?.value ?? null
}

export async function getDefaultPasswordStatus(): Promise<{ isSet: boolean; updatedAt: string | null }> {
  if (!pool) return { isSet: false, updatedAt: null }
  const res = await pool.query<{ updated_at: Date }>(
    `SELECT updated_at FROM system_settings WHERE key = 'default_password_hash' LIMIT 1`
  )
  if ((res.rowCount ?? 0) === 0) {
    return { isSet: false, updatedAt: null }
  }
  return {
    isSet: true,
    updatedAt: res.rows[0].updated_at ? new Date(res.rows[0].updated_at).toISOString() : null
  }
}

export async function setDefaultPasswordSetting(input: {
  actorId: string
  passwordHash: string
  signOutUsers: boolean
}): Promise<{ isSet: true; updatedAt: string }> {
  if (!pool) throw new Error('PostgreSQL is required for default password settings')
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const res = await client.query<{ updated_at: Date }>(
      `INSERT INTO system_settings (key, value, updated_by, updated_at)
       VALUES ('default_password_hash', $1, $2, NOW())
       ON CONFLICT (key) DO UPDATE
       SET value = EXCLUDED.value,
           updated_by = EXCLUDED.updated_by,
           updated_at = NOW()
       RETURNING updated_at`,
      [input.passwordHash, input.actorId]
    )

    if (input.signOutUsers) {
      await client.query(
        `UPDATE refresh_tokens
         SET revoked_at = COALESCE(revoked_at, NOW())
         WHERE revoked_at IS NULL
           AND user_id IN (SELECT id FROM users WHERE uses_default_password = true)`
      )
    }

    await client.query(
      `INSERT INTO audit_logs (actor_id, action, target_type, target_id, metadata)
       VALUES ($1, 'default_password.update', 'system_settings', 'default_password_hash', $2::jsonb)`,
      [input.actorId, JSON.stringify({ sign_out_users: input.signOutUsers })]
    )

    await client.query('COMMIT')
    return {
      isSet: true,
      updatedAt: new Date(res.rows[0].updated_at).toISOString()
    }
  } catch (err) {
    try {
      await client.query('ROLLBACK')
    } catch {
      // ignore
    }
    throw err
  } finally {
    client.release()
  }
}

export interface UserProjectItem {
  id: string
  name: string
  is_personal: boolean
  archived: boolean
  my_role: string | null
  updated_at: Date
}

export async function getProjectsForUser(
  userId: string,
  includeArchived: boolean = false
): Promise<UserProjectItem[]> {
  if (!pool) return []
  const archivedFilter = includeArchived ? '' : 'AND p.archived_at IS NULL'
  const res = await pool.query<UserProjectItem>(
    `SELECT p.id, p.name, p.is_personal, (p.archived_at IS NOT NULL) AS archived,
            CASE WHEN p.is_personal THEN 'owner' ELSE pm.role_in_project END AS my_role,
            p.updated_at
     FROM projects p
     LEFT JOIN project_members pm ON pm.project_id = p.id AND pm.user_id = $1
     WHERE (p.is_personal = true AND p.owner_id = $1)
        OR (p.is_personal = false AND pm.user_id IS NOT NULL ${archivedFilter})
     ORDER BY p.is_personal DESC, p.name ASC`,
    [userId]
  )
  return res.rows
}

export async function getAllProjectsForAdmin(): Promise<UserProjectItem[]> {
  if (!pool) return []
  const res = await pool.query<UserProjectItem>(
    `SELECT id, name, is_personal, (archived_at IS NOT NULL) AS archived,
            NULL::text AS my_role, updated_at
     FROM projects
     ORDER BY is_personal DESC, name ASC`
  )
  return res.rows
}

export async function getProjectById(projectId: string): Promise<{
  id: string
  name: string
  owner_id: string | null
  is_personal: boolean
  archived_at: Date | null
  created_by: string | null
  updated_at: Date
} | null> {
  if (!pool) return null
  const res = await pool.query(
    `SELECT id, name, owner_id, is_personal, archived_at, created_by, updated_at
     FROM projects WHERE id = $1 LIMIT 1`,
    [projectId]
  )
  return res.rows[0] || null
}

export async function getProjectMemberRole(
  projectId: string,
  userId: string
): Promise<'member' | 'manager' | null> {
  if (!pool) return null
  const res = await pool.query<{ role_in_project: 'member' | 'manager' }>(
    `SELECT role_in_project FROM project_members WHERE project_id = $1 AND user_id = $2 LIMIT 1`,
    [projectId, userId]
  )
  return res.rows[0]?.role_in_project ?? null
}

export async function isProjectNameTaken(name: string, excludeProjectId?: string): Promise<boolean> {
  if (!pool) return false
  const res = await pool.query<{ id: string }>(
    `SELECT id FROM projects
     WHERE is_personal = false AND archived_at IS NULL AND lower(name) = lower($1)
       AND ($2::varchar IS NULL OR id <> $2)
     LIMIT 1`,
    [name.trim(), excludeProjectId ?? null]
  )
  return res.rows.length > 0
}

export async function createProjectWithManager(name: string, creatorUserId: string) {
  if (!pool) throw new Error('PostgreSQL is required')
  const id = `proj_${crypto.randomUUID()}`
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const projRes = await client.query(
      `INSERT INTO projects (id, name, is_personal, created_by, updated_at)
       VALUES ($1, $2, false, $3, NOW())
       RETURNING id, name, is_personal, (archived_at IS NOT NULL) AS archived, updated_at`,
      [id, name.trim(), creatorUserId]
    )
    await client.query(
      `INSERT INTO project_members (project_id, user_id, role_in_project, added_by)
       VALUES ($1, $2, 'manager', $2)`,
      [id, creatorUserId]
    )
    await client.query('COMMIT')
    return { ...projRes.rows[0], my_role: 'manager' }
  } catch (err) {
    try {
      await client.query('ROLLBACK')
    } catch {
      // ignore
    }
    throw err
  } finally {
    client.release()
  }
}

export async function updateProjectById(
  projectId: string,
  updates: { name?: string; archived?: boolean }
) {
  if (!pool) throw new Error('PostgreSQL is required')
  const archivedClause =
    updates.archived === true
      ? 'archived_at = NOW()'
      : updates.archived === false
        ? 'archived_at = NULL'
        : 'archived_at = archived_at'

  const res = await pool.query(
    `UPDATE projects
     SET name = COALESCE($2, name),
         ${archivedClause},
         updated_at = NOW()
     WHERE id = $1
     RETURNING id, name, is_personal, (archived_at IS NOT NULL) AS archived, updated_at`,
    [projectId, updates.name?.trim() ?? null]
  )
  return res.rows[0] || null
}

export async function listProjectMembers(projectId: string) {
  if (!pool) return []
  const res = await pool.query(
    `SELECT pm.project_id, pm.user_id, u.email, u.name, u.role AS global_role,
            pm.role_in_project, pm.added_by, pm.created_at
     FROM project_members pm
     JOIN users u ON u.id = pm.user_id
     WHERE pm.project_id = $1
     ORDER BY pm.role_in_project ASC, u.name ASC`,
    [projectId]
  )
  return res.rows
}

export async function upsertProjectMember(
  projectId: string,
  userId: string,
  roleInProject: 'member' | 'manager',
  addedBy: string
) {
  if (!pool) throw new Error('PostgreSQL is required')
  const res = await pool.query(
    `INSERT INTO project_members (project_id, user_id, role_in_project, added_by)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (project_id, user_id) DO UPDATE SET
       role_in_project = EXCLUDED.role_in_project,
       added_by = EXCLUDED.added_by
     RETURNING project_id, user_id, role_in_project, added_by, created_at`,
    [projectId, userId, roleInProject, addedBy]
  )
  return res.rows[0]
}

export async function removeProjectMember(
  projectId: string,
  targetUserId: string,
  callerIsAdmin: boolean
): Promise<{ removed: boolean; reason?: 'not_found' | 'last_manager' }> {
  if (!pool) throw new Error('PostgreSQL is required')
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const targetRes = await client.query<{ role_in_project: string }>(
      `SELECT role_in_project FROM project_members WHERE project_id = $1 AND user_id = $2 FOR UPDATE`,
      [projectId, targetUserId]
    )
    if (!targetRes.rows[0]) {
      await client.query('ROLLBACK')
      return { removed: false, reason: 'not_found' }
    }

    if (!callerIsAdmin && targetRes.rows[0].role_in_project === 'manager') {
      const mgrCountRes = await client.query<{ count: string }>(
        `SELECT COUNT(*) AS count FROM project_members
         WHERE project_id = $1 AND role_in_project = 'manager'`,
        [projectId]
      )
      if (Number(mgrCountRes.rows[0].count) <= 1) {
        await client.query('ROLLBACK')
        return { removed: false, reason: 'last_manager' }
      }
    }

    await client.query(
      `DELETE FROM project_members WHERE project_id = $1 AND user_id = $2`,
      [projectId, targetUserId]
    )
    await client.query('COMMIT')
    return { removed: true }
  } catch (err) {
    try {
      await client.query('ROLLBACK')
    } catch {
      // ignore
    }
    throw err
  } finally {
    client.release()
  }
}

export async function getFlaggedEntriesForProject(projectId: string) {
  if (!pool) return []
  const res = await pool.query(
    `SELECT t.id, t.user_id, u.name AS user_name, t.started_at, t.duration_ms,
            t.flag_reason, t.original_project_id
     FROM time_entries t
     LEFT JOIN users u ON u.id = t.user_id
     WHERE t.project_id = $1 AND t.flag_reason IS NOT NULL
     ORDER BY t.started_at DESC`,
    [projectId]
  )
  return res.rows
}

export async function revokeDevice(deviceId: string): Promise<boolean> {
  if (!pool) throw new Error('PostgreSQL is required for device revocation')
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const res = await client.query(
      `UPDATE devices SET revoked_at = COALESCE(revoked_at, NOW()) WHERE id = $1`,
      [deviceId]
    )
    if (res.rowCount === 0) {
      await client.query('ROLLBACK')
      return false
    }
    await client.query(
      `UPDATE refresh_tokens SET revoked_at = COALESCE(revoked_at, NOW()) WHERE device_id = $1`,
      [deviceId]
    )
    await client.query('COMMIT')
    return true
  } catch (err) {
    try {
      await client.query('ROLLBACK')
    } catch {
      // ignore
    }
    throw err
  } finally {
    client.release()
  }
}
