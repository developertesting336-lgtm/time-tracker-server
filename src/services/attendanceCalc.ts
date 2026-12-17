// server/src/services/attendanceCalc.ts
// Pure, dependency-free attendance computation helpers.

export type AttendanceStatus =
  | 'off_day'
  | 'holiday'
  | 'on_leave'
  | 'half_day_leave'
  | 'future'
  | 'absent'
  | 'not_checked_in'
  | 'in_progress'
  | 'incomplete'
  | 'present'
  | 'late'
  | 'early_departure'
  | 'late_early'

export interface ApprovedLeaveContext {
  day_fraction: 0.5 | 1.0
  half_slot: 'full' | 'first_half' | 'second_half'
  leave_code: 'casual' | 'sick' | 'paid' | 'unpaid'
}

export interface AttendanceEntryInput {
  started_at: Date | string
  ended_at: Date | string
  duration_ms: number
  startedLocalSeconds?: number
  endedLocalDate?: string
  endedLocalSeconds?: number
}

export interface AttendanceScheduleCalc {
  start_time: string
  end_time: string
  grace_minutes: number
  standard_daily_minutes: number
  min_entry_seconds: number
  timezone: string
}

export interface DailyAttendanceInput {
  date: string
  isWorkingDay: boolean
  isFuture: boolean
  isToday: boolean
  nowLocalSeconds: number
  qualifyingEntries: AttendanceEntryInput[]
  allStoppedDurationMs: number
  hasOpenEntry: boolean
  openEntryStartedAt: Date | string | null
  openEntryStartedLocalSeconds?: number
  isHoliday?: boolean
  leaveDay?: ApprovedLeaveContext | null
  schedule: AttendanceScheduleCalc
}

export interface DailyAttendanceAggregateInput {
  date: string
  isWorkingDay: boolean
  isFuture: boolean
  isToday: boolean
  nowLocalSeconds: number
  firstQualifyingStartedAt: Date | string | null
  lastQualifyingEndedAt: Date | string | null
  allStoppedDurationMs: number
  hasOpenEntry: boolean
  earliestOpenStartedAt: Date | string | null
  firstQualifyingStartedLocalSeconds?: number
  lastQualifyingEndedLocalDate?: string
  lastQualifyingEndedLocalSeconds?: number
  earliestOpenStartedLocalSeconds?: number
  isHoliday?: boolean
  leaveDay?: ApprovedLeaveContext | null
  schedule: AttendanceScheduleCalc
}

export interface DailyAttendanceResult {
  firstCheckIn: string | null
  lastCheckOut: string | null
  totalDurationMs: number
  overtimeMs: number
  status: AttendanceStatus
  isLate: boolean
  isEarlyDeparture: boolean
  lateMinutes: number
  earlyArrivalMinutes: number
  earlyLeaveMinutes: number
}

export function parseHhMmToSeconds(hhmm: string): number {
  const [hStr, mStr] = hhmm.trim().split(':')
  const h = Number(hStr)
  const m = Number(mStr)
  return (h * 60 + m) * 60
}

export function toLocalDateAndSeconds(
  instant: Date | string,
  timeZone: string
): { date: string; seconds: number } {
  const d = instant instanceof Date ? instant : new Date(instant)
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false
  })
  const parts = formatter.formatToParts(d)
  const map: Record<string, string> = {}
  for (const p of parts) {
    if (p.type !== 'literal') map[p.type] = p.value
  }
  const hour = Number(map.hour) === 24 ? 0 : Number(map.hour)
  const minute = Number(map.minute)
  const second = Number(map.second)
  return {
    date: `${map.year}-${map.month}-${map.day}`,
    seconds: hour * 3600 + minute * 60 + second
  }
}

function toIsoString(instant: Date | string): string {
  return instant instanceof Date ? instant.toISOString() : new Date(instant).toISOString()
}

function toMs(instant: Date | string): number {
  return instant instanceof Date ? instant.getTime() : new Date(instant).getTime()
}

export function computeDailyAttendanceFromAggregates(
  input: DailyAttendanceAggregateInput
): DailyAttendanceResult {
  if (input.isFuture) {
    return {
      firstCheckIn: null,
      lastCheckOut: null,
      totalDurationMs: 0,
      overtimeMs: 0,
      status: 'future',
      isLate: false,
      isEarlyDeparture: false,
      lateMinutes: 0,
      earlyArrivalMinutes: 0,
      earlyLeaveMinutes: 0
    }
  }

  // Earliest check-in across qualifying stopped entries and open entry
  let firstCheckInInstant: Date | string | null = input.firstQualifyingStartedAt
  let firstCheckInLocalSeconds: number | undefined = input.firstQualifyingStartedLocalSeconds

  if (input.hasOpenEntry && input.earliestOpenStartedAt) {
    if (
      !firstCheckInInstant ||
      toMs(input.earliestOpenStartedAt) < toMs(firstCheckInInstant)
    ) {
      firstCheckInInstant = input.earliestOpenStartedAt
      firstCheckInLocalSeconds = input.earliestOpenStartedLocalSeconds
    }
  }

  const firstCheckIn = firstCheckInInstant ? toIsoString(firstCheckInInstant) : null
  const lastCheckOut = input.lastQualifyingEndedAt
    ? toIsoString(input.lastQualifyingEndedAt)
    : null
  const totalDurationMs = Math.max(0, input.allStoppedDurationMs)

  if (!input.isWorkingDay) {
    return {
      firstCheckIn,
      lastCheckOut,
      totalDurationMs,
      overtimeMs: 0,
      status: 'off_day',
      isLate: false,
      isEarlyDeparture: false,
      lateMinutes: 0,
      earlyArrivalMinutes: 0,
      earlyLeaveMinutes: 0
    }
  }

  if (input.isHoliday) {
    return {
      firstCheckIn,
      lastCheckOut,
      totalDurationMs,
      overtimeMs: 0,
      status: 'holiday',
      isLate: false,
      isEarlyDeparture: false,
      lateMinutes: 0,
      earlyArrivalMinutes: 0,
      earlyLeaveMinutes: 0
    }
  }

  if (input.leaveDay && input.leaveDay.day_fraction >= 1.0) {
    return {
      firstCheckIn,
      lastCheckOut,
      totalDurationMs,
      overtimeMs: 0,
      status: 'on_leave',
      isLate: false,
      isEarlyDeparture: false,
      lateMinutes: 0,
      earlyArrivalMinutes: 0,
      earlyLeaveMinutes: 0
    }
  }

  const isHalfDayLeave = Boolean(input.leaveDay && input.leaveDay.day_fraction === 0.5)
  const halfSlot = input.leaveDay?.half_slot ?? 'full'

  const startSec = parseHhMmToSeconds(input.schedule.start_time)
  const endSec = parseHhMmToSeconds(input.schedule.end_time)
  const graceDeadlineSec = startSec + input.schedule.grace_minutes * 60
  const standardMs =
    input.schedule.standard_daily_minutes * (isHalfDayLeave ? 0.5 : 1) * 60_000
  const overtimeMs = Math.max(0, totalDurationMs - standardMs)

  if (!input.firstQualifyingStartedAt && !input.hasOpenEntry) {
    const status: AttendanceStatus = isHalfDayLeave
      ? 'half_day_leave'
      : input.isToday && input.nowLocalSeconds < endSec
        ? 'not_checked_in'
        : 'absent'
    return {
      firstCheckIn: null,
      lastCheckOut: null,
      totalDurationMs,
      overtimeMs,
      status,
      isLate: false,
      isEarlyDeparture: false,
      lateMinutes: 0,
      earlyArrivalMinutes: 0,
      earlyLeaveMinutes: 0
    }
  }

  let resolvedFirstCheckInSec: number | null = null
  if (firstCheckInInstant) {
    resolvedFirstCheckInSec =
      typeof firstCheckInLocalSeconds === 'number'
        ? firstCheckInLocalSeconds
        : toLocalDateAndSeconds(firstCheckInInstant, input.schedule.timezone).seconds
  }
  const rawIsLate = resolvedFirstCheckInSec !== null && resolvedFirstCheckInSec > graceDeadlineSec
  const isLate = isHalfDayLeave && halfSlot === 'first_half' ? false : rawIsLate
  const lateMinutes =
    isLate && resolvedFirstCheckInSec !== null
      ? Math.floor((resolvedFirstCheckInSec - startSec) / 60)
      : 0
  const earlyArrivalMinutes =
    resolvedFirstCheckInSec !== null && resolvedFirstCheckInSec < startSec
      ? Math.floor((startSec - resolvedFirstCheckInSec) / 60)
      : 0

  if (input.hasOpenEntry) {
    return {
      firstCheckIn,
      lastCheckOut,
      totalDurationMs,
      overtimeMs,
      status: input.isToday ? 'in_progress' : 'incomplete',
      isLate,
      isEarlyDeparture: false,
      lateMinutes,
      earlyArrivalMinutes,
      earlyLeaveMinutes: 0
    }
  }

  let isEarlyDeparture = false
  let earlyLeaveMinutes = 0
  const canEvaluateEarly = !(input.isToday && input.nowLocalSeconds < endSec)
  if (
    canEvaluateEarly &&
    input.lastQualifyingEndedAt &&
    !(isHalfDayLeave && halfSlot === 'second_half')
  ) {
    const endedLocal =
      typeof input.lastQualifyingEndedLocalSeconds === 'number' &&
      typeof input.lastQualifyingEndedLocalDate === 'string'
        ? {
            date: input.lastQualifyingEndedLocalDate,
            seconds: input.lastQualifyingEndedLocalSeconds
          }
        : toLocalDateAndSeconds(input.lastQualifyingEndedAt, input.schedule.timezone)

    if (endedLocal.date === input.date && endedLocal.seconds < endSec) {
      isEarlyDeparture = true
      earlyLeaveMinutes = Math.floor((endSec - endedLocal.seconds) / 60)
    }
  }

  let status: AttendanceStatus = isHalfDayLeave ? 'half_day_leave' : 'present'
  if (isLate && isEarlyDeparture) {
    status = 'late_early'
  } else if (isLate) {
    status = 'late'
  } else if (isEarlyDeparture) {
    status = 'early_departure'
  }

  return {
    firstCheckIn,
    lastCheckOut,
    totalDurationMs,
    overtimeMs,
    status,
    isLate,
    isEarlyDeparture,
    lateMinutes,
    earlyArrivalMinutes,
    earlyLeaveMinutes
  }
}

export function computeDailyAttendance(input: DailyAttendanceInput): DailyAttendanceResult {
  const minMs = input.schedule.min_entry_seconds * 1000
  const qualifying = input.qualifyingEntries.filter((e) => e.duration_ms >= minMs)

  let firstEntry: AttendanceEntryInput | null = null
  let lastEntry: AttendanceEntryInput | null = null

  for (const e of qualifying) {
    if (!firstEntry || toMs(e.started_at) < toMs(firstEntry.started_at)) {
      firstEntry = e
    }
    if (!lastEntry || toMs(e.ended_at) > toMs(lastEntry.ended_at)) {
      lastEntry = e
    }
  }

  return computeDailyAttendanceFromAggregates({
    date: input.date,
    isWorkingDay: input.isWorkingDay,
    isFuture: input.isFuture,
    isToday: input.isToday,
    nowLocalSeconds: input.nowLocalSeconds,
    firstQualifyingStartedAt: firstEntry ? firstEntry.started_at : null,
    lastQualifyingEndedAt: lastEntry ? lastEntry.ended_at : null,
    allStoppedDurationMs: input.allStoppedDurationMs,
    hasOpenEntry: input.hasOpenEntry,
    earliestOpenStartedAt: input.openEntryStartedAt,
    firstQualifyingStartedLocalSeconds: firstEntry?.startedLocalSeconds,
    lastQualifyingEndedLocalDate: lastEntry?.endedLocalDate,
    lastQualifyingEndedLocalSeconds: lastEntry?.endedLocalSeconds,
    earliestOpenStartedLocalSeconds: input.openEntryStartedLocalSeconds,
    isHoliday: input.isHoliday,
    leaveDay: input.leaveDay,
    schedule: input.schedule
  })
}
