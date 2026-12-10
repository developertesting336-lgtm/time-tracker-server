// server/src/services/attendanceCalc.ts
// Pure, dependency-free attendance computation helpers.

export type AttendanceStatus =
  | 'off_day'
  | 'future'
  | 'absent'
  | 'not_checked_in'
  | 'in_progress'
  | 'incomplete'
  | 'present'
  | 'late'
  | 'early_departure'
  | 'late_early'

export interface AttendanceEntryInput {
  started_at: Date | string
  ended_at: Date | string
  duration_ms: number
  startedLocalMinutes?: number
  endedLocalDate?: string
  endedLocalMinutes?: number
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
  nowLocalMinutes: number
  qualifyingEntries: AttendanceEntryInput[]
  allStoppedDurationMs: number
  hasOpenEntry: boolean
  openEntryStartedAt: Date | string | null
  openEntryStartedLocalMinutes?: number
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
}

export function parseHhMmToMinutes(hhmm: string): number {
  const [hStr, mStr] = hhmm.trim().split(':')
  const h = Number(hStr)
  const m = Number(mStr)
  return h * 60 + m
}

export function toLocalDateAndMinutes(
  instant: Date | string,
  timeZone: string
): { date: string; minutes: number } {
  const d = instant instanceof Date ? instant : new Date(instant)
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  })
  const parts = formatter.formatToParts(d)
  const map: Record<string, string> = {}
  for (const p of parts) {
    if (p.type !== 'literal') map[p.type] = p.value
  }
  const hour = Number(map.hour) === 24 ? 0 : Number(map.hour)
  const minute = Number(map.minute)
  return {
    date: `${map.year}-${map.month}-${map.day}`,
    minutes: hour * 60 + minute
  }
}

function toIsoString(instant: Date | string): string {
  return instant instanceof Date ? instant.toISOString() : new Date(instant).toISOString()
}

function toMs(instant: Date | string): number {
  return instant instanceof Date ? instant.getTime() : new Date(instant).getTime()
}

export function computeDailyAttendance(input: DailyAttendanceInput): DailyAttendanceResult {
  if (input.isFuture) {
    return {
      firstCheckIn: null,
      lastCheckOut: null,
      totalDurationMs: 0,
      overtimeMs: 0,
      status: 'future',
      isLate: false,
      isEarlyDeparture: false
    }
  }

  const minMs = input.schedule.min_entry_seconds * 1000
  const qualifying = input.qualifyingEntries.filter((e) => e.duration_ms >= minMs)

  // Determine earliest check-in among qualifying stopped entries and open entry
  let firstCheckInInstant: Date | string | null = null
  let firstCheckInLocalMinutes: number | null = null

  for (const e of qualifying) {
    if (!firstCheckInInstant || toMs(e.started_at) < toMs(firstCheckInInstant)) {
      firstCheckInInstant = e.started_at
      firstCheckInLocalMinutes =
        typeof e.startedLocalMinutes === 'number'
          ? e.startedLocalMinutes
          : toLocalDateAndMinutes(e.started_at, input.schedule.timezone).minutes
    }
  }

  if (input.hasOpenEntry && input.openEntryStartedAt) {
    if (!firstCheckInInstant || toMs(input.openEntryStartedAt) < toMs(firstCheckInInstant)) {
      firstCheckInInstant = input.openEntryStartedAt
      firstCheckInLocalMinutes =
        typeof input.openEntryStartedLocalMinutes === 'number'
          ? input.openEntryStartedLocalMinutes
          : toLocalDateAndMinutes(input.openEntryStartedAt, input.schedule.timezone).minutes
    }
  }

  // Determine latest check-out among qualifying stopped entries
  let lastCheckOutEntry: AttendanceEntryInput | null = null
  for (const e of qualifying) {
    if (!lastCheckOutEntry || toMs(e.ended_at) > toMs(lastCheckOutEntry.ended_at)) {
      lastCheckOutEntry = e
    }
  }

  const firstCheckIn = firstCheckInInstant ? toIsoString(firstCheckInInstant) : null
  const lastCheckOut = lastCheckOutEntry ? toIsoString(lastCheckOutEntry.ended_at) : null
  const totalDurationMs = Math.max(0, input.allStoppedDurationMs)

  if (!input.isWorkingDay) {
    return {
      firstCheckIn,
      lastCheckOut,
      totalDurationMs,
      overtimeMs: 0,
      status: 'off_day',
      isLate: false,
      isEarlyDeparture: false
    }
  }

  const startMin = parseHhMmToMinutes(input.schedule.start_time)
  const endMin = parseHhMmToMinutes(input.schedule.end_time)
  const graceDeadlineMin = startMin + input.schedule.grace_minutes
  const standardMs = input.schedule.standard_daily_minutes * 60_000
  const overtimeMs = Math.max(0, totalDurationMs - standardMs)

  // No qualifying stopped entries and no open entry
  if (qualifying.length === 0 && !input.hasOpenEntry) {
    const status: AttendanceStatus =
      input.isToday && input.nowLocalMinutes < endMin ? 'not_checked_in' : 'absent'
    return {
      firstCheckIn: null,
      lastCheckOut: null,
      totalDurationMs,
      overtimeMs,
      status,
      isLate: false,
      isEarlyDeparture: false
    }
  }

  const isLate = firstCheckInLocalMinutes !== null && firstCheckInLocalMinutes > graceDeadlineMin

  // Open entry present (today -> in_progress, past day -> incomplete); early departure not evaluated
  if (input.hasOpenEntry) {
    return {
      firstCheckIn,
      lastCheckOut,
      totalDurationMs,
      overtimeMs,
      status: input.isToday ? 'in_progress' : 'incomplete',
      isLate,
      isEarlyDeparture: false
    }
  }

  // Stopped qualifying entries present and no open entry
  let isEarlyDeparture = false
  const canEvaluateEarly = !(input.isToday && input.nowLocalMinutes < endMin)
  if (canEvaluateEarly && lastCheckOutEntry) {
    const endedLocal =
      typeof lastCheckOutEntry.endedLocalMinutes === 'number' &&
      typeof lastCheckOutEntry.endedLocalDate === 'string'
        ? {
            date: lastCheckOutEntry.endedLocalDate,
            minutes: lastCheckOutEntry.endedLocalMinutes
          }
        : toLocalDateAndMinutes(lastCheckOutEntry.ended_at, input.schedule.timezone)

    // Only early if check-out happened on the same local date before end_time
    if (endedLocal.date === input.date && endedLocal.minutes < endMin) {
      isEarlyDeparture = true
    }
  }

  let status: AttendanceStatus = 'present'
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
    isEarlyDeparture
  }
}
