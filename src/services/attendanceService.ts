// server/src/services/attendanceService.ts
// Daily attendance report query and classification built from synced time_entries.

import { getPool } from '../db.js'
import type { AdminScopeMode, UserRole } from '../types.js'
import {
  computeDailyAttendanceFromAggregates,
  parseHhMmToSeconds,
  toLocalDateAndSeconds,
  type AttendanceStatus
} from './attendanceCalc.js'
import {
  loadApprovedLeaveAndHolidaysForRange,
  resolveDayLeaveAndHolidayContext
} from './attendanceLeaveHelper.js'
import {
  getSchedule,
  normalizeScheduleTimezone,
  normalizeWorkingDays,
  type AttendanceSchedule
} from './attendanceScheduleService.js'
import { parseUtcDateRange } from './reportsService.js'
import { appendAssignedUserScopeCondition, escapeLikePattern } from './scopeService.js'

const DATE_ONLY_REGEX = /^\d{4}-\d{2}-\d{2}$/
const MAX_TRACKED_USERS = 2000

export class AttendanceServiceError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
    this.name = 'AttendanceServiceError'
  }
}

export interface DailyAttendanceSummary {
  present: number
  late: number
  early_departure: number
  late_early: number
  absent: number
  not_checked_in: number
  in_progress: number
  incomplete: number
  off_day: number
  holiday?: number
  on_leave?: number
  half_day_leave?: number
  early_arrival: number
  checked_in: number
  total: number
}

export interface DailyAttendanceItem {
  user_id: string
  user_name: string
  user_email: string
  first_check_in: string | null
  last_check_out: string | null
  total_duration_ms: number
  overtime_ms: number
  status: AttendanceStatus
  is_late: boolean
  is_early_departure: boolean
  late_minutes: number
  early_arrival_minutes: number
  early_leave_minutes: number
  has_open_entry: boolean
}

export interface DailyAttendanceResponse {
  date: string
  schedule: AttendanceSchedule
  summary: DailyAttendanceSummary
  total: number
  limit: number
  offset: number
  items: DailyAttendanceItem[]
}

export interface MonthlyAttendanceItem {
  user_id: string
  user_name: string
  user_email: string
  working_days: number
  days_present: number
  late_days: number
  early_departures: number
  absences: number
  incomplete_days: number
  total_duration_ms: number
  overtime_ms: number
  off_day_ms: number
  leave_days?: {
    casual: number
    sick: number
    paid: number
    unpaid: number
    total: number
  }
  unpaid_leave_days?: number
}

export interface MonthlyAttendanceResponse {
  month: string
  from: string
  to: string
  schedule: AttendanceSchedule
  total: number
  limit: number
  offset: number
  items: MonthlyAttendanceItem[]
}

export type AttendanceAlertReason = 'absent' | 'incomplete' | 'not_checked_in'

export interface AttendanceAlertItem {
  user_id: string
  user_name: string
  user_email: string
  reason: AttendanceAlertReason
}

export interface AttendanceAlertsResponse {
  date: string
  count: number
  total: number
  limit: number
  offset: number
  items: AttendanceAlertItem[]
}

export interface AttendanceAlertsSummaryResponse {
  date: string
  count: number
}

function isValidCalendarDate(yyyyMmDd: string): boolean {
  if (!DATE_ONLY_REGEX.test(yyyyMmDd)) return false
  const [y, m, d] = yyyyMmDd.split('-').map(Number)
  const dt = new Date(Date.UTC(y, m - 1, d))
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d
}

function getIsoWeekday(yyyyMmDd: string): number {
  const [y, m, d] = yyyyMmDd.split('-').map(Number)
  const jsDay = new Date(Date.UTC(y, m - 1, d)).getUTCDay()
  return jsDay === 0 ? 7 : jsDay
}

const CHECKED_IN_STATUSES = new Set<AttendanceStatus>([
  'present',
  'late',
  'early_departure',
  'late_early',
  'in_progress',
  'incomplete'
])

async function fetchClassifiedDailyRows(input: {
  viewerId: string
  viewerRole: UserRole
  viewerScopeMode: AdminScopeMode
  date?: string
  q?: string
}): Promise<{
  targetDate: string
  schedule: AttendanceSchedule
  nowLocal: { date: string; seconds: number }
  isWorkingDay: boolean
  isToday: boolean
  summary: DailyAttendanceSummary
  allItems: DailyAttendanceItem[]
}> {
  const pool = getPool()
  if (!pool) {
    throw new AttendanceServiceError(503, 'Attendance requires PostgreSQL')
  }

  const rawSchedule = await getSchedule()
  const schedule: AttendanceSchedule = {
    ...rawSchedule,
    working_days: normalizeWorkingDays(rawSchedule.working_days),
    timezone: normalizeScheduleTimezone(rawSchedule.timezone)
  }
  const nowLocal = toLocalDateAndSeconds(new Date(), schedule.timezone)
  const targetDate = input.date ? input.date.trim() : nowLocal.date

  if (!isValidCalendarDate(targetDate)) {
    throw new AttendanceServiceError(400, 'Invalid date (expected YYYY-MM-DD)')
  }
  if (targetDate > nowLocal.date) {
    throw new AttendanceServiceError(400, 'Date cannot be in the future')
  }

  const range = parseUtcDateRange(targetDate, targetDate, schedule.timezone)
  if (!range.ok) {
    throw new AttendanceServiceError(400, range.error)
  }

  const minMs = schedule.min_entry_seconds * 1000
  const params: unknown[] = [range.from, range.to, minMs, schedule.timezone, targetDate]
  const userConditions: string[] = [
    `u.is_active = true`,
    `u.status = 'active'`,
    `(u.created_at AT TIME ZONE $4)::date <= $5::date`
  ]

  appendAssignedUserScopeCondition(
    userConditions,
    params,
    'u.id',
    'u.admin_id',
    input.viewerId,
    input.viewerRole,
    input.viewerScopeMode
  )

  if (input.q && input.q.trim().length > 0) {
    params.push(`%${escapeLikePattern(input.q.trim())}%`)
    const idx = params.length
    userConditions.push(`(u.name ILIKE $${idx} ESCAPE '\\' OR u.email ILIKE $${idx} ESCAPE '\\')`)
  }

  const whereClause = `WHERE ${userConditions.join(' AND ')}`

  const res = await pool.query<{
    user_id: string
    user_name: string
    user_email: string
    first_qualifying_started_at: Date | string | null
    last_qualifying_ended_at: Date | string | null
    all_stopped_duration_ms: string
    has_open_entry: boolean | null
    earliest_open_started_at: Date | string | null
  }>(
    `SELECT
       u.id AS user_id,
       u.name AS user_name,
       u.email AS user_email,
       MIN(t.started_at) FILTER (
         WHERE t.status = 'stopped' AND t.ended_at IS NOT NULL AND t.duration_ms >= $3
       ) AS first_qualifying_started_at,
       MAX(t.ended_at) FILTER (
         WHERE t.status = 'stopped' AND t.ended_at IS NOT NULL AND t.duration_ms >= $3
       ) AS last_qualifying_ended_at,
       COALESCE(
         SUM(t.duration_ms) FILTER (WHERE t.status = 'stopped' AND t.ended_at IS NOT NULL),
         0
       )::bigint AS all_stopped_duration_ms,
       COALESCE(
         BOOL_OR(t.status IN ('running', 'paused') AND t.ended_at IS NULL),
         false
       ) AS has_open_entry,
       MIN(t.started_at) FILTER (
         WHERE t.status IN ('running', 'paused') AND t.ended_at IS NULL
       ) AS earliest_open_started_at
     FROM users u
     LEFT JOIN time_entries t
       ON t.user_id = u.id
      AND t.started_at >= $1
      AND t.started_at <= $2
     ${whereClause}
     GROUP BY u.id, u.name, u.email
     LIMIT ${MAX_TRACKED_USERS + 1}`,
    params
  )

  if (res.rows.length > MAX_TRACKED_USERS) {
    throw new AttendanceServiceError(
      400,
      `Too many tracked users (exceeds ${MAX_TRACKED_USERS}). Narrow your search filter.`
    )
  }

  const isoDow = getIsoWeekday(targetDate)
  const isWorkingDay = schedule.working_days.includes(isoDow)
  const isToday = targetDate === nowLocal.date

  const leaveLookup = await loadApprovedLeaveAndHolidaysForRange(
    pool,
    res.rows.map((r) => r.user_id),
    targetDate,
    targetDate
  )

  const summary: DailyAttendanceSummary = {
    present: 0,
    late: 0,
    early_departure: 0,
    late_early: 0,
    absent: 0,
    not_checked_in: 0,
    in_progress: 0,
    incomplete: 0,
    off_day: 0,
    holiday: 0,
    on_leave: 0,
    half_day_leave: 0,
    early_arrival: 0,
    checked_in: 0,
    total: res.rows.length
  }

  const allItems: DailyAttendanceItem[] = res.rows.map((row) => {
    const hasOpen = Boolean(row.has_open_entry)
    const dayCtx = resolveDayLeaveAndHolidayContext(
      targetDate,
      isWorkingDay,
      row.user_id,
      leaveLookup
    )
    const calc = computeDailyAttendanceFromAggregates({
      date: targetDate,
      isWorkingDay,
      isFuture: false,
      isToday,
      nowLocalSeconds: nowLocal.seconds,
      firstQualifyingStartedAt: row.first_qualifying_started_at,
      lastQualifyingEndedAt: row.last_qualifying_ended_at,
      allStoppedDurationMs: Number(row.all_stopped_duration_ms ?? 0),
      hasOpenEntry: hasOpen,
      earliestOpenStartedAt: row.earliest_open_started_at,
      isHoliday: dayCtx.isHoliday,
      leaveDay: dayCtx.leaveDay,
      schedule
    })

    if (calc.status !== 'future') {
      summary[calc.status] = (summary[calc.status] ?? 0) + 1
    }
    if (CHECKED_IN_STATUSES.has(calc.status)) {
      summary.checked_in += 1
    }
    if (calc.earlyArrivalMinutes > 0) {
      summary.early_arrival += 1
    }

    return {
      user_id: row.user_id,
      user_name: row.user_name,
      user_email: row.user_email,
      first_check_in: calc.firstCheckIn,
      last_check_out: calc.lastCheckOut,
      total_duration_ms: calc.totalDurationMs,
      overtime_ms: calc.overtimeMs,
      status: calc.status,
      is_late: calc.isLate,
      is_early_departure: calc.isEarlyDeparture,
      late_minutes: calc.lateMinutes,
      early_arrival_minutes: calc.earlyArrivalMinutes,
      early_leave_minutes: calc.earlyLeaveMinutes,
      has_open_entry: hasOpen
    }
  })

  return { targetDate, schedule, nowLocal, isWorkingDay, isToday, summary, allItems }
}

export async function getDailyAttendance(input: {
  viewerId: string
  viewerRole: UserRole
  viewerScopeMode: AdminScopeMode
  date?: string
  status?: AttendanceStatus
  q?: string
  limit: number
  offset: number
}): Promise<DailyAttendanceResponse> {
  const { targetDate, schedule, summary, allItems } = await fetchClassifiedDailyRows({
    viewerId: input.viewerId,
    viewerRole: input.viewerRole,
    viewerScopeMode: input.viewerScopeMode,
    date: input.date,
    q: input.q
  })

  const filtered = input.status ? allItems.filter((item) => item.status === input.status) : allItems

  filtered.sort((a, b) => {
    if (a.first_check_in && b.first_check_in) {
      if (a.first_check_in !== b.first_check_in) {
        return a.first_check_in < b.first_check_in ? -1 : 1
      }
    } else if (a.first_check_in && !b.first_check_in) {
      return -1
    } else if (!a.first_check_in && b.first_check_in) {
      return 1
    }
    const nameCmp = a.user_name.localeCompare(b.user_name)
    if (nameCmp !== 0) return nameCmp
    return a.user_id.localeCompare(b.user_id)
  })

  const paged = filtered.slice(input.offset, input.offset + input.limit)

  return {
    date: targetDate,
    schedule,
    summary,
    total: filtered.length,
    limit: input.limit,
    offset: input.offset,
    items: paged
  }
}

const MONTH_ONLY_REGEX = /^\d{4}-(0[1-9]|1[0-2])$/

function eachLocalDateInclusive(startDate: string, endDate: string): string[] {
  if (startDate > endDate) return []
  const [sy, sm, sd] = startDate.split('-').map(Number)
  const [ey, em, ed] = endDate.split('-').map(Number)
  const cur = new Date(Date.UTC(sy, sm - 1, sd))
  const end = new Date(Date.UTC(ey, em - 1, ed))
  const out: string[] = []
  while (cur.getTime() <= end.getTime()) {
    const y = cur.getUTCFullYear()
    const m = String(cur.getUTCMonth() + 1).padStart(2, '0')
    const d = String(cur.getUTCDate()).padStart(2, '0')
    out.push(`${y}-${m}-${d}`)
    cur.setUTCDate(cur.getUTCDate() + 1)
  }
  return out
}

export async function getMonthlyAttendance(input: {
  viewerId: string
  viewerRole: UserRole
  viewerScopeMode: AdminScopeMode
  month?: string
  q?: string
  limit: number
  offset: number
}): Promise<MonthlyAttendanceResponse> {
  const pool = getPool()
  if (!pool) {
    throw new AttendanceServiceError(503, 'Attendance requires PostgreSQL')
  }

  const rawSchedule = await getSchedule()
  const schedule: AttendanceSchedule = {
    ...rawSchedule,
    working_days: normalizeWorkingDays(rawSchedule.working_days),
    timezone: normalizeScheduleTimezone(rawSchedule.timezone)
  }
  const nowLocal = toLocalDateAndSeconds(new Date(), schedule.timezone)
  const currentMonth = nowLocal.date.slice(0, 7)
  const targetMonth = input.month ? input.month.trim() : currentMonth

  if (!MONTH_ONLY_REGEX.test(targetMonth)) {
    throw new AttendanceServiceError(400, 'Invalid month (expected YYYY-MM)')
  }
  if (targetMonth > currentMonth) {
    throw new AttendanceServiceError(400, 'Month cannot be in the future')
  }

  const [yearNum, monthNum] = targetMonth.split('-').map(Number)
  const daysInMonth = new Date(Date.UTC(yearNum, monthNum, 0)).getUTCDate()
  const firstDay = `${targetMonth}-01`
  const lastDay = `${targetMonth}-${String(daysInMonth).padStart(2, '0')}`

  const range = parseUtcDateRange(firstDay, lastDay, schedule.timezone)
  if (!range.ok) {
    throw new AttendanceServiceError(400, range.error)
  }

  const params: unknown[] = [schedule.timezone, lastDay]
  const userConditions: string[] = [
    `u.is_active = true`,
    `u.status = 'active'`,
    `(u.created_at AT TIME ZONE $1)::date <= $2::date`
  ]

  appendAssignedUserScopeCondition(
    userConditions,
    params,
    'u.id',
    'u.admin_id',
    input.viewerId,
    input.viewerRole,
    input.viewerScopeMode
  )

  if (input.q && input.q.trim().length > 0) {
    params.push(`%${escapeLikePattern(input.q.trim())}%`)
    const idx = params.length
    userConditions.push(`(u.name ILIKE $${idx} ESCAPE '\\' OR u.email ILIKE $${idx} ESCAPE '\\')`)
  }

  const whereClause = `WHERE ${userConditions.join(' AND ')}`

  const countRes = await pool.query<{ total: string }>(
    `SELECT COUNT(*)::text AS total FROM users u ${whereClause}`,
    params
  )
  const total = Number(countRes.rows[0]?.total ?? 0)

  const limitParam = params.length + 1
  const offsetParam = params.length + 2
  const usersRes = await pool.query<{
    user_id: string
    user_name: string
    user_email: string
    created_local_date: string
  }>(
    `SELECT
       u.id AS user_id,
       u.name AS user_name,
       u.email AS user_email,
       (u.created_at AT TIME ZONE $1)::date::text AS created_local_date
     FROM users u
     ${whereClause}
     ORDER BY u.name ASC, u.email ASC, u.id ASC
     LIMIT $${limitParam} OFFSET $${offsetParam}`,
    [...params, input.limit, input.offset]
  )

  if (usersRes.rows.length === 0) {
    return {
      month: targetMonth,
      from: firstDay,
      to: lastDay,
      schedule,
      total,
      limit: input.limit,
      offset: input.offset,
      items: []
    }
  }

  const pageUserIds = usersRes.rows.map((u) => u.user_id)
  const minMs = schedule.min_entry_seconds * 1000

  const aggRes = await pool.query<{
    user_id: string
    local_date: string
    first_qualifying_started_at: Date | string | null
    last_qualifying_ended_at: Date | string | null
    all_stopped_duration_ms: string
    has_open_entry: boolean | null
    earliest_open_started_at: Date | string | null
  }>(
    `SELECT
       t.user_id,
       (t.started_at AT TIME ZONE $4)::date::text AS local_date,
       MIN(t.started_at) FILTER (
         WHERE t.status = 'stopped' AND t.ended_at IS NOT NULL AND t.duration_ms >= $5
       ) AS first_qualifying_started_at,
       MAX(t.ended_at) FILTER (
         WHERE t.status = 'stopped' AND t.ended_at IS NOT NULL AND t.duration_ms >= $5
       ) AS last_qualifying_ended_at,
       COALESCE(
         SUM(t.duration_ms) FILTER (WHERE t.status = 'stopped' AND t.ended_at IS NOT NULL),
         0
       )::bigint AS all_stopped_duration_ms,
       COALESCE(
         BOOL_OR(t.status IN ('running', 'paused') AND t.ended_at IS NULL),
         false
       ) AS has_open_entry,
       MIN(t.started_at) FILTER (
         WHERE t.status IN ('running', 'paused') AND t.ended_at IS NULL
       ) AS earliest_open_started_at
     FROM time_entries t
     WHERE t.user_id = ANY($1::uuid[])
       AND t.started_at >= $2
       AND t.started_at <= $3
     GROUP BY t.user_id, (t.started_at AT TIME ZONE $4)::date`,
    [pageUserIds, range.from, range.to, schedule.timezone, minMs]
  )

  const aggMap = new Map<string, (typeof aggRes.rows)[number]>()
  for (const r of aggRes.rows) {
    aggMap.set(`${r.user_id}|${r.local_date.slice(0, 10)}`, r)
  }

  const monthLeaveLookup = await loadApprovedLeaveAndHolidaysForRange(
    pool,
    pageUserIds,
    firstDay,
    lastDay
  )

  const items: MonthlyAttendanceItem[] = usersRes.rows.map((u) => {
    const createdDate = u.created_local_date.slice(0, 10)
    const userStart = createdDate > firstDay ? createdDate : firstDay
    const userEnd = nowLocal.date < lastDay ? nowLocal.date : lastDay
    const days = eachLocalDateInclusive(userStart, userEnd)

    let working_days = 0
    let days_present = 0
    let late_days = 0
    let early_departures = 0
    let absences = 0
    let incomplete_days = 0
    let total_duration_ms = 0
    let overtime_ms = 0
    let off_day_ms = 0
    const leave_days = { casual: 0, sick: 0, paid: 0, unpaid: 0, total: 0 }

    for (const day of days) {
      const isWorkingDay = schedule.working_days.includes(getIsoWeekday(day))
      const isToday = day === nowLocal.date
      const agg = aggMap.get(`${u.user_id}|${day}`)
      const hasOpen = Boolean(agg?.has_open_entry)
      const dayCtx = resolveDayLeaveAndHolidayContext(day, isWorkingDay, u.user_id, monthLeaveLookup)

      const calc = computeDailyAttendanceFromAggregates({
        date: day,
        isWorkingDay,
        isFuture: false,
        isToday,
        nowLocalSeconds: nowLocal.seconds,
        firstQualifyingStartedAt: agg?.first_qualifying_started_at ?? null,
        lastQualifyingEndedAt: agg?.last_qualifying_ended_at ?? null,
        allStoppedDurationMs: Number(agg?.all_stopped_duration_ms ?? 0),
        hasOpenEntry: hasOpen,
        earliestOpenStartedAt: agg?.earliest_open_started_at ?? null,
        isHoliday: dayCtx.isHoliday,
        leaveDay: dayCtx.leaveDay,
        schedule
      })

      if (isWorkingDay && !dayCtx.isHoliday) working_days += 1
      if (!dayCtx.isHoliday && dayCtx.leaveDay) {
        leave_days[dayCtx.leaveDay.leave_code] =
          Math.round((leave_days[dayCtx.leaveDay.leave_code] + dayCtx.leaveDay.day_fraction) * 10) /
          10
        leave_days.total = Math.round((leave_days.total + dayCtx.leaveDay.day_fraction) * 10) / 10
      }
      if (
        calc.status === 'present' ||
        calc.status === 'late' ||
        calc.status === 'early_departure' ||
        calc.status === 'late_early' ||
        calc.status === 'in_progress' ||
        calc.status === 'incomplete'
      ) {
        days_present += 1
      }
      if (calc.isLate) late_days += 1
      if (calc.status === 'early_departure' || calc.status === 'late_early') {
        early_departures += 1
      }
      if (calc.status === 'absent') absences += 1
      if (calc.status === 'incomplete') incomplete_days += 1
      total_duration_ms += calc.totalDurationMs
      overtime_ms += calc.overtimeMs
      if (!isWorkingDay) {
        off_day_ms += calc.totalDurationMs
      }
    }

    return {
      user_id: u.user_id,
      user_name: u.user_name,
      user_email: u.user_email,
      working_days,
      days_present,
      late_days,
      early_departures,
      absences,
      incomplete_days,
      total_duration_ms,
      overtime_ms,
      off_day_ms,
      leave_days,
      unpaid_leave_days: leave_days.unpaid
    }
  })

  return {
    month: targetMonth,
    from: firstDay,
    to: lastDay,
    schedule,
    total,
    limit: input.limit,
    offset: input.offset,
    items
  }
}

const ALERT_REASON_ORDER: Record<AttendanceAlertReason, number> = {
  absent: 0,
  incomplete: 1,
  not_checked_in: 2
}

function buildSortedAlerts(classified: {
  schedule: AttendanceSchedule
  nowLocal: { date: string; seconds: number }
  isWorkingDay: boolean
  isToday: boolean
  allItems: DailyAttendanceItem[]
}): AttendanceAlertItem[] {
  if (!classified.isWorkingDay) return []

  const graceDeadlineSec =
    parseHhMmToSeconds(classified.schedule.start_time) + classified.schedule.grace_minutes * 60
  const alerts: AttendanceAlertItem[] = []

  for (const item of classified.allItems) {
    let reason: AttendanceAlertReason | null = null
    if (item.status === 'absent') {
      reason = 'absent'
    } else if (item.status === 'incomplete') {
      reason = 'incomplete'
    } else if (
      item.status === 'not_checked_in' &&
      classified.isToday &&
      classified.nowLocal.seconds > graceDeadlineSec
    ) {
      reason = 'not_checked_in'
    }

    if (reason) {
      alerts.push({
        user_id: item.user_id,
        user_name: item.user_name,
        user_email: item.user_email,
        reason
      })
    }
  }

  alerts.sort((a, b) => {
    const rCmp = ALERT_REASON_ORDER[a.reason] - ALERT_REASON_ORDER[b.reason]
    if (rCmp !== 0) return rCmp
    const nameCmp = a.user_name.localeCompare(b.user_name)
    if (nameCmp !== 0) return nameCmp
    return a.user_id.localeCompare(b.user_id)
  })

  return alerts
}

export async function getAttendanceAlerts(input: {
  viewerId: string
  viewerRole: UserRole
  viewerScopeMode: AdminScopeMode
  date?: string
  limit: number
  offset: number
}): Promise<AttendanceAlertsResponse> {
  const classified = await fetchClassifiedDailyRows({
    viewerId: input.viewerId,
    viewerRole: input.viewerRole,
    viewerScopeMode: input.viewerScopeMode,
    date: input.date
  })
  const alerts = buildSortedAlerts(classified)
  const paged = alerts.slice(input.offset, input.offset + input.limit)

  return {
    date: classified.targetDate,
    count: alerts.length,
    total: alerts.length,
    limit: input.limit,
    offset: input.offset,
    items: paged
  }
}

export async function getAttendanceAlertsSummary(input: {
  viewerId: string
  viewerRole: UserRole
  viewerScopeMode: AdminScopeMode
  date?: string
}): Promise<AttendanceAlertsSummaryResponse> {
  const classified = await fetchClassifiedDailyRows({
    viewerId: input.viewerId,
    viewerRole: input.viewerRole,
    viewerScopeMode: input.viewerScopeMode,
    date: input.date
  })
  const alerts = buildSortedAlerts(classified)

  return {
    date: classified.targetDate,
    count: alerts.length
  }
}
