// server/src/services/screenshotsService.ts
// Database operations for screenshot settings, consent, metadata, access logging, and retention.

import { getPool } from '../db.js'
import { getScreenshotConsentVersion } from '../config.js'

export interface ScreenshotSettingsView {
  enabled: boolean
  interval_minutes: number
  consent_version_required: number
  consent_accepted: boolean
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
    consent_accepted: (consentRes.rowCount ?? 0) > 0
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
  entry_id: string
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
} | null> {
  const pool = getPool()!
  const res = await pool.query<{
    id: string
    user_id: string | null
    status: string
    started_at: Date
  }>(`SELECT id, user_id, status, started_at FROM time_entries WHERE id = $1 LIMIT 1`, [entryId])
  return res.rows[0] ?? null
}

export async function insertScreenshotRecord(params: {
  id: string
  entryId: string
  userId: string
  capturedAt: Date
  storagePath: string
  sizeBytes: number
  width: number | null
  height: number | null
}): Promise<{ row: ScreenshotRecord; inserted: boolean }> {
  const pool = getPool()!
  const res = await pool.query<ScreenshotRecord>(
    `INSERT INTO screenshots (
       id, entry_id, user_id, captured_at, storage_path, size_bytes, width, height
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (id) DO NOTHING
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
  if (res.rows[0]) {
    return { row: res.rows[0], inserted: true }
  }
  const existing = await getScreenshotById(params.id)
  return { row: existing!, inserted: false }
}
