import { describe, expect, it } from 'vitest'
import {
  computeDailyAttendance,
  computeDailyAttendanceFromAggregates,
  parseHhMmToSeconds,
  toLocalDateAndSeconds,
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
    nowLocalSeconds: 19 * 3600,
    qualifyingEntries: [],
    allStoppedDurationMs: 0,
    hasOpenEntry: false,
    openEntryStartedAt: null,
    schedule: BASE_SCHEDULE,
    ...overrides
  }
}

describe('attendanceCalc pure unit tests', () => {
  it('parses HH:MM to seconds since midnight and handles DST transitions in America/New_York', () => {
    expect(parseHhMmToSeconds('09:00')).toBe(9 * 3600)
    expect(parseHhMmToSeconds('18:15')).toBe(18 * 3600 + 15 * 60)

    // Spring-forward DST day 2026-03-08 in America/New_York:
    // 06:59:59Z -> 01:59:59 EST, 07:00:00Z -> 03:00:00 EDT
    expect(toLocalDateAndSeconds('2026-03-08T06:59:59.000Z', 'America/New_York')).toEqual({
      date: '2026-03-08',
      seconds: 1 * 3600 + 59 * 60 + 59
    })
    expect(toLocalDateAndSeconds('2026-03-08T07:00:00.000Z', 'America/New_York')).toEqual({
      date: '2026-03-08',
      seconds: 3 * 3600
    })

    // Summer EDT (UTC-4) vs Winter EST (UTC-5)
    expect(toLocalDateAndSeconds('2026-07-01T13:00:00.000Z', 'America/New_York')).toEqual({
      date: '2026-07-01',
      seconds: 9 * 3600
    })
    expect(toLocalDateAndSeconds('2026-12-10T14:00:00.000Z', 'America/New_York')).toEqual({
      date: '2026-12-10',
      seconds: 9 * 3600
    })
  })

  it('evaluates late threshold in seconds: 09:15:00 is not late, 09:15:01 is late', () => {
    const onTime = computeDailyAttendance(
      makeInput({
        qualifyingEntries: [
          {
            started_at: '2026-12-10T09:15:00.000Z',
            ended_at: '2026-12-10T18:00:00.000Z',
            duration_ms: 8 * 3600_000,
            startedLocalSeconds: 9 * 3600 + 15 * 60,
            endedLocalDate: '2026-12-10',
            endedLocalSeconds: 18 * 3600
          }
        ],
        allStoppedDurationMs: 8 * 3600_000
      })
    )
    expect(onTime.status).toBe('present')
    expect(onTime.isLate).toBe(false)

    const oneSecLate = computeDailyAttendance(
      makeInput({
        qualifyingEntries: [
          {
            started_at: '2026-12-10T09:15:01.000Z',
            ended_at: '2026-12-10T18:00:00.000Z',
            duration_ms: 8 * 3600_000,
            startedLocalSeconds: 9 * 3600 + 15 * 60 + 1,
            endedLocalDate: '2026-12-10',
            endedLocalSeconds: 18 * 3600
          }
        ],
        allStoppedDurationMs: 8 * 3600_000
      })
    )
    expect(oneSecLate.status).toBe('late')
    expect(oneSecLate.isLate).toBe(true)
  })

  it('evaluates early departure in seconds: 17:59:59 is early, 18:00:00 is not', () => {
    const oneSecEarly = computeDailyAttendance(
      makeInput({
        qualifyingEntries: [
          {
            started_at: '2026-12-10T09:00:00.000Z',
            ended_at: '2026-12-10T17:59:59.000Z',
            duration_ms: 8 * 3600_000,
            startedLocalSeconds: 9 * 3600,
            endedLocalDate: '2026-12-10',
            endedLocalSeconds: 17 * 3600 + 59 * 60 + 59
          }
        ],
        allStoppedDurationMs: 8 * 3600_000
      })
    )
    expect(oneSecEarly.status).toBe('early_departure')
    expect(oneSecEarly.isEarlyDeparture).toBe(true)

    const exactEnd = computeDailyAttendance(
      makeInput({
        qualifyingEntries: [
          {
            started_at: '2026-12-10T09:00:00.000Z',
            ended_at: '2026-12-10T18:00:00.000Z',
            duration_ms: 8 * 3600_000,
            startedLocalSeconds: 9 * 3600,
            endedLocalDate: '2026-12-10',
            endedLocalSeconds: 18 * 3600
          }
        ],
        allStoppedDurationMs: 8 * 3600_000
      })
    )
    expect(exactEnd.status).toBe('present')
    expect(exactEnd.isEarlyDeparture).toBe(false)
  })

  it('returns future, late_early, and skips early departure on today before end_time', () => {
    expect(computeDailyAttendance(makeInput({ isFuture: true })).status).toBe('future')

    const both = computeDailyAttendance(
      makeInput({
        qualifyingEntries: [
          {
            started_at: '2026-12-10T09:30:00.000Z',
            ended_at: '2026-12-10T17:30:00.000Z',
            duration_ms: 7 * 3600_000,
            startedLocalSeconds: 9 * 3600 + 30 * 60,
            endedLocalDate: '2026-12-10',
            endedLocalSeconds: 17 * 3600 + 30 * 60
          }
        ],
        allStoppedDurationMs: 7 * 3600_000
      })
    )
    expect(both.status).toBe('late_early')

    const todayBeforeEnd = computeDailyAttendance(
      makeInput({
        isToday: true,
        nowLocalSeconds: 15 * 3600,
        qualifyingEntries: [
          {
            started_at: '2026-12-10T09:00:00.000Z',
            ended_at: '2026-12-10T14:00:00.000Z',
            duration_ms: 5 * 3600_000,
            startedLocalSeconds: 9 * 3600,
            endedLocalDate: '2026-12-10',
            endedLocalSeconds: 14 * 3600
          }
        ],
        allStoppedDurationMs: 5 * 3600_000
      })
    )
    expect(todayBeforeEnd.status).toBe('present')
    expect(todayBeforeEnd.isEarlyDeparture).toBe(false)
  })

  it('distinguishes not_checked_in vs absent, handles below-min entries, overtime, open entries, and off_day', () => {
    expect(
      computeDailyAttendance(makeInput({ isToday: true, nowLocalSeconds: 18 * 3600 - 1 })).status
    ).toBe('not_checked_in')
    expect(
      computeDailyAttendance(makeInput({ isToday: true, nowLocalSeconds: 18 * 3600 })).status
    ).toBe('absent')

    const belowMin = computeDailyAttendance(
      makeInput({
        qualifyingEntries: [
          {
            started_at: '2026-12-10T09:00:00.000Z',
            ended_at: '2026-12-10T09:00:45.000Z',
            duration_ms: 45_000,
            startedLocalSeconds: 9 * 3600,
            endedLocalDate: '2026-12-10',
            endedLocalSeconds: 9 * 3600 + 45
          }
        ],
        allStoppedDurationMs: 45_000
      })
    )
    expect(belowMin.firstCheckIn).toBeNull()
    expect(belowMin.lastCheckOut).toBeNull()
    expect(belowMin.totalDurationMs).toBe(45_000)
    expect(belowMin.status).toBe('absent')

    const over = computeDailyAttendance(
      makeInput({
        qualifyingEntries: [
          {
            started_at: '2026-12-10T09:00:00.000Z',
            ended_at: '2026-12-10T18:30:00.000Z',
            duration_ms: 9.5 * 3600_000,
            startedLocalSeconds: 9 * 3600,
            endedLocalDate: '2026-12-10',
            endedLocalSeconds: 18 * 3600 + 30 * 60
          }
        ],
        allStoppedDurationMs: 9.5 * 3600_000
      })
    )
    expect(over.overtimeMs).toBe(1.5 * 3600_000)

    const todayOpen = computeDailyAttendance(
      makeInput({
        isToday: true,
        nowLocalSeconds: 14 * 3600,
        hasOpenEntry: true,
        openEntryStartedAt: '2026-12-10T09:20:00.000Z',
        openEntryStartedLocalSeconds: 9 * 3600 + 20 * 60
      })
    )
    expect(todayOpen.status).toBe('in_progress')
    expect(todayOpen.isLate).toBe(true)

    const pastOpen = computeDailyAttendance(
      makeInput({
        isToday: false,
        hasOpenEntry: true,
        openEntryStartedAt: '2026-12-10T09:05:00.000Z',
        openEntryStartedLocalSeconds: 9 * 3600 + 5 * 60
      })
    )
    expect(pastOpen.status).toBe('incomplete')
    expect(pastOpen.isLate).toBe(false)

    const offDay = computeDailyAttendance(
      makeInput({
        isWorkingDay: false,
        qualifyingEntries: [
          {
            started_at: '2026-12-10T11:00:00.000Z',
            ended_at: '2026-12-10T20:00:00.000Z',
            duration_ms: 9 * 3600_000,
            startedLocalSeconds: 11 * 3600,
            endedLocalDate: '2026-12-10',
            endedLocalSeconds: 20 * 3600
          }
        ],
        allStoppedDurationMs: 9 * 3600_000
      })
    )
    expect(offDay.status).toBe('off_day')
    expect(offDay.totalDurationMs).toBe(9 * 3600_000)
    expect(offDay.overtimeMs).toBe(0)
    expect(offDay.isLate).toBe(false)
    expect(offDay.isEarlyDeparture).toBe(false)
  })

  it('computeDailyAttendanceFromAggregates produces identical results to computeDailyAttendance', () => {
    const entryRes = computeDailyAttendance(
      makeInput({
        qualifyingEntries: [
          {
            started_at: '2026-12-10T09:20:00.000Z',
            ended_at: '2026-12-10T13:00:00.000Z',
            duration_ms: 3 * 3600_000
          },
          {
            started_at: '2026-12-10T14:00:00.000Z',
            ended_at: '2026-12-10T17:45:00.000Z',
            duration_ms: 3.75 * 3600_000
          }
        ],
        allStoppedDurationMs: 6.75 * 3600_000
      })
    )
    const aggRes = computeDailyAttendanceFromAggregates({
      date: '2026-12-10',
      isWorkingDay: true,
      isFuture: false,
      isToday: false,
      nowLocalSeconds: 19 * 3600,
      firstQualifyingStartedAt: '2026-12-10T09:20:00.000Z',
      lastQualifyingEndedAt: '2026-12-10T17:45:00.000Z',
      allStoppedDurationMs: 6.75 * 3600_000,
      hasOpenEntry: false,
      earliestOpenStartedAt: null,
      schedule: BASE_SCHEDULE
    })
    expect(aggRes).toEqual(entryRes)
    expect(aggRes.status).toBe('late_early')
  })
})
