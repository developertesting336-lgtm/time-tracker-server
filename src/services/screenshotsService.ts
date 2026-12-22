// server/src/services/screenshotsService.ts
// Database operations for screenshot settings, consent, metadata, access logging, and retention.

import { getPool } from '../db.js'
import {
  getScreenshotConsentVersion,
  getScreenshotMaxPerUser,
  getScreenshotRetentionDays
} from '../config.js'
import { getScreenshotStorage } from './screenshotStorage.js'
import { canAccessUserInAssignedScope } from './scopeService.js'
import type { AdminScopeMode, UserRole } from '../types.js'

export interface ScreenshotSettingsView {
  enabled: boolean
  interval_minutes: number
  consent_version_required: number
  consent_accepted: boolean
  max_per_user: number
}

export async function getUserScreenshotSettings(userId: string): Promise<ScreenshotSettingsView> {
  const pool = getPool()!
  const consentVersion = getScreenshotConsentVersion()

  const [settingsRes, consentRes] = await Promise.all([
    pool.query<{ enabled: boolean; interval_minutes: number }>(
      `SELECT enabled, interval_minutes FROM screenshot_settings WHERE user_id = $1 LIMIT 1`,
      [userId]
    ),
    pool.query(
      `SELECT 1 FROM screenshot_consents WHERE user_id = $1 AND consent_version = $2 LIMIT 1`,
      [userId, consentVersion]
    )
  ])

  const row = settingsRes.rows[0]
  return {
    enabled: row ? Boolean(row.enabled) : false,
    interval_minutes: row ? Number(row.interval_minutes) : 10,
    consent_version_required: consentVersion,
    consent_accepted: (consentRes.rowCount ?? 0) > 0,
    max_per_user: getScreenshotMaxPerUser()
  }
}

export async function recordUserScreenshotConsent(
  userId: string
): Promise<{ consent_version: number; accepted: boolean; accepted_at: Date }> {
  const pool = getPool()!
  const consentVersion = getScreenshotConsentVersion()
  const res = await pool.query<{ accepted_at: Date }>(
    `INSERT INTO screenshot_consents (user_id, consent_version)
     VALUES ($1, $2)
     ON CONFLICT (user_id, consent_version) DO UPDATE SET
       consent_version = EXCLUDED.consent_version
     RETURNING accepted_at`,
    [userId, consentVersion]
  )
  return {
    consent_version: consentVersion,
    accepted: true,
    accepted_at: res.rows[0].accepted_at
  }
}

export async function upsertAdminScreenshotSettings(params: {
  targetUserId: string
  enabled: boolean
  intervalMinutes?: number
  updatedBy: string
}) {
  const pool = getPool()!
  const interval = params.intervalMinutes ?? 10
  const res = await pool.query<{
    user_id: string
    enabled: boolean
    interval_minutes: number
    updated_by: string | null
    updated_at: Date
  }>(
    `INSERT INTO screenshot_settings (user_id, enabled, interval_minutes, updated_by, updated_at)
     VALUES ($1, $2, $3, $4, NOW())
     ON CONFLICT (user_id) DO UPDATE SET
       enabled = EXCLUDED.enabled,
       interval_minutes = COALESCE($5, screenshot_settings.interval_minutes),
       updated_by = EXCLUDED.updated_by,
       updated_at = NOW()
     RETURNING user_id, enabled, interval_minutes, updated_by, updated_at`,
    [
      params.targetUserId,
      params.enabled,
      interval,
      params.updatedBy,
      params.intervalMinutes ?? null
    ]
  )
  return res.rows[0]
}

export interface ScreenshotRecord {
  id: string
  entry_id: string | null
  user_id: string
  captured_at: Date
  storage_path: string
  size_bytes: number
  width: number | null
  height: number | null
  created_at: Date
}

export async function getScreenshotById(id: string): Promise<ScreenshotRecord | null> {
  const pool = getPool()!
  const res = await pool.query<ScreenshotRecord>(
    `SELECT id, entry_id, user_id, captured_at, storage_path, size_bytes, width, height, created_at
     FROM screenshots WHERE id = $1 LIMIT 1`,
    [id]
  )
  return res.rows[0] ?? null
}

export async function getTimeEntryForScreenshot(entryId: string): Promise<{
  id: string
  user_id: string | null
  status: string
  started_at: Date
  ended_at: Date | null
} | null> {
  const pool = getPool()!
  const res = await pool.query<{
    id: string
    user_id: string | null
    status: string
    started_at: Date
    ended_at: Date | null
  }>(`SELECT id, user_id, status, started_at, ended_at FROM time_entries WHERE id = $1 LIMIT 1`, [
    entryId
  ])
  return res.rows[0] ?? null
}

export type InsertScreenshotWithCapResult =
  | { status: 'inserted'; row: ScreenshotRecord }
  | { status: 'deduplicated'; row: ScreenshotRecord }
  | { status: 'forbidden_existing' }
  | { status: 'limit_reached'; count: number; max: number }

export async function insertScreenshotWithCapAndUpload(params: {
  id: string
  entryId: string | null
  userId: string
  capturedAt: Date
  storagePath: string
  sizeBytes: number
  width: number | null
  height: number | null
  imageBuffer: Buffer
  requestId?: string | null
  maxPerUser?: number
}): Promise<InsertScreenshotWithCapResult> {
  const pool = getPool()!
  const max = params.maxPerUser ?? getScreenshotMaxPerUser()
  const client = await pool.connect()

  try {
    await client.query('BEGIN')
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [params.userId])

    const existingRes = await client.query<ScreenshotRecord>(
      `SELECT id, entry_id, user_id, captured_at, storage_path, size_bytes, width, height, created_at
       FROM screenshots WHERE id = $1 LIMIT 1`,
      [params.id]
    )
    if (existingRes.rows[0]) {
      const existing = existingRes.rows[0]
      await client.query('COMMIT')
      if (existing.user_id !== params.userId) {
        return { status: 'forbidden_existing' }
      }
      return { status: 'deduplicated', row: existing }
    }

    const countRes = await client.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM screenshots WHERE user_id = $1`,
      [params.userId]
    )
    const count = Number(countRes.rows[0]?.count ?? 0)

    if (count + 1 > max) {
      if (params.requestId) {
        await client.query(
          `UPDATE screenshot_requests
           SET status = 'failed', failure_reason = 'LIMIT_REACHED', completed_at = NOW()
           WHERE id = $1 AND user_id = $2 AND status = 'pending'`,
          [params.requestId, params.userId]
        )
      }
      await client.query('COMMIT')
      return { status: 'limit_reached', count, max }
    }

    const insertRes = await client.query<ScreenshotRecord>(
      `INSERT INTO screenshots (
         id, entry_id, user_id, captured_at, storage_path, size_bytes, width, height
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING id, entry_id, user_id, captured_at, storage_path, size_bytes, width, height, created_at`,
      [
        params.id,
        params.entryId,
        params.userId,
        params.capturedAt.toISOString(),
        params.storagePath,
        params.sizeBytes,
        params.width,
        params.height
      ]
    )

    await getScreenshotStorage().upload(params.storagePath, params.imageBuffer, 'image/jpeg')

    if (params.requestId) {
      await client.query(
        `UPDATE screenshot_requests
         SET status = 'completed', screenshot_id = $1, completed_at = NOW()
         WHERE id = $2 AND user_id = $3 AND status = 'pending'`,
        [params.id, params.requestId, params.userId]
      )
    }

    await client.query('COMMIT')
    return { status: 'inserted', row: insertRes.rows[0] }
  } catch (err) {
    try {
      await client.query('ROLLBACK')
    } catch {
      // ignore rollback error
    }
    throw err
  } finally {
    client.release()
  }
}

export async function bulkDeleteScreenshots(params: {
  userId: string
  actorUserId: string
  ids?: string[]
  oldest?: number
}): Promise<string[]> {
  const pool = getPool()!
  const storage = getScreenshotStorage()

  let rows: Array<{ id: string; storage_path: string }> = []
  if (params.ids && params.ids.length > 0) {
    const res = await pool.query<{ id: string; storage_path: string }>(
      `SELECT id, storage_path
       FROM screenshots
       WHERE user_id = $1 AND id = ANY($2::uuid[])
       ORDER BY captured_at ASC, created_at ASC`,
      [params.userId, params.ids]
    )
    rows = res.rows
  } else if (params.oldest && params.oldest > 0) {
    const res = await pool.query<{ id: string; storage_path: string }>(
      `SELECT id, storage_path
       FROM screenshots
       WHERE user_id = $1
       ORDER BY captured_at ASC, created_at ASC
       LIMIT $2`,
      [params.userId, params.oldest]
    )
    rows = res.rows
  }

  for (const row of rows) {
    await logScreenshotAccess(row.id, params.actorUserId, 'delete')
    await storage.delete(row.storage_path)
    await deleteScreenshotRow(row.id)
  }

  return rows.map((r) => r.id)
}

export async function canViewScreenshot(
  viewerId: string,
  viewerRole: UserRole,
  targetUserId: string,
  viewerScopeMode: AdminScopeMode = 'all'
): Promise<boolean> {
  if (viewerRole === 'super_admin') return true
  if (viewerRole === 'user') return viewerId === targetUserId
  if (viewerScopeMode === 'assigned') {
    const inAssignedScope = await canAccessUserInAssignedScope(
      viewerId,
      viewerRole,
      targetUserId,
      viewerScopeMode
    )
    if (!inAssignedScope) return false
  }
  if (viewerId !== targetUserId) {
    const pool = getPool()!
    const targetRes = await pool.query<{ role: UserRole }>(
      `SELECT role FROM users WHERE id = $1 LIMIT 1`,
      [targetUserId]
    )
    if (targetRes?.rows?.[0]?.role === 'super_admin') {
      return false
    }
  }
  if (viewerRole === 'admin') return true
  // manager: only users in projects they manage
  const pool = getPool()!
  const res = await pool.query(
    `SELECT 1
     FROM project_members pm_mgr
     JOIN project_members pm_usr ON pm_usr.project_id = pm_mgr.project_id
     WHERE pm_mgr.user_id = $1
       AND pm_mgr.role_in_project = 'manager'
       AND pm_usr.user_id = $2
     LIMIT 1`,
    [viewerId, targetUserId]
  )
  return (res.rowCount ?? 0) > 0
}

export async function listScreenshots(filter: {
  viewerId: string
  viewerRole: UserRole
  viewerScopeMode?: AdminScopeMode
  entryId?: string
  userId?: string
  from: Date
  to: Date
  limit: number
  offset: number
}) {
  const pool = getPool()!
  const conditions: string[] = ['s.captured_at >= $1', 's.captured_at <= $2']
  const params: unknown[] = [filter.from.toISOString(), filter.to.toISOString()]

  if (filter.entryId) {
    params.push(filter.entryId)
    conditions.push(`s.entry_id = $${params.length}`)
  }
  if (filter.userId) {
    params.push(filter.userId)
    conditions.push(`s.user_id = $${params.length}`)
  }

  if (filter.viewerRole === 'user') {
    params.push(filter.viewerId)
    conditions.push(`s.user_id = $${params.length}`)
  } else if (filter.viewerRole === 'manager') {
    params.push(filter.viewerId)
    conditions.push(
      `EXISTS (
        SELECT 1
        FROM project_members pm_mgr
        JOIN project_members pm_usr ON pm_usr.project_id = pm_mgr.project_id
        WHERE pm_mgr.user_id = $${params.length}
          AND pm_mgr.role_in_project = 'manager'
          AND pm_usr.user_id = s.user_id
      )`
    )
  }

  if (filter.viewerRole !== 'super_admin') {
    conditions.push(
      `EXISTS (SELECT 1 FROM users u_vis WHERE u_vis.id = s.user_id AND u_vis.role <> 'super_admin')`
    )
  }

  if (filter.viewerRole !== 'super_admin' && filter.viewerScopeMode === 'assigned') {
    params.push(filter.viewerId)
    conditions.push(
      `(s.user_id = $${params.length} OR EXISTS (SELECT 1 FROM users u_scope WHERE u_scope.id = s.user_id AND u_scope.admin_id = $${params.length}))`
    )
  }

  const whereSql = `WHERE ${conditions.join(' AND ')}`
  const limitParam = `$${params.length + 1}`
  const offsetParam = `$${params.length + 2}`

  const [countRes, rowsRes] = await Promise.all([
    pool.query<{ total: number }>(
      `SELECT COUNT(*)::int AS total FROM screenshots s ${whereSql}`,
      params
    ),
    pool.query(
      `SELECT s.id, s.entry_id, s.user_id, u.name AS user_name, s.captured_at,
              s.size_bytes, s.width, s.height, s.created_at
       FROM screenshots s
       LEFT JOIN users u ON u.id = s.user_id
       ${whereSql}
       ORDER BY s.captured_at DESC
       LIMIT ${limitParam} OFFSET ${offsetParam}`,
      [...params, filter.limit, filter.offset]
    )
  ])

  return {
    from: filter.from.toISOString(),
    to: filter.to.toISOString(),
    total: Number(countRes.rows[0]?.total ?? 0),
    limit: filter.limit,
    offset: filter.offset,
    max_per_user: getScreenshotMaxPerUser(),
    items: rowsRes.rows
  }
}

export async function logScreenshotAccess(
  screenshotId: string | null,
  viewerUserId: string,
  action: 'url' | 'delete' | 'download' | 'download_all' | 'request',
  requestId: string | null = null
): Promise<void> {
  const pool = getPool()!
  await pool.query(
    `INSERT INTO screenshot_access_log (screenshot_id, viewer_user_id, action, request_id)
     VALUES ($1, $2, $3, $4)`,
    [screenshotId, viewerUserId, action, requestId]
  )
}

export interface ScreenshotRequestRecord {
  id: string
  user_id: string
  requested_by: string | null
  status: 'pending' | 'completed' | 'expired' | 'failed'
  failure_reason: string | null
  created_at: Date
  expires_at: Date
  completed_at: Date | null
  screenshot_id: string | null
}

const REQUEST_SELECT_COLS =
  'id, user_id, requested_by, status, failure_reason, created_at, expires_at, completed_at, screenshot_id'

export async function expireStaleScreenshotRequests(userId?: string): Promise<number> {
  const pool = getPool()!
  const res = userId
    ? await pool.query(
        `UPDATE screenshot_requests
         SET status = 'expired'
         WHERE user_id = $1 AND status = 'pending' AND expires_at <= NOW()`,
        [userId]
      )
    : await pool.query(
        `UPDATE screenshot_requests
         SET status = 'expired'
         WHERE status = 'pending' AND expires_at <= NOW()`
      )
  return res.rowCount ?? 0
}

export async function createOrReuseScreenshotRequest(params: {
  userId: string
  requestedBy: string
}): Promise<{ request: ScreenshotRequestRecord; created: boolean }> {
  const pool = getPool()!
  await expireStaleScreenshotRequests(params.userId)
  const existing = await pool.query<ScreenshotRequestRecord>(
    `SELECT ${REQUEST_SELECT_COLS}
     FROM screenshot_requests
     WHERE user_id = $1 AND status = 'pending' AND expires_at > NOW()
     ORDER BY created_at DESC
     LIMIT 1`,
    [params.userId]
  )
  if (existing.rows[0]) {
    return { request: existing.rows[0], created: false }
  }

  const inserted = await pool.query<ScreenshotRequestRecord>(
    `INSERT INTO screenshot_requests (user_id, requested_by, status)
     VALUES ($1, $2, 'pending')
     RETURNING ${REQUEST_SELECT_COLS}`,
    [params.userId, params.requestedBy]
  )
  return { request: inserted.rows[0], created: true }
}

export async function getPendingScreenshotRequestsForUser(
  userId: string
): Promise<ScreenshotRequestRecord[]> {
  const pool = getPool()!
  await expireStaleScreenshotRequests(userId)
  const res = await pool.query<ScreenshotRequestRecord>(
    `SELECT ${REQUEST_SELECT_COLS}
     FROM screenshot_requests
     WHERE user_id = $1 AND status = 'pending' AND expires_at > NOW()
     ORDER BY created_at ASC`,
    [userId]
  )
  return res.rows
}

export async function getScreenshotRequestById(
  id: string
): Promise<ScreenshotRequestRecord | null> {
  const pool = getPool()!
  await pool.query(
    `UPDATE screenshot_requests
     SET status = 'expired'
     WHERE id = $1 AND status = 'pending' AND expires_at <= NOW()`,
    [id]
  )
  const res = await pool.query<ScreenshotRequestRecord>(
    `SELECT ${REQUEST_SELECT_COLS}
     FROM screenshot_requests
     WHERE id = $1
     LIMIT 1`,
    [id]
  )
  return res.rows[0] ?? null
}

export async function expireScreenshotRequestById(
  id: string
): Promise<ScreenshotRequestRecord | null> {
  const pool = getPool()!
  const res = await pool.query<ScreenshotRequestRecord>(
    `UPDATE screenshot_requests
     SET status = 'expired'
     WHERE id = $1 AND status = 'pending'
     RETURNING ${REQUEST_SELECT_COLS}`,
    [id]
  )
  if (res.rows[0]) return res.rows[0]
  return getScreenshotRequestById(id)
}

export type ScreenshotFailureReasonCode =
  | 'locked_or_asleep'
  | 'capture_failed'
  | 'capture_timeout'
  | 'upload_timeout'
  | 'capture_empty'
  | 'upload_rejected'
  | 'entry_not_synced'

export const SCREENSHOT_FAILURE_REASON_MESSAGES: Record<ScreenshotFailureReasonCode, string> = {
  locked_or_asleep: "User's PC is locked or asleep",
  capture_failed: "Screenshot could not be captured on the user's device",
  capture_timeout: "The user's device took too long to capture the screenshot",
  upload_timeout: "The user's device took too long to upload the screenshot",
  capture_empty: "The user's device returned an empty screen capture",
  upload_rejected: 'The server rejected the screenshot upload',
  entry_not_synced: 'The active time entry has not synced to the server yet'
}

export interface ScreenshotFailureDetail {
  status: number
  code: string
}

export async function failScreenshotRequestById(
  id: string,
  userId: string,
  reason: ScreenshotFailureReasonCode,
  detail?: ScreenshotFailureDetail
): Promise<ScreenshotRequestRecord | null> {
  const pool = getPool()!
  let failureReasonText = SCREENSHOT_FAILURE_REASON_MESSAGES[reason]
  if (detail) {
    const safeCode = detail.code.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 60)
    failureReasonText = safeCode
      ? `${failureReasonText} (HTTP ${detail.status} ${safeCode})`
      : `${failureReasonText} (HTTP ${detail.status})`
  }
  const res = await pool.query<ScreenshotRequestRecord>(
    `UPDATE screenshot_requests
     SET status = 'failed',
         failure_reason = $3,
         completed_at = NOW()
     WHERE id = $1 AND user_id = $2 AND status = 'pending' AND expires_at > NOW()
     RETURNING ${REQUEST_SELECT_COLS}`,
    [id, userId, failureReasonText]
  )
  if (res.rows[0]) return res.rows[0]

  const existing = await getScreenshotRequestById(id)
  if (!existing || existing.user_id !== userId) {
    return null
  }
  return existing
}

export function buildScreenshotDownloadFilename(
  userEmailOrName: string | null | undefined,
  capturedAt: Date,
  dedupeSuffix?: string
): string {
  const rawBase = userEmailOrName?.includes('@')
    ? userEmailOrName.split('@')[0]
    : userEmailOrName || 'user'
  const safeUser = rawBase.replace(/[^a-zA-Z0-9_-]/g, '_').replace(/_+/g, '_').slice(0, 40) || 'user'
  const yyyy = capturedAt.getUTCFullYear()
  const mm = String(capturedAt.getUTCMonth() + 1).padStart(2, '0')
  const dd = String(capturedAt.getUTCDate()).padStart(2, '0')
  const hh = String(capturedAt.getUTCHours()).padStart(2, '0')
  const min = String(capturedAt.getUTCMinutes()).padStart(2, '0')
  const suffix = dedupeSuffix ? `_${dedupeSuffix}` : ''
  return `${safeUser}_${yyyy}-${mm}-${dd}_${hh}-${min}${suffix}.jpg`
}

export async function listAllScreenshotsForUser(userId: string): Promise<ScreenshotRecord[]> {
  const pool = getPool()!
  const res = await pool.query<ScreenshotRecord>(
    `SELECT id, entry_id, user_id, captured_at, storage_path, size_bytes, width, height, created_at
     FROM screenshots
     WHERE user_id = $1
     ORDER BY captured_at DESC, created_at DESC`,
    [userId]
  )
  return res.rows
}

export async function deleteScreenshotRow(id: string): Promise<void> {
  const pool = getPool()!
  await pool.query(`DELETE FROM screenshots WHERE id = $1`, [id])
}

export async function purgeExpiredScreenshots(
  retentionDays: number = getScreenshotRetentionDays(),
  batchSize: number = 100
): Promise<{ deletedCount: number }> {
  const pool = getPool()!
  const storage = getScreenshotStorage()
  let deletedCount = 0

  while (true) {
    const batchRes = await pool.query<{ id: string; storage_path: string }>(
      `SELECT id, storage_path
       FROM screenshots
       WHERE captured_at < NOW() - make_interval(days => $1)
       ORDER BY captured_at ASC
       LIMIT $2`,
      [retentionDays, batchSize]
    )

    if (batchRes.rows.length === 0) break

    for (const row of batchRes.rows) {
      await storage.delete(row.storage_path)
    }

    const ids = batchRes.rows.map((r) => r.id)
    await pool.query(`DELETE FROM screenshots WHERE id = ANY($1::uuid[])`, [ids])
    deletedCount += ids.length

    if (batchRes.rows.length < batchSize) break
  }

  return { deletedCount }
}

export async function deleteUserScreenshots(
  userId: string,
  batchSize: number = 100
): Promise<{ deletedCount: number }> {
  const pool = getPool()!
  const storage = getScreenshotStorage()
  let deletedCount = 0

  while (true) {
    const batchRes = await pool.query<{ id: string; storage_path: string }>(
      `SELECT id, storage_path
       FROM screenshots
       WHERE user_id = $1
       LIMIT $2`,
      [userId, batchSize]
    )

    if (batchRes.rows.length === 0) break

    for (const row of batchRes.rows) {
      await storage.delete(row.storage_path)
    }

    const ids = batchRes.rows.map((r) => r.id)
    await pool.query(`DELETE FROM screenshots WHERE id = ANY($1::uuid[])`, [ids])
    deletedCount += ids.length

    if (batchRes.rows.length < batchSize) break
  }

  return { deletedCount }
}
