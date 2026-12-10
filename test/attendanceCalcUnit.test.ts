import { describe, expect, it } from 'vitest'
import {
  computeDailyAttendance,
  parseHhMmToMinutes,
  toLocalDateAndMinutes,
  type AttendanceScheduleCalc,
  type DailyAttendanceInput
} from '../src/services/attendanceCalc.js'

const BASE_SCHEDULE: AttendanceScheduleCalc = {
  start_time: '09:00',
  end_time: '18:00',
  grace_minutes: 15,
  standard_daily_minutes: 480,
  min_entry_seconds: 60,
  timezone: 'UTC'
}

function makeInput(overrides: Partial<DailyAttendanceInput> = {}): DailyAttendanceInput {
  return {
    date: '2026-12-10',
    isWorkingDay: true,
    isFuture: false,
    isToday: false,
    nowLocalMinutes: 19 * 60,
    qualifyingEntries: [],
    allStoppedDurationMs: 0,
    hasOpenEntry: false,
    openEntryStartedAt: null,
    schedule: BASE_SCHEDULE,
    ...overrides
  }
}

describe('attendanceCalc pure unit tests', () => {
  it('parses HH:MM to minutes since midnight and formats instants in target IANA timezone (including DST)', () => {
    expect(parseHhMmToMinutes('09:00')).toBe(540)
    expect(parseHhMmToMinutes('18:15')).toBe(1095)

    // America/New_York EDT (UTC-4) on 2026-07-01: 13:00Z -> 09:00 local
    expect(toLocalDateAndMinutes('2026-07-01T13:00:00.000Z', 'America/New_York')).toEqual({
      date: '2026-07-01',
      minutes: 9 * 60
    })

    // America/New_York EST (UTC-5) on 2026-12-10: 14:00Z -> 09:00 local
    expect(toLocalDateAndMinutes('2026-12-10T14:00:00.000Z', 'America/New_York')).toEqual({
      date: '2026-12-10',
      minutes: 9 * 60
    })
  })

  it('returns future status with zeroed fields', () => {
    const res = computeDailyAttendance(makeInput({ isFuture: true }))
    expect(res).toEqual({
      firstCheckIn: null,
      lastCheckOut: null,
      totalDurationMs: 0,
      overtimeMs: 0,
      status: 'future',
      isLate: false,
      isEarlyDeparture: false
    })
  })

  it('returns present when check-in is within grace boundary (exact start+grace is NOT late)', () => {
    const res = computeDailyAttendance(
      makeInput({
        qualifyingEntries: [
          {
            started_at: '2026-12-10T09:15:00.000Z',
            ended_at: '2026-12-10T18:00:00.000Z',
            duration_ms: 8 * 3600_000,
            startedLocalMinutes: 9 * 60 + 15,
            endedLocalDate: '2026-12-10',
            endedLocalMinutes: 18 * 60
          }
        ],
        allStoppedDurationMs: 8 * 3600_000
      })
    )
    expect(res.status).toBe('present')
    expect(res.isLate).toBe(false)
    expect(res.isEarlyDeparture).toBe(false)
    expect(res.overtimeMs).toBe(0)
  })

  it('returns late when check-in is 1 minute after start+grace', () => {
    const res = computeDailyAttendance(
      makeInput({
        qualifyingEntries: [
          {
            started_at: '2026-12-10T09:16:00.000Z',
            ended_at: '2026-12-10T18:00:00.000Z',
            duration_ms: 8 * 3600_000,
            startedLocalMinutes: 9 * 60 + 16,
            endedLocalDate: '2026-12-10',
            endedLocalMinutes: 18 * 60
          }
        ],
        allStoppedDurationMs: 8 * 3600_000
      })
    )
    expect(res.status).toBe('late')
    expect(res.isLate).toBe(true)
    expect(res.isEarlyDeparture).toBe(false)
  })

  it('returns early_departure when check-out is before end_time and late_early when both', () => {
    const earlyOnly = computeDailyAttendance(
      makeInput({
        qualifyingEntries: [
          {
            started_at: '2026-12-10T09:00:00.000Z',
            ended_at: '2026-12-10T17:30:00.000Z',
            duration_ms: 7.5 * 3600_000,
            startedLocalMinutes: 9 * 60,
            endedLocalDate: '2026-12-10',
            endedLocalMinutes: 17 * 60 + 30
          }
        ],
        allStoppedDurationMs: 7.5 * 3600_000
      })
    )
    expect(earlyOnly.status).toBe('early_departure')
    expect(earlyOnly.isEarlyDeparture).toBe(true)
    expect(earlyOnly.isLate).toBe(false)

    const both = computeDailyAttendance(
      makeInput({
        qualifyingEntries: [
          {
            started_at: '2026-12-10T09:30:00.000Z',
            ended_at: '2026-12-10T17:30:00.000Z',
            duration_ms: 7 * 3600_000,
            startedLocalMinutes: 9 * 60 + 30,
            endedLocalDate: '2026-12-10',
            endedLocalMinutes: 17 * 60 + 30
          }
        ],
        allStoppedDurationMs: 7 * 3600_000
      })
    )
    expect(both.status).toBe('late_early')
    expect(both.isLate).toBe(true)
    expect(both.isEarlyDeparture).toBe(true)
  })

  it('does not evaluate early departure on today before end_time has passed', () => {
    const res = computeDailyAttendance(
      makeInput({
        isToday: true,
        nowLocalMinutes: 15 * 60,
        qualifyingEntries: [
          {
            started_at: '2026-12-10T09:00:00.000Z',
            ended_at: '2026-12-10T14:00:00.000Z',
            duration_ms: 5 * 3600_000,
            startedLocalMinutes: 9 * 60,
            endedLocalDate: '2026-12-10',
            endedLocalMinutes: 14 * 60
          }
        ],
        allStoppedDurationMs: 5 * 3600_000
      })
    )
    expect(res.status).toBe('present')
    expect(res.isEarlyDeparture).toBe(false)
  })

  it('distinguishes not_checked_in vs absent at the end_time boundary', () => {
    const beforeEnd = computeDailyAttendance(
      makeInput({
        isToday: true,
        nowLocalMinutes: 18 * 60 - 1
      })
    )
    expect(beforeEnd.status).toBe('not_checked_in')

    const atEndToday = computeDailyAttendance(
      makeInput({
        isToday: true,
        nowLocalMinutes: 18 * 60
      })
    )
    expect(atEndToday.status).toBe('absent')

    const pastDay = computeDailyAttendance(makeInput({ isToday: false }))
    expect(pastDay.status).toBe('absent')
  })

  it('handles min-entry threshold: entries below minimum do not count as check-in/out', () => {
    const res = computeDailyAttendance(
      makeInput({
        qualifyingEntries: [
          {
            started_at: '2026-12-10T09:00:00.000Z',
            ended_at: '2026-12-10T09:00:45.000Z',
            duration_ms: 45_000,
            startedLocalMinutes: 9 * 60,
            endedLocalDate: '2026-12-10',
            endedLocalMinutes: 9 * 60
          }
        ],
        allStoppedDurationMs: 45_000
      })
    )
    expect(res.firstCheckIn).toBeNull()
    expect(res.lastCheckOut).toBeNull()
    expect(res.totalDurationMs).toBe(45_000)
    expect(res.status).toBe('absent')
  })

  it('computes overtime above 8h and 0 below 8h', () => {
    const over = computeDailyAttendance(
      makeInput({
        qualifyingEntries: [
          {
            started_at: '2026-12-10T09:00:00.000Z',
            ended_at: '2026-12-10T18:30:00.000Z',
            duration_ms: 9.5 * 3600_000,
            startedLocalMinutes: 9 * 60,
            endedLocalDate: '2026-12-10',
            endedLocalMinutes: 18 * 60 + 30
          }
        ],
        allStoppedDurationMs: 9.5 * 3600_000
      })
    )
    expect(over.overtimeMs).toBe(1.5 * 3600_000)

    const under = computeDailyAttendance(
      makeInput({
        qualifyingEntries: [
          {
            started_at: '2026-12-10T09:00:00.000Z',
            ended_at: '2026-12-10T18:00:00.000Z',
            duration_ms: 7 * 3600_000,
            startedLocalMinutes: 9 * 60,
            endedLocalDate: '2026-12-10',
            endedLocalMinutes: 18 * 60
          }
        ],
        allStoppedDurationMs: 7 * 3600_000
      })
    )
    expect(under.overtimeMs).toBe(0)
  })

  it('handles open entry today (in_progress) vs past day (incomplete)', () => {
    const todayOpen = computeDailyAttendance(
      makeInput({
        isToday: true,
        nowLocalMinutes: 14 * 60,
        hasOpenEntry: true,
        openEntryStartedAt: '2026-12-10T09:20:00.000Z',
        openEntryStartedLocalMinutes: 9 * 60 + 20,
        allStoppedDurationMs: 0
      })
    )
    expect(todayOpen.status).toBe('in_progress')
    expect(todayOpen.firstCheckIn).toBe('2026-12-10T09:20:00.000Z')
    expect(todayOpen.lastCheckOut).toBeNull()
    expect(todayOpen.isLate).toBe(true)
    expect(todayOpen.isEarlyDeparture).toBe(false)
    expect(todayOpen.totalDurationMs).toBe(0)

    const pastOpen = computeDailyAttendance(
      makeInput({
        isToday: false,
        hasOpenEntry: true,
        openEntryStartedAt: '2026-12-10T09:05:00.000Z',
        openEntryStartedLocalMinutes: 9 * 60 + 5,
        allStoppedDurationMs: 0
      })
    )
    expect(pastOpen.status).toBe('incomplete')
    expect(pastOpen.firstCheckIn).toBe('2026-12-10T09:05:00.000Z')
    expect(pastOpen.lastCheckOut).toBeNull()
    expect(pastOpen.isLate).toBe(false)
    expect(pastOpen.isEarlyDeparture).toBe(false)
  })

  it('handles off_day with entries: shows hours, no flags, no overtime', () => {
    const res = computeDailyAttendance(
      makeInput({
        isWorkingDay: false,
        qualifyingEntries: [
          {
            started_at: '2026-12-10T11:00:00.000Z',
            ended_at: '2026-12-10T20:00:00.000Z',
            duration_ms: 9 * 3600_000,
            startedLocalMinutes: 11 * 60,
            endedLocalDate: '2026-12-10',
            endedLocalMinutes: 20 * 60
          }
        ],
        allStoppedDurationMs: 9 * 3600_000
      })
    )
    expect(res.status).toBe('off_day')
    expect(res.totalDurationMs).toBe(9 * 3600_000)
    expect(res.overtimeMs).toBe(0)
    expect(res.isLate).toBe(false)
    expect(res.isEarlyDeparture).toBe(false)
  })
})
