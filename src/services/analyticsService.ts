// server/src/services/analyticsService.ts
// Advanced Admin Analytics queries and pure computation helpers.

import { BROWSER_APPS_LIST } from '../constants/browserApps.js'
import { getPool } from '../db.js'
import type { AdminScopeMode, UserRole } from '../types.js'
import {
  computeDailyAttendanceFromAggregates,
  toLocalDateAndSeconds,
  type AttendanceScheduleCalc
} from './attendanceCalc.js'
import {
  loadApprovedLeaveAndHolidaysForRange,
  resolveDayLeaveAndHolidayContext,
  type LeaveAndHolidayLookup
} from './attendanceLeaveHelper.js'
import {
  getSchedule,
  normalizeScheduleTimezone,
  normalizeWorkingDays,
  type AttendanceSchedule
} from './attendanceScheduleService.js'
import { parseUtcDateRange } from './reportsService.js'
import { appendAssignedUserScopeCondition, escapeLikePattern } from './scopeService.js'

export const MAX_ANALYTICS_RANGE_DAYS = 92
export const MAX_COMPARE_USERS = 10
export const MAX_ANALYTICS_LIMIT = 100
export const OVERLOAD_THRESHOLD_RATIO = 1.1

export const ACTIVITY_MOUSE_WEIGHT = 0.6
export const ACTIVITY_INPUT_WEIGHT = 0.4
export const ACTIVITY_TARGET_EVENTS_PER_MIN = 30
export const ACTIVITY_SCORE_LABEL = 'Informational'

const DATE_ONLY_REGEX = /^\d{4}-\d{2}-\d{2}$/

export class AnalyticsServiceError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
    this.name = 'AnalyticsServiceError'
  }
}

export interface ActivityScoreInput {
  activeMs: number
  mouseEvents: number
  keyEvents: number
  hasInputData: boolean
}

/**
 * Pure informational activity score (0..100) from input_buckets counts.
 * Returns null when no input_buckets data exists or active duration is 0.
 */
export function computeInformationalActivityScore(input: ActivityScoreInput): number | null {
  if (!input.hasInputData || input.activeMs <= 0) {
    return null
  }
  const minutes = input.activeMs / 60000
  if (minutes <= 0) return null
  const weightedEvents =
    Math.max(0, input.mouseEvents) * ACTIVITY_MOUSE_WEIGHT +
    Math.max(0, input.keyEvents) * ACTIVITY_INPUT_WEIGHT
  const eventsPerMin = weightedEvents / minutes
  const rawScore = (eventsPerMin / ACTIVITY_TARGET_EVENTS_PER_MIN) * 100
  return Math.max(0, Math.min(100, Math.round(rawScore)))
}

function isValidCalendarDate(yyyyMmDd: string): boolean {
  if (!DATE_ONLY_REGEX.test(yyyyMmDd)) return false
  const [y, m, d] = yyyyMmDd.split('-').map(Number)
  const dt = new Date(Date.UTC(y, m - 1, d))
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d
}

export function addDays(yyyyMmDd: string, delta: number): string {
  const [y, m, d] = yyyyMmDd.split('-').map(Number)
  const dt = new Date(Date.UTC(y, m - 1, d + delta))
  return dt.toISOString().slice(0, 10)
}

function diffDaysInclusive(from: string, to: string): number {
  const [fy, fm, fd] = from.split('-').map(Number)
  const [ty, tm, td] = to.split('-').map(Number)
  const fromMs = Date.UTC(fy, fm - 1, fd)
  const toMs = Date.UTC(ty, tm - 1, td)
  return Math.floor((toMs - fromMs) / 86400000) + 1
}

function getIsoWeekday(yyyyMmDd: string): number {
  const [y, m, d] = yyyyMmDd.split('-').map(Number)
  const jsDay = new Date(Date.UTC(y, m - 1, d)).getUTCDay()
  return jsDay === 0 ? 7 : jsDay
}

function enumerateDays(from: string, to: string): string[] {
  const days: string[] = []
  let cursor = from
  while (cursor <= to) {
    days.push(cursor)
    cursor = addDays(cursor, 1)
  }
  return days
}

export async function loadNormalizedSchedule(): Promise<{
  schedule: AttendanceSchedule
  calcSchedule: AttendanceScheduleCalc
  nowLocal: { date: string; seconds: number }
}> {
  const raw = await getSchedule()
  const schedule: AttendanceSchedule = {
    ...raw,
    working_days: normalizeWorkingDays(raw.working_days),
    timezone: normalizeScheduleTimezone(raw.timezone)
  }
  const calcSchedule: AttendanceScheduleCalc = {
    start_time: schedule.start_time,
    end_time: schedule.end_time,
    grace_minutes: schedule.grace_minutes,
    standard_daily_minutes: schedule.standard_daily_minutes,
    min_entry_seconds: schedule.min_entry_seconds,
    timezone: schedule.timezone
  }
  const nowLocal = toLocalDateAndSeconds(new Date(), schedule.timezone)
  return { schedule, calcSchedule, nowLocal }
}

export function resolveAnalyticsRange(
  rawFrom: string | undefined,
  rawTo: string | undefined,
  timezone: string,
  todayLocal: string
): { from: string; to: string; fromUtc: Date; toUtc: Date } {
  const hasFrom = Boolean(rawFrom && rawFrom.trim())
  const hasTo = Boolean(rawTo && rawTo.trim())

  if (hasFrom !== hasTo) {
    throw new AnalyticsServiceError(400, 'from and to must be provided together')
  }

  let from: string
  let to: string
  if (!hasFrom && !hasTo) {
    to = todayLocal
    from = addDays(todayLocal, -29)
  } else {
    from = rawFrom!.trim()
    to = rawTo!.trim()
    if (!isValidCalendarDate(from) || !isValidCalendarDate(to)) {
      throw new AnalyticsServiceError(400, 'Invalid date (expected YYYY-MM-DD)')
    }
    if (from > to) {
      throw new AnalyticsServiceError(400, 'from date cannot be after to date')
    }
    const span = diffDaysInclusive(from, to)
    if (span > MAX_ANALYTICS_RANGE_DAYS) {
      throw new AnalyticsServiceError(
        400,
        `Date range cannot exceed ${MAX_ANALYTICS_RANGE_DAYS} days`
      )
    }
  }

  const parsed = parseUtcDateRange(from, to, timezone)
  if (!parsed.ok) {
    throw new AnalyticsServiceError(400, parsed.error)
  }

  return { from, to, fromUtc: parsed.from, toUtc: parsed.to }
}

interface DailyAggRow {
  user_id: string
  local_date: string
  first_qualifying_started_at: Date | string | null
  last_qualifying_ended_at: Date | string | null
  all_stopped_duration_ms: string | number
}

function computeOvertimeFromDailyRows(
  userId: string,
  days: string[],
  workingSet: Set<number>,
  todayLocal: string,
  nowLocalSeconds: number,
  calcSchedule: AttendanceScheduleCalc,
  dailyMap: Map<string, DailyAggRow>,
  createdLocalDate?: string | null,
  leaveLookup?: LeaveAndHolidayLookup
): {
  overtimeMs: number
  overtimeDays: number
  daysPresent: number
  lateDays: number
  absences: number
} {
  let overtimeMs = 0
  let overtimeDays = 0
  let daysPresent = 0
  let lateDays = 0
  let absences = 0

  for (const date of days) {
    if (createdLocalDate && date < createdLocalDate) continue
    const isWorkingDay = workingSet.has(getIsoWeekday(date))
    const isFuture = date > todayLocal
    const isToday = date === todayLocal
    const row = dailyMap.get(`${userId}|${date}`)
    const dayCtx = leaveLookup
      ? resolveDayLeaveAndHolidayContext(date, isWorkingDay, userId, leaveLookup)
      : { isHoliday: false, leaveDay: null, expectedFraction: isWorkingDay ? 1 : 0 }

    const result = computeDailyAttendanceFromAggregates({
      date,
      isWorkingDay,
      isFuture,
      isToday,
      nowLocalSeconds,
      firstQualifyingStartedAt: row?.first_qualifying_started_at ?? null,
      lastQualifyingEndedAt: row?.last_qualifying_ended_at ?? null,
      allStoppedDurationMs: Number(row?.all_stopped_duration_ms ?? 0),
      hasOpenEntry: false,
      earliestOpenStartedAt: null,
      isHoliday: dayCtx.isHoliday,
      leaveDay: dayCtx.leaveDay,
      schedule: calcSchedule
    })

    if (result.overtimeMs > 0) {
      overtimeMs += result.overtimeMs
      overtimeDays += 1
    }
    if (
      result.status === 'present' ||
      result.status === 'late' ||
      result.status === 'early_departure' ||
      result.status === 'late_early'
    ) {
      daysPresent += 1
    }
    if (result.isLate) {
      lateDays += 1
    }
    if (result.status === 'absent') {
      absences += 1
    }
  }

  return { overtimeMs, overtimeDays, daysPresent, lateDays, absences }
}

export function buildUserScopeAndSearch(
  viewerId: string,
  viewerRole: UserRole,
  viewerScopeMode: AdminScopeMode,
  q?: string,
  userId?: string
): { whereSql: string; params: unknown[] } {
  const conditions: string[] = [`u.is_active = true`, `u.status = 'active'`]
  const params: unknown[] = []

  appendAssignedUserScopeCondition(
    conditions,
    params,
    'u.id',
    'u.admin_id',
    viewerId,
    viewerRole,
    viewerScopeMode
  )

  if (userId) {
    params.push(userId)
    conditions.push(`u.id = $${params.length}`)
  }

  if (q && q.trim()) {
    params.push(`%${escapeLikePattern(q.trim())}%`)
    conditions.push(`(u.name ILIKE $${params.length} ESCAPE '\\' OR u.email ILIKE $${params.length} ESCAPE '\\')`)
  }

  return { whereSql: conditions.join(' AND '), params }
}

async function fetchDailyAggregatesForUsers(
  userIds: string[],
  fromUtc: Date,
  toUtc: Date,
  timezone: string,
  minEntryMs: number
): Promise<Map<string, DailyAggRow>> {
  const map = new Map<string, DailyAggRow>()
  if (userIds.length === 0) return map
  const pool = getPool()!

  const res = await pool.query<DailyAggRow>(
    `SELECT
       t.user_id,
       TO_CHAR((t.started_at AT TIME ZONE $4)::date, 'YYYY-MM-DD') AS local_date,
       MIN(t.started_at) FILTER (WHERE t.duration_ms >= $5) AS first_qualifying_started_at,
       MAX(t.ended_at) FILTER (WHERE t.duration_ms >= $5) AS last_qualifying_ended_at,
       COALESCE(SUM(t.duration_ms), 0)::bigint AS all_stopped_duration_ms
     FROM time_entries t
     WHERE t.user_id = ANY($1::uuid[])
       AND t.status = 'stopped'
       AND t.ended_at IS NOT NULL
       AND t.started_at >= $2
       AND t.started_at <= $3
     GROUP BY t.user_id, (t.started_at AT TIME ZONE $4)::date`,
    [userIds, fromUtc.toISOString(), toUtc.toISOString(), timezone, minEntryMs]
  )

  for (const row of res.rows) {
    map.set(`${row.user_id}|${row.local_date}`, row)
  }
  return map
}

export interface ProductivityItem {
  user_id: string
  user_name: string
  user_email: string
  total_duration_ms: number
  entries_count: number
  active_days: number
  overtime_ms: number
  has_input_data: boolean
  activity_score: number | null
}

export async function getAnalyticsProductivity(input: {
  viewerId: string
  viewerRole: UserRole
  viewerScopeMode: AdminScopeMode
  from?: string
  to?: string
  q?: string
  sort?: 'duration_desc' | 'duration_asc' | 'name_asc'
  limit: number
  offset: number
}): Promise<{
  from: string
  to: string
  timezone: string
  activity_score_label: string
  total: number
  limit: number
  offset: number
  summary: {
    total_duration_ms: number
    overtime_ms: number
    avg_activity_score: number | null
  }
  items: ProductivityItem[]
}> {
  const pool = getPool()
  if (!pool) throw new AnalyticsServiceError(503, 'Analytics requires PostgreSQL')

  const { schedule, calcSchedule, nowLocal } = await loadNormalizedSchedule()
  const range = resolveAnalyticsRange(input.from, input.to, schedule.timezone, nowLocal.date)
  const { whereSql, params } = buildUserScopeAndSearch(
    input.viewerId,
    input.viewerRole,
    input.viewerScopeMode,
    input.q
  )

  const countRes = await pool.query<{ cnt: string }>(
    `SELECT COUNT(*)::text AS cnt FROM users u WHERE ${whereSql}`,
    params
  )
  const total = Number(countRes.rows[0]?.cnt ?? 0)

  const orderBy =
    input.sort === 'duration_asc'
      ? 'total_duration_ms ASC, u.name ASC, u.id ASC'
      : input.sort === 'name_asc'
        ? 'u.name ASC, u.id ASC'
        : 'total_duration_ms DESC, u.name ASC, u.id ASC'

  const queryParams = [
    ...params,
    range.fromUtc.toISOString(),
    range.toUtc.toISOString(),
    schedule.timezone,
    input.limit,
    input.offset
  ]
  const pFrom = params.length + 1
  const pTo = params.length + 2
  const pTz = params.length + 3
  const pLim = params.length + 4
  const pOff = params.length + 5

  const rowsRes = await pool.query<{
    user_id: string
    user_name: string
    user_email: string
    created_local_date?: string | null
    total_duration_ms: string | number
    entries_count: string | number
    active_days: string | number
    click_count: string | number
    key_count: string | number
    input_bucket_count: string | number
  }>(
    `WITH te AS (
       SELECT
         t.user_id,
         COALESCE(SUM(t.duration_ms), 0)::bigint AS total_duration_ms,
         COUNT(*)::int AS entries_count,
         COUNT(DISTINCT (t.started_at AT TIME ZONE $${pTz})::date)::int AS active_days
       FROM time_entries t
       WHERE t.status = 'stopped'
         AND t.ended_at IS NOT NULL
         AND t.started_at >= $${pFrom}
         AND t.started_at <= $${pTo}
       GROUP BY t.user_id
     ),
     ib AS (
       SELECT
         b.user_id,
         COALESCE(SUM(b.click_count), 0)::bigint AS click_count,
         COALESCE(SUM(b.key_count), 0)::bigint AS key_count,
         COUNT(*)::int AS input_bucket_count
       FROM input_buckets b
       WHERE b.bucket_start >= $${pFrom}
         AND b.bucket_start <= $${pTo}
       GROUP BY b.user_id
     )
     SELECT
       u.id AS user_id,
       u.name AS user_name,
       u.email AS user_email,
       (u.created_at AT TIME ZONE $${pTz})::date::text AS created_local_date,
       COALESCE(te.total_duration_ms, 0)::bigint AS total_duration_ms,
       COALESCE(te.entries_count, 0)::int AS entries_count,
       COALESCE(te.active_days, 0)::int AS active_days,
       COALESCE(ib.click_count, 0)::bigint AS click_count,
       COALESCE(ib.key_count, 0)::bigint AS key_count,
       COALESCE(ib.input_bucket_count, 0)::int AS input_bucket_count
     FROM users u
     LEFT JOIN te ON te.user_id = u.id
     LEFT JOIN ib ON ib.user_id = u.id
     WHERE ${whereSql}
     ORDER BY ${orderBy}
     LIMIT $${pLim} OFFSET $${pOff}`,
    queryParams
  )

  const pageUserIds = rowsRes.rows.map((r) => r.user_id)
  const dailyMap = await fetchDailyAggregatesForUsers(
    pageUserIds,
    range.fromUtc,
    range.toUtc,
    schedule.timezone,
    schedule.min_entry_seconds * 1000
  )
  const days = enumerateDays(range.from, range.to)
  const workingSet = new Set(schedule.working_days)
  const prodLeaveLookup = await loadApprovedLeaveAndHolidaysForRange(
    pool,
    pageUserIds,
    range.from,
    range.to
  )

  let summaryDurationMs = 0
  let summaryOvertimeMs = 0
  let scoreSum = 0
  let scoreCount = 0

  const items: ProductivityItem[] = rowsRes.rows.map((r) => {
    const totalDurationMs = Number(r.total_duration_ms)
    const hasInputData = Number(r.input_bucket_count) > 0
    const activityScore = computeInformationalActivityScore({
      activeMs: totalDurationMs,
      mouseEvents: Number(r.click_count),
      keyEvents: Number(r.key_count),
      hasInputData
    })
    const ot = computeOvertimeFromDailyRows(
      r.user_id,
      days,
      workingSet,
      nowLocal.date,
      nowLocal.seconds,
      calcSchedule,
      dailyMap,
      r.created_local_date,
      prodLeaveLookup
    )

    summaryDurationMs += totalDurationMs
    summaryOvertimeMs += ot.overtimeMs
    if (activityScore !== null) {
      scoreSum += activityScore
      scoreCount += 1
    }

    return {
      user_id: r.user_id,
      user_name: r.user_name,
      user_email: r.user_email,
      total_duration_ms: totalDurationMs,
      entries_count: Number(r.entries_count),
      active_days: Number(r.active_days),
      overtime_ms: ot.overtimeMs,
      has_input_data: hasInputData,
      activity_score: activityScore
    }
  })

  return {
    from: range.from,
    to: range.to,
    timezone: schedule.timezone,
    activity_score_label: ACTIVITY_SCORE_LABEL,
    total,
    limit: input.limit,
    offset: input.offset,
    summary: {
      total_duration_ms: summaryDurationMs,
      overtime_ms: summaryOvertimeMs,
      avg_activity_score: scoreCount > 0 ? Math.round(scoreSum / scoreCount) : null
    },
    items
  }
}

export async function getAnalyticsCompare(input: {
  viewerId: string
  viewerRole: UserRole
  viewerScopeMode: AdminScopeMode
  userIds: string[]
  from?: string
  to?: string
}): Promise<{
  from: string
  to: string
  timezone: string
  activity_score_label: string
  users: Array<{
    user_id: string
    user_name: string
    user_email: string
    total_duration_ms: number
    overtime_ms: number
    days_present: number
    late_days: number
    absences: number
    has_input_data: boolean
    activity_score: number | null
  }>
}> {
  const pool = getPool()
  if (!pool) throw new AnalyticsServiceError(503, 'Analytics requires PostgreSQL')

  const { schedule, calcSchedule, nowLocal } = await loadNormalizedSchedule()
  const range = resolveAnalyticsRange(input.from, input.to, schedule.timezone, nowLocal.date)

  const conditions: string[] = [`u.is_active = true`, `u.status = 'active'`, `u.id = ANY($1::uuid[])`]
  const params: unknown[] = [input.userIds]
  appendAssignedUserScopeCondition(
    conditions,
    params,
    'u.id',
    'u.admin_id',
    input.viewerId,
    input.viewerRole,
    input.viewerScopeMode
  )
  params.push(range.fromUtc.toISOString(), range.toUtc.toISOString(), schedule.timezone)
  const pFrom = params.length - 2
  const pTo = params.length - 1
  const pTz = params.length

  const res = await pool.query<{
    user_id: string
    user_name: string
    user_email: string
    created_local_date?: string | null
    total_duration_ms: string | number
    click_count: string | number
    key_count: string | number
    input_bucket_count: string | number
  }>(
    `WITH te AS (
       SELECT t.user_id, COALESCE(SUM(t.duration_ms), 0)::bigint AS total_duration_ms
       FROM time_entries t
       WHERE t.user_id = ANY($1::uuid[])
         AND t.status = 'stopped'
         AND t.ended_at IS NOT NULL
         AND t.started_at >= $${pFrom}
         AND t.started_at <= $${pTo}
       GROUP BY t.user_id
     ),
     ib AS (
       SELECT
         b.user_id,
         COALESCE(SUM(b.click_count), 0)::bigint AS click_count,
         COALESCE(SUM(b.key_count), 0)::bigint AS key_count,
         COUNT(*)::int AS input_bucket_count
       FROM input_buckets b
       WHERE b.user_id = ANY($1::uuid[])
         AND b.bucket_start >= $${pFrom}
         AND b.bucket_start <= $${pTo}
       GROUP BY b.user_id
     )
     SELECT
       u.id AS user_id,
       u.name AS user_name,
       u.email AS user_email,
       (u.created_at AT TIME ZONE $${pTz})::date::text AS created_local_date,
       COALESCE(te.total_duration_ms, 0)::bigint AS total_duration_ms,
       COALESCE(ib.click_count, 0)::bigint AS click_count,
       COALESCE(ib.key_count, 0)::bigint AS key_count,
       COALESCE(ib.input_bucket_count, 0)::int AS input_bucket_count
     FROM users u
     LEFT JOIN te ON te.user_id = u.id
     LEFT JOIN ib ON ib.user_id = u.id
     WHERE ${conditions.join(' AND ')}
     ORDER BY u.name ASC, u.id ASC`,
    params
  )

  const foundIds = res.rows.map((r) => r.user_id)
  const dailyMap = await fetchDailyAggregatesForUsers(
    foundIds,
    range.fromUtc,
    range.toUtc,
    schedule.timezone,
    schedule.min_entry_seconds * 1000
  )
  const days = enumerateDays(range.from, range.to)
  const workingSet = new Set(schedule.working_days)
  const compareLeaveLookup = await loadApprovedLeaveAndHolidaysForRange(
    pool,
    foundIds,
    range.from,
    range.to
  )

  const users = res.rows.map((r) => {
    const totalDurationMs = Number(r.total_duration_ms)
    const hasInputData = Number(r.input_bucket_count) > 0
    const activityScore = computeInformationalActivityScore({
      activeMs: totalDurationMs,
      mouseEvents: Number(r.click_count),
      keyEvents: Number(r.key_count),
      hasInputData
    })
    const ot = computeOvertimeFromDailyRows(
      r.user_id,
      days,
      workingSet,
      nowLocal.date,
      nowLocal.seconds,
      calcSchedule,
      dailyMap,
      r.created_local_date,
      compareLeaveLookup
    )
    return {
      user_id: r.user_id,
      user_name: r.user_name,
      user_email: r.user_email,
      total_duration_ms: totalDurationMs,
      overtime_ms: ot.overtimeMs,
      days_present: ot.daysPresent,
      late_days: ot.lateDays,
      absences: ot.absences,
      has_input_data: hasInputData,
      activity_score: activityScore
    }
  })

  return {
    from: range.from,
    to: range.to,
    timezone: schedule.timezone,
    activity_score_label: ACTIVITY_SCORE_LABEL,
    users
  }
}

export async function getAnalyticsWorkload(input: {
  viewerId: string
  viewerRole: UserRole
  viewerScopeMode: AdminScopeMode
  from?: string
  to?: string
  q?: string
  limit: number
  offset: number
}): Promise<{
  from: string
  to: string
  timezone: string
  overload_threshold_pct: number
  total: number
  limit: number
  offset: number
  summary: {
    total_users: number
    overloaded_count: number
    normal_count: number
    avg_utilization: number
  }
  items: Array<{
    user_id: string
    user_name: string
    user_email: string
    total_duration_ms: number
    expected_ms: number
    utilization_pct: number
    status: 'overloaded' | 'normal'
  }>
}> {
  const pool = getPool()
  if (!pool) throw new AnalyticsServiceError(503, 'Analytics requires PostgreSQL')

  const { schedule, nowLocal } = await loadNormalizedSchedule()
  const range = resolveAnalyticsRange(input.from, input.to, schedule.timezone, nowLocal.date)
  const { whereSql, params } = buildUserScopeAndSearch(
    input.viewerId,
    input.viewerRole,
    input.viewerScopeMode,
    input.q
  )

  const workingSet = new Set(schedule.working_days)
  const effectiveEnd = range.to > nowLocal.date ? nowLocal.date : range.to

  const countRes = await pool.query<{ cnt: string }>(
    `SELECT COUNT(*)::text AS cnt FROM users u WHERE ${whereSql}`,
    params
  )
  const total = Number(countRes.rows[0]?.cnt ?? 0)

  const queryParams = [
    ...params,
    range.fromUtc.toISOString(),
    range.toUtc.toISOString(),
    schedule.timezone,
    input.limit,
    input.offset
  ]
  const pFrom = params.length + 1
  const pTo = params.length + 2
  const pTz = params.length + 3
  const pLim = params.length + 4
  const pOff = params.length + 5

  const rowsRes = await pool.query<{
    user_id: string
    user_name: string
    user_email: string
    created_local_date?: string | null
    total_duration_ms: string | number
  }>(
    `WITH te AS (
       SELECT t.user_id, COALESCE(SUM(t.duration_ms), 0)::bigint AS total_duration_ms
       FROM time_entries t
       WHERE t.status = 'stopped'
         AND t.ended_at IS NOT NULL
         AND t.started_at >= $${pFrom}
         AND t.started_at <= $${pTo}
       GROUP BY t.user_id
     )
     SELECT
       u.id AS user_id,
       u.name AS user_name,
       u.email AS user_email,
       (u.created_at AT TIME ZONE $${pTz})::date::text AS created_local_date,
       COALESCE(te.total_duration_ms, 0)::bigint AS total_duration_ms
     FROM users u
     LEFT JOIN te ON te.user_id = u.id
     WHERE ${whereSql}
     ORDER BY total_duration_ms DESC, u.name ASC, u.id ASC
     LIMIT $${pLim} OFFSET $${pOff}`,
    queryParams
  )

  const workloadLeaveLookup = await loadApprovedLeaveAndHolidaysForRange(
    pool,
    rowsRes.rows.map((r) => r.user_id),
    range.from,
    effectiveEnd
  )

  let overloadedCount = 0
  let normalCount = 0
  let utilizationSum = 0

  const items = rowsRes.rows.map((r) => {
    const totalDurationMs = Number(r.total_duration_ms)
    const userStart =
      r.created_local_date && r.created_local_date > range.from
        ? r.created_local_date
        : range.from
    const expectedDaysEquivalent =
      userStart <= effectiveEnd
        ? enumerateDays(userStart, effectiveEnd).reduce((sum, d) => {
            const isWorking = workingSet.has(getIsoWeekday(d))
            return (
              sum +
              resolveDayLeaveAndHolidayContext(d, isWorking, r.user_id, workloadLeaveLookup)
                .expectedFraction
            )
          }, 0)
        : 0
    const expectedMs = Math.round(expectedDaysEquivalent * schedule.standard_daily_minutes * 60 * 1000)
    const utilizationPct =
      expectedMs > 0 ? Math.round((totalDurationMs / expectedMs) * 1000) / 10 : 0
    const status: 'overloaded' | 'normal' =
      expectedMs > 0 && totalDurationMs > expectedMs * OVERLOAD_THRESHOLD_RATIO
        ? 'overloaded'
        : 'normal'
    if (status === 'overloaded') overloadedCount += 1
    else normalCount += 1
    utilizationSum += utilizationPct

    return {
      user_id: r.user_id,
      user_name: r.user_name,
      user_email: r.user_email,
      total_duration_ms: totalDurationMs,
      expected_ms: expectedMs,
      utilization_pct: utilizationPct,
      status
    }
  })

  return {
    from: range.from,
    to: range.to,
    timezone: schedule.timezone,
    overload_threshold_pct: Math.round(OVERLOAD_THRESHOLD_RATIO * 100),
    total,
    limit: input.limit,
    offset: input.offset,
    summary: {
      total_users: items.length,
      overloaded_count: overloadedCount,
      normal_count: normalCount,
      avg_utilization: items.length > 0 ? Math.round((utilizationSum / items.length) * 10) / 10 : 0
    },
    items
  }
}

export async function getAnalyticsOvertime(input: {
  viewerId: string
  viewerRole: UserRole
  viewerScopeMode: AdminScopeMode
  from?: string
  to?: string
  q?: string
  limit: number
  offset: number
}): Promise<{
  from: string
  to: string
  timezone: string
  total: number
  limit: number
  offset: number
  summary: {
    total_overtime_ms: number
    users_with_overtime: number
  }
  items: Array<{
    user_id: string
    user_name: string
    user_email: string
    total_duration_ms: number
    regular_ms: number
    overtime_ms: number
    overtime_days: number
  }>
}> {
  const pool = getPool()
  if (!pool) throw new AnalyticsServiceError(503, 'Analytics requires PostgreSQL')

  const { schedule, calcSchedule, nowLocal } = await loadNormalizedSchedule()
  const range = resolveAnalyticsRange(input.from, input.to, schedule.timezone, nowLocal.date)
  const { whereSql, params } = buildUserScopeAndSearch(
    input.viewerId,
    input.viewerRole,
    input.viewerScopeMode,
    input.q
  )

  const countRes = await pool.query<{ cnt: string }>(
    `SELECT COUNT(*)::text AS cnt FROM users u WHERE ${whereSql}`,
    params
  )
  const total = Number(countRes.rows[0]?.cnt ?? 0)

  const queryParams = [
    ...params,
    range.fromUtc.toISOString(),
    range.toUtc.toISOString(),
    schedule.timezone,
    input.limit,
    input.offset
  ]
  const pFrom = params.length + 1
  const pTo = params.length + 2
  const pTz = params.length + 3
  const pLim = params.length + 4
  const pOff = params.length + 5

  const rowsRes = await pool.query<{
    user_id: string
    user_name: string
    user_email: string
    created_local_date?: string | null
    total_duration_ms: string | number
  }>(
    `WITH te AS (
       SELECT t.user_id, COALESCE(SUM(t.duration_ms), 0)::bigint AS total_duration_ms
       FROM time_entries t
       WHERE t.status = 'stopped'
         AND t.ended_at IS NOT NULL
         AND t.started_at >= $${pFrom}
         AND t.started_at <= $${pTo}
       GROUP BY t.user_id
     )
     SELECT
       u.id AS user_id,
       u.name AS user_name,
       u.email AS user_email,
       (u.created_at AT TIME ZONE $${pTz})::date::text AS created_local_date,
       COALESCE(te.total_duration_ms, 0)::bigint AS total_duration_ms
     FROM users u
     LEFT JOIN te ON te.user_id = u.id
     WHERE ${whereSql}
     ORDER BY total_duration_ms DESC, u.name ASC, u.id ASC
     LIMIT $${pLim} OFFSET $${pOff}`,
    queryParams
  )

  const pageUserIds = rowsRes.rows.map((r) => r.user_id)
  const dailyMap = await fetchDailyAggregatesForUsers(
    pageUserIds,
    range.fromUtc,
    range.toUtc,
    schedule.timezone,
    schedule.min_entry_seconds * 1000
  )
  const days = enumerateDays(range.from, range.to)
  const workingSet = new Set(schedule.working_days)
  const otLeaveLookup = await loadApprovedLeaveAndHolidaysForRange(
    pool,
    pageUserIds,
    range.from,
    range.to
  )

  let totalOvertimeMs = 0
  let usersWithOvertime = 0

  const items = rowsRes.rows.map((r) => {
    const totalDurationMs = Number(r.total_duration_ms)
    const ot = computeOvertimeFromDailyRows(
      r.user_id,
      days,
      workingSet,
      nowLocal.date,
      nowLocal.seconds,
      calcSchedule,
      dailyMap,
      r.created_local_date,
      otLeaveLookup
    )
    totalOvertimeMs += ot.overtimeMs
    if (ot.overtimeMs > 0) usersWithOvertime += 1
    return {
      user_id: r.user_id,
      user_name: r.user_name,
      user_email: r.user_email,
      total_duration_ms: totalDurationMs,
      regular_ms: Math.max(0, totalDurationMs - ot.overtimeMs),
      overtime_ms: ot.overtimeMs,
      overtime_days: ot.overtimeDays
    }
  })

  return {
    from: range.from,
    to: range.to,
    timezone: schedule.timezone,
    total,
    limit: input.limit,
    offset: input.offset,
    summary: {
      total_overtime_ms: totalOvertimeMs,
      users_with_overtime: usersWithOvertime
    },
    items
  }
}

function getMondayOfWeek(yyyyMmDd: string): string {
  const wd = getIsoWeekday(yyyyMmDd)
  return addDays(yyyyMmDd, -(wd - 1))
}

export async function getAnalyticsWeekly(input: {
  viewerId: string
  viewerRole: UserRole
  viewerScopeMode: AdminScopeMode
  from?: string
  to?: string
  userId?: string
  limit: number
  offset: number
}): Promise<{
  from: string
  to: string
  timezone: string
  activity_score_label: string
  total: number
  limit: number
  offset: number
  weeks: Array<{
    week_start: string
    week_end: string
    partial: boolean
    total_duration_ms: number
    entries_count: number
    active_users: number
    has_input_data: boolean
    activity_score: number | null
  }>
}> {
  const pool = getPool()
  if (!pool) throw new AnalyticsServiceError(503, 'Analytics requires PostgreSQL')

  const { schedule, nowLocal } = await loadNormalizedSchedule()
  const range = resolveAnalyticsRange(input.from, input.to, schedule.timezone, nowLocal.date)
  const { whereSql, params } = buildUserScopeAndSearch(
    input.viewerId,
    input.viewerRole,
    input.viewerScopeMode,
    undefined,
    input.userId
  )

  const queryParams = [...params, range.fromUtc.toISOString(), range.toUtc.toISOString(), schedule.timezone]
  const pFrom = params.length + 1
  const pTo = params.length + 2
  const pTz = params.length + 3

  const teRes = await pool.query<{
    week_start: string
    total_duration_ms: string | number
    input_users_duration_ms?: string | number
    entries_count: string | number
    active_users: string | number
  }>(
    `SELECT
       TO_CHAR(DATE_TRUNC('week', (t.started_at AT TIME ZONE $${pTz})::date)::date, 'YYYY-MM-DD') AS week_start,
       COALESCE(SUM(t.duration_ms), 0)::bigint AS total_duration_ms,
       COALESCE(
         SUM(t.duration_ms) FILTER (
           WHERE EXISTS (
             SELECT 1
             FROM input_buckets b
             WHERE b.user_id = t.user_id
               AND b.bucket_start >= $${pFrom}
               AND b.bucket_start <= $${pTo}
               AND DATE_TRUNC('week', (b.bucket_start AT TIME ZONE $${pTz})::date)::date =
                   DATE_TRUNC('week', (t.started_at AT TIME ZONE $${pTz})::date)::date
           )
         ),
         0
       )::bigint AS input_users_duration_ms,
       COUNT(*)::int AS entries_count,
       COUNT(DISTINCT t.user_id)::int AS active_users
     FROM time_entries t
     INNER JOIN users u ON u.id = t.user_id
     WHERE ${whereSql}
       AND t.status = 'stopped'
       AND t.ended_at IS NOT NULL
       AND t.started_at >= $${pFrom}
       AND t.started_at <= $${pTo}
     GROUP BY DATE_TRUNC('week', (t.started_at AT TIME ZONE $${pTz})::date)::date
     ORDER BY week_start ASC`,
    queryParams
  )

  const ibRes = await pool.query<{
    week_start: string
    click_count: string | number
    key_count: string | number
    input_bucket_count: string | number
  }>(
    `SELECT
       TO_CHAR(DATE_TRUNC('week', (b.bucket_start AT TIME ZONE $${pTz})::date)::date, 'YYYY-MM-DD') AS week_start,
       COALESCE(SUM(b.click_count), 0)::bigint AS click_count,
       COALESCE(SUM(b.key_count), 0)::bigint AS key_count,
       COUNT(*)::int AS input_bucket_count
     FROM input_buckets b
     INNER JOIN users u ON u.id = b.user_id
     WHERE ${whereSql}
       AND b.bucket_start >= $${pFrom}
       AND b.bucket_start <= $${pTo}
     GROUP BY DATE_TRUNC('week', (b.bucket_start AT TIME ZONE $${pTz})::date)::date`,
    queryParams
  )

  const teMap = new Map(teRes.rows.map((r) => [r.week_start, r]))
  const ibMap = new Map(ibRes.rows.map((r) => [r.week_start, r]))

  const allWeeks: Array<{
    week_start: string
    week_end: string
    partial: boolean
    total_duration_ms: number
    entries_count: number
    active_users: number
    has_input_data: boolean
    activity_score: number | null
  }> = []

  let cursorMonday = getMondayOfWeek(range.from)
  while (cursorMonday <= range.to) {
    const sunday = addDays(cursorMonday, 6)
    const clippedStart = cursorMonday < range.from ? range.from : cursorMonday
    const clippedEnd = sunday > range.to ? range.to : sunday
    const partial = clippedStart !== cursorMonday || clippedEnd !== sunday

    const te = teMap.get(cursorMonday)
    const ib = ibMap.get(cursorMonday)
    const totalDurationMs = Number(te?.total_duration_ms ?? 0)
    const inputUsersDurationMs = Number(te?.input_users_duration_ms ?? 0)
    const hasInputData = Number(ib?.input_bucket_count ?? 0) > 0
    const activityScore = computeInformationalActivityScore({
      activeMs: inputUsersDurationMs,
      mouseEvents: Number(ib?.click_count ?? 0),
      keyEvents: Number(ib?.key_count ?? 0),
      hasInputData
    })

    allWeeks.push({
      week_start: clippedStart,
      week_end: clippedEnd,
      partial,
      total_duration_ms: totalDurationMs,
      entries_count: Number(te?.entries_count ?? 0),
      active_users: Number(te?.active_users ?? 0),
      has_input_data: hasInputData,
      activity_score: activityScore
    })

    cursorMonday = addDays(cursorMonday, 7)
  }

  return {
    from: range.from,
    to: range.to,
    timezone: schedule.timezone,
    activity_score_label: ACTIVITY_SCORE_LABEL,
    total: allWeeks.length,
    limit: input.limit,
    offset: input.offset,
    weeks: allWeeks.slice(input.offset, input.offset + input.limit)
  }
}

function getMonthBounds(ym: string): { firstDay: string; lastDay: string } {
  const [y, m] = ym.split('-').map(Number)
  const firstDay = `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-01`
  const lastDt = new Date(Date.UTC(y, m, 0))
  const lastDay = `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(
    lastDt.getUTCDate()
  ).padStart(2, '0')}`
  return { firstDay, lastDay }
}

function enumerateMonths(from: string, to: string): string[] {
  const months: string[] = []
  let [y, m] = from.slice(0, 7).split('-').map(Number)
  const endYm = to.slice(0, 7)
  while (true) {
    const ym = `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}`
    if (ym > endYm) break
    months.push(ym)
    m += 1
    if (m > 12) {
      m = 1
      y += 1
    }
  }
  return months
}

export async function getAnalyticsMonthly(input: {
  viewerId: string
  viewerRole: UserRole
  viewerScopeMode: AdminScopeMode
  from?: string
  to?: string
  q?: string
  limit: number
  offset: number
}): Promise<{
  from: string
  to: string
  timezone: string
  total: number
  limit: number
  offset: number
  months: Array<{
    month: string
    from: string
    to: string
    partial: boolean
    total_duration_ms: number
    overtime_ms: number
    days_present: number
    late_days: number
    absences: number
  }>
  items: Array<{
    user_id: string
    user_name: string
    user_email: string
    total_duration_ms: number
    overtime_ms: number
    days_present: number
    late_days: number
    absences: number
  }>
  summary: {
    total_duration_ms: number
    overtime_ms: number
    days_present: number
    late_days: number
    absences: number
  }
}> {
  const pool = getPool()
  if (!pool) throw new AnalyticsServiceError(503, 'Analytics requires PostgreSQL')

  const { schedule, calcSchedule, nowLocal } = await loadNormalizedSchedule()
  const range = resolveAnalyticsRange(input.from, input.to, schedule.timezone, nowLocal.date)
  const { whereSql, params } = buildUserScopeAndSearch(
    input.viewerId,
    input.viewerRole,
    input.viewerScopeMode,
    input.q
  )

  const countRes = await pool.query<{ cnt: string }>(
    `SELECT COUNT(*)::text AS cnt FROM users u WHERE ${whereSql}`,
    params
  )
  const total = Number(countRes.rows[0]?.cnt ?? 0)

  const queryParams = [
    ...params,
    range.fromUtc.toISOString(),
    range.toUtc.toISOString(),
    schedule.timezone,
    input.limit,
    input.offset
  ]
  const pFrom = params.length + 1
  const pTo = params.length + 2
  const pTz = params.length + 3
  const pLim = params.length + 4
  const pOff = params.length + 5

  const rowsRes = await pool.query<{
    user_id: string
    user_name: string
    user_email: string
    created_local_date?: string | null
    total_duration_ms: string | number
  }>(
    `WITH te AS (
       SELECT t.user_id, COALESCE(SUM(t.duration_ms), 0)::bigint AS total_duration_ms
       FROM time_entries t
       WHERE t.status = 'stopped'
         AND t.ended_at IS NOT NULL
         AND t.started_at >= $${pFrom}
         AND t.started_at <= $${pTo}
       GROUP BY t.user_id
     )
     SELECT
       u.id AS user_id,
       u.name AS user_name,
       u.email AS user_email,
       (u.created_at AT TIME ZONE $${pTz})::date::text AS created_local_date,
       COALESCE(te.total_duration_ms, 0)::bigint AS total_duration_ms
     FROM users u
     LEFT JOIN te ON te.user_id = u.id
     WHERE ${whereSql}
     ORDER BY total_duration_ms DESC, u.name ASC, u.id ASC
     LIMIT $${pLim} OFFSET $${pOff}`,
    queryParams
  )

  const pageUserIds = rowsRes.rows.map((r) => r.user_id)
  const dailyMap = await fetchDailyAggregatesForUsers(
    pageUserIds,
    range.fromUtc,
    range.toUtc,
    schedule.timezone,
    schedule.min_entry_seconds * 1000
  )
  const days = enumerateDays(range.from, range.to)
  const workingSet = new Set(schedule.working_days)
  const monthlyLeaveLookup = await loadApprovedLeaveAndHolidaysForRange(
    pool,
    pageUserIds,
    range.from,
    range.to
  )

  let summaryDurationMs = 0
  let summaryOvertimeMs = 0
  let summaryDaysPresent = 0
  let summaryLateDays = 0
  let summaryAbsences = 0

  const items = rowsRes.rows.map((r) => {
    const totalDurationMs = Number(r.total_duration_ms)
    const ot = computeOvertimeFromDailyRows(
      r.user_id,
      days,
      workingSet,
      nowLocal.date,
      nowLocal.seconds,
      calcSchedule,
      dailyMap,
      r.created_local_date,
      monthlyLeaveLookup
    )
    summaryDurationMs += totalDurationMs
    summaryOvertimeMs += ot.overtimeMs
    summaryDaysPresent += ot.daysPresent
    summaryLateDays += ot.lateDays
    summaryAbsences += ot.absences

    return {
      user_id: r.user_id,
      user_name: r.user_name,
      user_email: r.user_email,
      total_duration_ms: totalDurationMs,
      overtime_ms: ot.overtimeMs,
      days_present: ot.daysPresent,
      late_days: ot.lateDays,
      absences: ot.absences
    }
  })

  const createdDateByUserId = new Map(rowsRes.rows.map((r) => [r.user_id, r.created_local_date]))
  const monthsList = enumerateMonths(range.from, range.to)
  const months = monthsList.map((ym) => {
    const bounds = getMonthBounds(ym)
    const mFrom = bounds.firstDay < range.from ? range.from : bounds.firstDay
    const mTo = bounds.lastDay > range.to ? range.to : bounds.lastDay
    const partial = mFrom !== bounds.firstDay || mTo !== bounds.lastDay
    const mDays = enumerateDays(mFrom, mTo)

    let mDuration = 0
    let mOvertime = 0
    let mPresent = 0
    let mLate = 0
    let mAbsences = 0

    for (const uid of pageUserIds) {
      for (const d of mDays) {
        const row = dailyMap.get(`${uid}|${d}`)
        mDuration += Number(row?.all_stopped_duration_ms ?? 0)
      }
      const ot = computeOvertimeFromDailyRows(
        uid,
        mDays,
        workingSet,
        nowLocal.date,
        nowLocal.seconds,
        calcSchedule,
        dailyMap,
        createdDateByUserId.get(uid),
        monthlyLeaveLookup
      )
      mOvertime += ot.overtimeMs
      mPresent += ot.daysPresent
      mLate += ot.lateDays
      mAbsences += ot.absences
    }

    return {
      month: ym,
      from: mFrom,
      to: mTo,
      partial,
      total_duration_ms: mDuration,
      overtime_ms: mOvertime,
      days_present: mPresent,
      late_days: mLate,
      absences: mAbsences
    }
  })

  return {
    from: range.from,
    to: range.to,
    timezone: schedule.timezone,
    total,
    limit: input.limit,
    offset: input.offset,
    months,
    items,
    summary: {
      total_duration_ms: summaryDurationMs,
      overtime_ms: summaryOvertimeMs,
      days_present: summaryDaysPresent,
      late_days: summaryLateDays,
      absences: summaryAbsences
    }
  }
}

export const APPS_ANALYTICS_LABEL = 'Suggested categories, not proof of productivity'

export interface AppsAnalyticsItem {
  user_id: string
  user_name: string
  user_email: string
  productive_ms: number
  neutral_ms: number
  unproductive_ms: number
  unclassified_ms: number
  total_segment_ms: number
}

export async function getAnalyticsApps(input: {
  viewerId: string
  viewerRole: UserRole
  viewerScopeMode: AdminScopeMode
  from?: string
  to?: string
  q?: string
  limit: number
  offset: number
}): Promise<{
  from: string
  to: string
  timezone: string
  label: string
  total: number
  limit: number
  offset: number
  items: AppsAnalyticsItem[]
}> {
  const pool = getPool()
  if (!pool) throw new AnalyticsServiceError(503, 'Analytics requires PostgreSQL')

  const { schedule, nowLocal } = await loadNormalizedSchedule()
  const range = resolveAnalyticsRange(input.from, input.to, schedule.timezone, nowLocal.date)
  const { whereSql, params } = buildUserScopeAndSearch(
    input.viewerId,
    input.viewerRole,
    input.viewerScopeMode,
    input.q
  )

  const countRes = await pool.query<{ cnt: string }>(
    `SELECT COUNT(*)::text AS cnt FROM users u WHERE ${whereSql}`,
    params
  )
  const total = Number(countRes.rows[0]?.cnt ?? 0)

  const pLim = params.length + 1
  const pOff = params.length + 2
  const usersRes = await pool.query<{
    user_id: string
    user_name: string
    user_email: string
  }>(
    `SELECT u.id AS user_id, u.name AS user_name, u.email AS user_email
     FROM users u
     WHERE ${whereSql}
     ORDER BY u.name ASC, u.id ASC
     LIMIT $${pLim} OFFSET $${pOff}`,
    [...params, input.limit, input.offset]
  )

  const pageUserIds = usersRes.rows.map((u) => u.user_id)
  const totalsMap = new Map<
    string,
    { productive_ms: number; neutral_ms: number; unproductive_ms: number; unclassified_ms: number }
  >()

  if (pageUserIds.length > 0) {
    const aggRes = await pool.query<{
      user_id: string
      productive_ms: string | number
      neutral_ms: string | number
      unproductive_ms: string | number
      unclassified_ms: string | number
    }>(
      `WITH clipped AS (
         SELECT
           t.user_id,
           LOWER(REGEXP_REPLACE(TRIM(s.app_name), '\\.exe$', '', 'i')) AS normalized_app,
           GREATEST(s.started_at, $2::timestamptz) AS seg_start,
           LEAST(s.ended_at, $3::timestamptz) AS seg_end
         FROM activity_segments s
         INNER JOIN time_entries t ON t.id = s.entry_id
         WHERE t.user_id = ANY($1::uuid[])
           AND t.status = 'stopped'
           AND t.ended_at IS NOT NULL
           AND s.ended_at > $2::timestamptz
           AND s.started_at < $3::timestamptz
           AND TRIM(s.app_name) <> ''
       ),
       ordered AS (
         SELECT
           user_id,
           normalized_app,
           seg_start,
           seg_end,
           MAX(seg_end) OVER (
             PARTITION BY user_id, normalized_app
             ORDER BY seg_start ASC, seg_end ASC
             ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
           ) AS prev_max_end
         FROM clipped
         WHERE seg_end > seg_start
       ),
       islands AS (
         SELECT
           user_id,
           normalized_app,
           seg_start,
           seg_end,
           SUM(CASE WHEN prev_max_end IS NULL OR seg_start > prev_max_end THEN 1 ELSE 0 END)
             OVER (PARTITION BY user_id, normalized_app ORDER BY seg_start ASC, seg_end ASC) AS grp
         FROM ordered
       ),
       merged AS (
         SELECT
           user_id,
           normalized_app,
           EXTRACT(EPOCH FROM (MAX(seg_end) - MIN(seg_start))) * 1000 AS merged_ms
         FROM islands
         GROUP BY user_id, normalized_app, grp
       ),
       categorized AS (
         SELECT
           m.user_id,
           CASE
             WHEN m.normalized_app = ANY($4::text[]) THEN 'neutral'
             ELSE r.category
           END AS effective_category,
           m.merged_ms
         FROM merged m
         LEFT JOIN activity_category_rules r
           ON r.target_type = 'app'
          AND r.target_value = m.normalized_app
       )
       SELECT
         user_id,
         COALESCE(SUM(merged_ms) FILTER (WHERE effective_category = 'productive'), 0)::bigint AS productive_ms,
         COALESCE(SUM(merged_ms) FILTER (WHERE effective_category = 'neutral'), 0)::bigint AS neutral_ms,
         COALESCE(SUM(merged_ms) FILTER (WHERE effective_category = 'unproductive'), 0)::bigint AS unproductive_ms,
         COALESCE(SUM(merged_ms) FILTER (WHERE effective_category IS NULL), 0)::bigint AS unclassified_ms
       FROM categorized
       GROUP BY user_id`,
      [pageUserIds, range.fromUtc.toISOString(), range.toUtc.toISOString(), BROWSER_APPS_LIST]
    )

    for (const row of aggRes.rows) {
      totalsMap.set(row.user_id, {
        productive_ms: Number(row.productive_ms ?? 0),
        neutral_ms: Number(row.neutral_ms ?? 0),
        unproductive_ms: Number(row.unproductive_ms ?? 0),
        unclassified_ms: Number(row.unclassified_ms ?? 0)
      })
    }
  }

  const items: AppsAnalyticsItem[] = usersRes.rows.map((u) => {
    const t = totalsMap.get(u.user_id) ?? {
      productive_ms: 0,
      neutral_ms: 0,
      unproductive_ms: 0,
      unclassified_ms: 0
    }
    return {
      user_id: u.user_id,
      user_name: u.user_name,
      user_email: u.user_email,
      ...t,
      total_segment_ms: t.productive_ms + t.neutral_ms + t.unproductive_ms + t.unclassified_ms
    }
  })

  return {
    from: range.from,
    to: range.to,
    timezone: schedule.timezone,
    label: APPS_ANALYTICS_LABEL,
    total,
    limit: input.limit,
    offset: input.offset,
    items
  }
}
