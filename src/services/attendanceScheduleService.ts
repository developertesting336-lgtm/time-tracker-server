// server/src/services/attendanceScheduleService.ts
// Reads and updates the singleton organization attendance schedule.

import { getPool } from '../db.js'
import type { UpdateAttendanceScheduleInput } from '../types.js'
import { recordAuditLog } from './auditService.js'

export interface AttendanceSchedule {
  start_time: string
  end_time: string
  grace_minutes: number
  working_days: number[]
  timezone: string
  standard_daily_minutes: number
  min_entry_seconds: number
  updated_at: string | null
}

export const DEFAULT_ATTENDANCE_SCHEDULE: AttendanceSchedule = {
  start_time: '09:00',
  end_time: '18:00',
  grace_minutes: 15,
  working_days: [1, 2, 3, 4, 5],
  timezone: 'Asia/Kolkata',
  standard_daily_minutes: 480,
  min_entry_seconds: 60,
  updated_at: null
}

interface AttendanceScheduleRow {
  start_time: string
  end_time: string
  grace_minutes: number
  working_days: number[]
  timezone: string
  standard_daily_minutes: number
  min_entry_seconds: number
  updated_at: Date | string
}

function normalizeTimeHhMm(value: string): string {
  return String(value).trim().slice(0, 5)
}

export function normalizeScheduleTimezone(tz: string): string {
  const trimmed = String(tz).trim()
  if (trimmed === 'Asia/Calcutta') return 'Asia/Kolkata'
  return trimmed || 'Asia/Kolkata'
}

export function normalizeWorkingDays(raw: unknown): number[] {
  let items: unknown[] = []
  if (Array.isArray(raw)) {
    items = raw
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim().replace(/^\{|\}$/g, '')
    if (trimmed.length > 0) {
      items = trimmed.split(',')
    }
  }
  const normalized = Array.from(
    new Set(
      items
        .map((v) => Number(String(v).trim()))
        .filter((n) => Number.isInteger(n) && n >= 1 && n <= 7)
    )
  )
  return normalized.length > 0 ? normalized : [1, 2, 3, 4, 5]
}

function mapRowToSchedule(row: AttendanceScheduleRow): AttendanceSchedule {
  return {
    start_time: normalizeTimeHhMm(row.start_time),
    end_time: normalizeTimeHhMm(row.end_time),
    grace_minutes: Number(row.grace_minutes),
    working_days: normalizeWorkingDays(row.working_days),
    timezone: normalizeScheduleTimezone(row.timezone),
    standard_daily_minutes: Number(row.standard_daily_minutes),
    min_entry_seconds: Number(row.min_entry_seconds),
    updated_at: row.updated_at ? new Date(row.updated_at).toISOString() : null
  }
}

export async function getSchedule(): Promise<AttendanceSchedule> {
  const pool = getPool()
  if (!pool) {
    throw new Error('Attendance schedule requires PostgreSQL')
  }
  const res = await pool.query<AttendanceScheduleRow>(
    `SELECT start_time::text AS start_time,
            end_time::text AS end_time,
            grace_minutes,
            working_days,
            timezone,
            standard_daily_minutes,
            min_entry_seconds,
            updated_at
     FROM attendance_schedules
     WHERE id = 1
     LIMIT 1`
  )
  const row = res.rows[0]
  if (!row) {
    return {
      ...DEFAULT_ATTENDANCE_SCHEDULE,
      working_days: [...DEFAULT_ATTENDANCE_SCHEDULE.working_days]
    }
  }
  return mapRowToSchedule(row)
}

export async function updateSchedule(
  input: UpdateAttendanceScheduleInput,
  actorId: string
): Promise<AttendanceSchedule> {
  const pool = getPool()
  if (!pool) {
    throw new Error('Attendance schedule requires PostgreSQL')
  }

  const previous = await getSchedule()
  const sortedDays = normalizeWorkingDays(input.working_days).sort((a, b) => a - b)
  const normalizedTimezone = normalizeScheduleTimezone(input.timezone)

  const res = await pool.query<AttendanceScheduleRow>(
    `INSERT INTO attendance_schedules (
       id, start_time, end_time, grace_minutes, working_days, timezone,
       standard_daily_minutes, min_entry_seconds, updated_by, updated_at
     ) VALUES (1, $1::time, $2::time, $3, $4::smallint[], $5, $6, $7, $8, NOW())
     ON CONFLICT (id) DO UPDATE SET
       start_time = EXCLUDED.start_time,
       end_time = EXCLUDED.end_time,
       grace_minutes = EXCLUDED.grace_minutes,
       working_days = EXCLUDED.working_days,
       timezone = EXCLUDED.timezone,
       standard_daily_minutes = EXCLUDED.standard_daily_minutes,
       min_entry_seconds = EXCLUDED.min_entry_seconds,
       updated_by = EXCLUDED.updated_by,
       updated_at = NOW()
     RETURNING start_time::text AS start_time,
               end_time::text AS end_time,
               grace_minutes,
               working_days,
               timezone,
               standard_daily_minutes,
               min_entry_seconds,
               updated_at`,
    [
      input.start_time,
      input.end_time,
      input.grace_minutes,
      sortedDays,
      normalizedTimezone,
      input.standard_daily_minutes,
      input.min_entry_seconds,
      actorId
    ]
  )

  const updated = mapRowToSchedule(res.rows[0])

  await recordAuditLog({
    actorId,
    action: 'attendance.schedule.update',
    targetType: 'attendance_schedule',
    targetId: '1',
    metadata: {
      old: previous,
      new: updated
    }
  })

  return updated
}
