// server/src/services/attendanceLeaveHelper.ts
// Single-query-per-range loaders for approved leave days and mandatory holidays.

import type pg from 'pg'
import type { ApprovedLeaveContext } from './attendanceCalc.js'

export interface LeaveAndHolidayLookup {
  leaveMap: Map<string, ApprovedLeaveContext>
  holidaySet: Set<string>
}

export async function loadApprovedLeaveAndHolidaysForRange(
  pool: pg.Pool,
  userIds: string[],
  fromDate: string,
  toDate: string
): Promise<LeaveAndHolidayLookup> {
  const leaveMap = new Map<string, ApprovedLeaveContext>()
  const holidaySet = new Set<string>()

  if (userIds.length === 0) {
    return { leaveMap, holidaySet }
  }

  const [leaveRes, holidayRes] = await Promise.all([
    pool.query<{
      user_id: string
      leave_date: string
      day_fraction: string | number
      half_slot: 'full' | 'first_half' | 'second_half'
      leave_code: 'casual' | 'sick' | 'paid' | 'unpaid'
    }>(
      `SELECT
         d.user_id,
         d.leave_date::text AS leave_date,
         d.day_fraction,
         d.half_slot,
         lt.code AS leave_code
       FROM leave_request_days d
       INNER JOIN leave_requests r ON r.id = d.request_id
       INNER JOIN leave_types lt ON lt.id = r.leave_type_id
       WHERE d.user_id = ANY($1::uuid[])
         AND r.status = 'approved'
         AND d.leave_date >= $2::date
         AND d.leave_date <= $3::date`,
      [userIds, fromDate, toDate]
    ),
    pool.query<{ holiday_date: string }>(
      `SELECT holiday_date::text AS holiday_date
       FROM holidays
       WHERE is_optional = false
         AND holiday_date >= $1::date
         AND holiday_date <= $2::date`,
      [fromDate, toDate]
    )
  ])

  for (const h of holidayRes?.rows ?? []) {
    holidaySet.add(h.holiday_date.slice(0, 10))
  }

  for (const row of leaveRes?.rows ?? []) {
    const dateKey = row.leave_date.slice(0, 10)
    const key = `${row.user_id}|${dateKey}`
    const fraction = Number(row.day_fraction) >= 1 ? 1.0 : 0.5
    const existing = leaveMap.get(key)
    if (!existing) {
      leaveMap.set(key, {
        day_fraction: fraction,
        half_slot: row.half_slot,
        leave_code: row.leave_code
      })
    } else {
      // Combine two half-day approved leaves on the same day into full-day
      leaveMap.set(key, {
        day_fraction: Math.min(1.0, existing.day_fraction + fraction) as 0.5 | 1.0,
        half_slot: existing.day_fraction + fraction >= 1 ? 'full' : row.half_slot,
        leave_code: row.leave_code
      })
    }
  }

  return { leaveMap, holidaySet }
}

/**
 * Precedence: weekly-off > mandatory holiday > full-day leave > half-day leave > normal.
 * A holiday added after leave approval wins and the day is not counted as leave.
 */
export function resolveDayLeaveAndHolidayContext(
  date: string,
  isWorkingDay: boolean,
  userId: string,
  lookup: LeaveAndHolidayLookup
): {
  isHoliday: boolean
  leaveDay: ApprovedLeaveContext | null
  expectedFraction: number
} {
  if (!isWorkingDay) {
    return { isHoliday: false, leaveDay: null, expectedFraction: 0 }
  }
  if (lookup.holidaySet.has(date)) {
    return { isHoliday: true, leaveDay: null, expectedFraction: 0 }
  }
  const leaveDay = lookup.leaveMap.get(`${userId}|${date}`) ?? null
  if (leaveDay) {
    const expectedFraction = leaveDay.day_fraction >= 1.0 ? 0 : 0.5
    return { isHoliday: false, leaveDay, expectedFraction }
  }
  return { isHoliday: false, leaveDay: null, expectedFraction: 1 }
}
