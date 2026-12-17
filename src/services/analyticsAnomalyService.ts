// server/src/services/analyticsAnomalyService.ts
// Deterministic statistical anomaly detection over stopped time_entries, input_buckets,
// attendance_schedules, and activity_segments category rules (zero LLM calls).

import {
  ANOMALY_AFTER_HOURS_BUFFER_SECONDS,
  ANOMALY_AFTER_HOURS_MIN_MINUTES,
  ANOMALY_AI_LABEL,
  ANOMALY_BASELINE_DAYS,
  ANOMALY_HOURS_MIN_DEVIATION_MINUTES,
  ANOMALY_LOW_INPUT_MIN_BASELINE_SESSIONS,
  ANOMALY_LOW_INPUT_MIN_SESSION_MINUTES,
  ANOMALY_LOW_INPUT_RATIO_THRESHOLD,
  ANOMALY_MIN_ACTIVE_DAYS,
  ANOMALY_STATS_DISCLAIMER,
  ANOMALY_UNPRODUCTIVE_MIN_MINUTES,
  ANOMALY_Z_SCORE_THRESHOLD
} from '../constants/anomalyThresholds.js'
import { BROWSER_APPS_LIST } from '../constants/browserApps.js'
import { getPool } from '../db.js'
import type { AdminScopeMode, AnomalyType, UserRole } from '../types.js'
import { toLocalDateAndSeconds } from './attendanceCalc.js'
import {
  loadApprovedLeaveAndHolidaysForRange,
  resolveDayLeaveAndHolidayContext,
  type LeaveAndHolidayLookup
} from './attendanceLeaveHelper.js'
import { parseUtcDateRange } from './reportsService.js'
import {
  AnalyticsServiceError,
  MAX_ANALYTICS_LIMIT,
  addDays,
  buildUserScopeAndSearch,
  loadNormalizedSchedule,
  resolveAnalyticsRange
} from './analyticsService.js'
import { computeMean, computeStdDev, computeZScore } from './anomalyStats.js'

export interface AnomalyItem {
  user_id: string
  user_name: string
  user_email: string
  date: string
  anomaly_type: AnomalyType
  z_score: number
  baseline_value: number
  observed_value: number
  unit: 'minutes' | 'events_per_min'
  description: string
}

export interface AnalyticsAnomaliesResponse {
  from: string
  to: string
  timezone: string
  label: string
  disclaimer: string
  total: number
  limit: number
  offset: number
  items: AnomalyItem[]
}

interface EntryRow {
  entry_id: string
  user_id: string
  local_date: string
  started_at: Date | string
  ended_at: Date | string
  duration_ms: string | number
  input_events: string | number
  bucket_count: string | number
}

interface UnproductiveRow {
  user_id: string
  local_date: string
  unproductive_ms: string | number
}

function parseHhMmToSeconds(hhMm: string): number {
  const [h, m] = hhMm.split(':').map(Number)
  return (h || 0) * 3600 + (m || 0) * 60
}

function computeAfterHoursMsForEntry(
  startedAt: Date | string,
  endedAt: Date | string,
  timezone: string,
  windowStartSec: number,
  windowEndSec: number
): number {
  const startLocal = toLocalDateAndSeconds(startedAt, timezone)
  const endLocal = toLocalDateAndSeconds(endedAt, timezone)
  if (startLocal.date !== endLocal.date) {
    // Entry crossed midnight: treat portion after 24:00 as after-hours
    const sameDayTotal = Math.max(0, 86400 - startLocal.seconds)
    const inWindow = Math.max(
      0,
      Math.min(86400, windowEndSec) - Math.max(startLocal.seconds, windowStartSec)
    )
    const afterMidnightMs = Math.max(0, endLocal.seconds) * 1000
    return Math.max(0, (sameDayTotal - inWindow) * 1000) + afterMidnightMs
  }
  const s = startLocal.seconds
  const e = Math.max(s, endLocal.seconds)
  const totalSec = e - s
  const overlapStart = Math.max(s, windowStartSec)
  const overlapEnd = Math.min(e, windowEndSec)
  const inWindowSec = Math.max(0, overlapEnd - overlapStart)
  return Math.max(0, (totalSec - inWindowSec) * 1000)
}

function round1(val: number): number {
  return Math.round(val * 10) / 10
}

function enumerateDates(from: string, to: string): string[] {
  const out: string[] = []
  let cur = from
  while (cur <= to) {
    out.push(cur)
    cur = addDays(cur, 1)
  }
  return out
}

function getIsoWeekday(yyyyMmDd: string): number {
  const [y, m, d] = yyyyMmDd.split('-').map(Number)
  const jsDay = new Date(Date.UTC(y, m - 1, d)).getUTCDay()
  return jsDay === 0 ? 7 : jsDay
}

function detectAnomaliesForUser(input: {
  user: { user_id: string; user_name: string; user_email: string; created_local_date: string }
  targetDates: string[]
  entriesByDate: Map<string, EntryRow[]>
  unproductiveMsByDate: Map<string, number>
  hasCategoryRules: boolean
  timezone: string
  todayLocal: string
  workingDays: Set<number>
  windowStartSec: number
  windowEndSec: number
  leaveLookup?: LeaveAndHolidayLookup
}): AnomalyItem[] {
  const results: AnomalyItem[] = []

  // Precompute per-day totals
  const dailyDurationMin = new Map<string, number>()
  const dailyAfterHoursMin = new Map<string, number>()

  for (const [d, rows] of input.entriesByDate.entries()) {
    let durMs = 0
    let afterMs = 0
    for (const r of rows) {
      durMs += Number(r.duration_ms ?? 0)
      afterMs += computeAfterHoursMsForEntry(
        r.started_at,
        r.ended_at,
        input.timezone,
        input.windowStartSec,
        input.windowEndSec
      )
    }
    dailyDurationMin.set(d, durMs / 60_000)
    dailyAfterHoursMin.set(d, afterMs / 60_000)
  }

  for (const targetDate of input.targetDates) {
    if (targetDate < input.user.created_local_date) continue
    const isWorkingDay = input.workingDays.has(getIsoWeekday(targetDate))
    const dayCtx = input.leaveLookup
      ? resolveDayLeaveAndHolidayContext(targetDate, isWorkingDay, input.user.user_id, input.leaveLookup)
      : { isHoliday: false, leaveDay: null, expectedFraction: isWorkingDay ? 1 : 0 }

    const todayDurationMin = dailyDurationMin.get(targetDate) ?? 0
    if (
      !dayCtx.isHoliday &&
      dayCtx.leaveDay &&
      dayCtx.leaveDay.day_fraction >= 1.0 &&
      todayDurationMin > 0
    ) {
      results.push({
        user_id: input.user.user_id,
        user_name: input.user.user_name,
        user_email: input.user.user_email,
        date: targetDate,
        anomaly_type: 'work_on_leave',
        z_score: 0,
        baseline_value: 0,
        observed_value: round1(todayDurationMin),
        unit: 'minutes',
        description: `Tracked ${Math.round(todayDurationMin)}m on an approved full-day leave.`
      })
    }

    const baselineEnd = addDays(targetDate, -1)
    const rawStart = addDays(targetDate, -ANOMALY_BASELINE_DAYS)
    const baselineStart =
      rawStart > input.user.created_local_date ? rawStart : input.user.created_local_date
    if (baselineStart > baselineEnd) continue

    const baselineDates = enumerateDates(baselineStart, baselineEnd)
    const activeDurationSeries: number[] = []
    const afterHoursSeries: number[] = []
    const unproductiveSeries: number[] = []
    const baselineSessionRates: number[] = []
    let baselineBucketEvents = 0
    let baselineBucketMin = 0

    for (const bd of baselineDates) {
      const min = dailyDurationMin.get(bd) ?? 0
      if (min > 0) {
        activeDurationSeries.push(min)
        afterHoursSeries.push(dailyAfterHoursMin.get(bd) ?? 0)
        unproductiveSeries.push((input.unproductiveMsByDate.get(bd) ?? 0) / 60_000)
      }
      const dayRows = input.entriesByDate.get(bd) ?? []
      for (const r of dayRows) {
        if (Number(r.bucket_count ?? 0) > 0) {
          const entryMin = Number(r.duration_ms ?? 0) / 60_000
          if (entryMin > 0) {
            const ev = Number(r.input_events ?? 0)
            baselineBucketEvents += ev
            baselineBucketMin += entryMin
            baselineSessionRates.push(ev / entryMin)
          }
        }
      }
    }

    if (activeDurationSeries.length < ANOMALY_MIN_ACTIVE_DAYS) {
      continue
    }

    if (
      isWorkingDay &&
      !dayCtx.isHoliday &&
      !(dayCtx.leaveDay && dayCtx.leaveDay.day_fraction >= 1.0) &&
      targetDate < input.todayLocal
    ) {
      const todayMin = dailyDurationMin.get(targetDate) ?? 0
      const durMean = computeMean(activeDurationSeries)
      const durStd = computeStdDev(activeDurationSeries, durMean)
      const durZ = computeZScore(todayMin, durMean, durStd)

      if (
        durZ !== null &&
        durZ > ANOMALY_Z_SCORE_THRESHOLD &&
        todayMin - durMean >= ANOMALY_HOURS_MIN_DEVIATION_MINUTES
      ) {
        results.push({
          user_id: input.user.user_id,
          user_name: input.user.user_name,
          user_email: input.user.user_email,
          date: targetDate,
          anomaly_type: 'hours_spike',
          z_score: durZ,
          baseline_value: round1(durMean),
          observed_value: round1(todayMin),
          unit: 'minutes',
          description: `Tracked ${Math.round(todayMin)}m vs ${Math.round(durMean)}m 28-day average (z=${durZ}).`
        })
      } else if (
        durZ !== null &&
        durZ < -ANOMALY_Z_SCORE_THRESHOLD &&
        durMean - todayMin >= ANOMALY_HOURS_MIN_DEVIATION_MINUTES
      ) {
        results.push({
          user_id: input.user.user_id,
          user_name: input.user.user_name,
          user_email: input.user.user_email,
          date: targetDate,
          anomaly_type: 'hours_drop',
          z_score: durZ,
          baseline_value: round1(durMean),
          observed_value: round1(todayMin),
          unit: 'minutes',
          description: `Tracked ${Math.round(todayMin)}m vs ${Math.round(durMean)}m 28-day average (z=${durZ}).`
        })
      }
    }

    // after_hours_burst
    const todayAfterMin = dailyAfterHoursMin.get(targetDate) ?? 0
    if (todayAfterMin >= ANOMALY_AFTER_HOURS_MIN_MINUTES) {
      const ahMean = computeMean(afterHoursSeries)
      const ahStd = computeStdDev(afterHoursSeries, ahMean)
      const ahZ = computeZScore(todayAfterMin, ahMean, ahStd)
      if (ahZ !== null && ahZ > ANOMALY_Z_SCORE_THRESHOLD) {
        results.push({
          user_id: input.user.user_id,
          user_name: input.user.user_name,
          user_email: input.user.user_email,
          date: targetDate,
          anomaly_type: 'after_hours_burst',
          z_score: ahZ,
          baseline_value: round1(ahMean),
          observed_value: round1(todayAfterMin),
          unit: 'minutes',
          description: `After-hours tracked time ${Math.round(todayAfterMin)}m vs ${Math.round(ahMean)}m baseline (z=${ahZ}).`
        })
      }
    }

    // low_input_long_session (only from sessions with input_buckets rows; >= 5 baseline sessions required)
    const baselineRate = baselineBucketMin > 0 ? baselineBucketEvents / baselineBucketMin : 0
    if (
      baselineSessionRates.length >= ANOMALY_LOW_INPUT_MIN_BASELINE_SESSIONS &&
      baselineRate > 0
    ) {
      const dayEntries = input.entriesByDate.get(targetDate) ?? []
      let worstSessionRate: number | null = null
      let worstSessionMin = 0
      for (const entry of dayEntries) {
        if (Number(entry.bucket_count ?? 0) <= 0) continue
        const entryMin = Number(entry.duration_ms ?? 0) / 60_000
        if (entryMin > ANOMALY_LOW_INPUT_MIN_SESSION_MINUTES) {
          const rate = Number(entry.input_events ?? 0) / entryMin
          if (rate < baselineRate * ANOMALY_LOW_INPUT_RATIO_THRESHOLD) {
            if (worstSessionRate === null || rate < worstSessionRate) {
              worstSessionRate = rate
              worstSessionMin = entryMin
            }
          }
        }
      }
      if (worstSessionRate !== null) {
        const rateMean = computeMean(baselineSessionRates)
        const rateStd = computeStdDev(baselineSessionRates, rateMean)
        const rateZ = computeZScore(worstSessionRate, rateMean, rateStd)
        if (rateZ !== null && rateZ < -ANOMALY_Z_SCORE_THRESHOLD) {
          results.push({
            user_id: input.user.user_id,
            user_name: input.user.user_name,
            user_email: input.user.user_email,
            date: targetDate,
            anomaly_type: 'low_input_long_session',
            z_score: rateZ,
            baseline_value: round1(baselineRate),
            observed_value: round1(worstSessionRate),
            unit: 'events_per_min',
            description: `Session of ${Math.round(worstSessionMin)}m averaged ${round1(worstSessionRate)} events/min vs ${round1(baselineRate)} baseline (z=${rateZ}).`
          })
        }
      }
    }

    // unproductive_spike (only when activity_category_rules exist)
    if (input.hasCategoryRules) {
      const todayUnprodMin = (input.unproductiveMsByDate.get(targetDate) ?? 0) / 60_000
      if (todayUnprodMin >= ANOMALY_UNPRODUCTIVE_MIN_MINUTES) {
        const unprodMean = computeMean(unproductiveSeries)
        const unprodStd = computeStdDev(unproductiveSeries, unprodMean)
        const unprodZ = computeZScore(todayUnprodMin, unprodMean, unprodStd)
        if (unprodZ !== null && unprodZ > ANOMALY_Z_SCORE_THRESHOLD) {
          results.push({
            user_id: input.user.user_id,
            user_name: input.user.user_name,
            user_email: input.user.user_email,
            date: targetDate,
            anomaly_type: 'unproductive_spike',
            z_score: unprodZ,
            baseline_value: round1(unprodMean),
            observed_value: round1(todayUnprodMin),
            unit: 'minutes',
            description: `Unproductive-categorized time ${Math.round(todayUnprodMin)}m vs ${Math.round(unprodMean)}m baseline (z=${unprodZ}).`
          })
        }
      }
    }
  }

  return results
}

function compareAnomalies(a: AnomalyItem, b: AnomalyItem): number {
  const severityDiff = Math.abs(b.z_score) - Math.abs(a.z_score)
  if (severityDiff !== 0) return severityDiff
  if (a.date !== b.date) return b.date.localeCompare(a.date)
  const nameDiff = a.user_name.localeCompare(b.user_name)
  if (nameDiff !== 0) return nameDiff
  const idDiff = a.user_id.localeCompare(b.user_id)
  if (idDiff !== 0) return idDiff
  return a.anomaly_type.localeCompare(b.anomaly_type)
}

async function computeAnomaliesForUsers(input: {
  users: Array<{
    user_id: string
    user_name: string
    user_email: string
    created_local_date: string
  }>
  from: string
  to: string
  timezone: string
  todayLocal: string
  workingDays: number[]
  startTime: string
  endTime: string
}): Promise<AnomalyItem[]> {
  const pool = getPool()
  if (!pool || input.users.length === 0) return []

  const userIds = input.users.map((u) => u.user_id)
  const baselineStart = addDays(input.from, -ANOMALY_BASELINE_DAYS)
  const fullRange = parseUtcDateRange(baselineStart, input.to, input.timezone)
  if (!fullRange.ok) {
    throw new AnalyticsServiceError(400, fullRange.error)
  }

  const entriesRes = await pool.query<EntryRow>(
    `SELECT
       t.id AS entry_id,
       t.user_id,
       (t.started_at AT TIME ZONE $4)::date::text AS local_date,
       t.started_at,
       t.ended_at,
       t.duration_ms,
       COALESCE(SUM(b.click_count + b.key_count), 0)::bigint AS input_events,
       COUNT(b.entry_id)::int AS bucket_count
     FROM time_entries t
     LEFT JOIN input_buckets b ON b.entry_id = t.id
     WHERE t.user_id = ANY($1::uuid[])
       AND t.status = 'stopped'
       AND t.ended_at IS NOT NULL
       AND t.started_at >= $2::timestamptz
       AND t.started_at <= $3::timestamptz
     GROUP BY t.id, t.user_id, t.started_at, t.ended_at, t.duration_ms`,
    [userIds, fullRange.from.toISOString(), fullRange.to.toISOString(), input.timezone]
  )

  const rulesCntRes = await pool.query<{ cnt: number }>(
    `SELECT COUNT(*)::int AS cnt FROM activity_category_rules`
  )
  const hasCategoryRules = Number(rulesCntRes.rows[0]?.cnt ?? 0) > 0

  const unprodByUser = new Map<string, Map<string, number>>()
  if (hasCategoryRules) {
    const unprodRes = await pool.query<UnproductiveRow>(
      `WITH segs AS (
         SELECT
           t.user_id,
           (t.started_at AT TIME ZONE $4)::date::text AS local_date,
           GREATEST(0, EXTRACT(EPOCH FROM (s.ended_at - s.started_at)) * 1000) AS seg_ms,
           CASE
             WHEN LOWER(REGEXP_REPLACE(TRIM(s.app_name), '\\.exe$', '', 'i')) = ANY($5::text[]) THEN 'neutral'
             ELSE r.category
           END AS effective_category
         FROM activity_segments s
         INNER JOIN time_entries t ON t.id = s.entry_id
         LEFT JOIN activity_category_rules r
           ON r.target_type = 'app'
          AND r.target_value = LOWER(REGEXP_REPLACE(TRIM(s.app_name), '\\.exe$', '', 'i'))
         WHERE t.user_id = ANY($1::uuid[])
           AND t.status = 'stopped'
           AND t.ended_at IS NOT NULL
           AND t.started_at >= $2::timestamptz
           AND t.started_at <= $3::timestamptz
           AND TRIM(s.app_name) <> ''
       )
       SELECT
         user_id,
         local_date,
         COALESCE(SUM(seg_ms), 0)::bigint AS unproductive_ms
       FROM segs
       WHERE effective_category = 'unproductive'
       GROUP BY user_id, local_date`,
      [
        userIds,
        fullRange.from.toISOString(),
        fullRange.to.toISOString(),
        input.timezone,
        BROWSER_APPS_LIST
      ]
    )
    for (const row of unprodRes.rows) {
      let map = unprodByUser.get(row.user_id)
      if (!map) {
        map = new Map()
        unprodByUser.set(row.user_id, map)
      }
      map.set(row.local_date, Number(row.unproductive_ms ?? 0))
    }
  }

  const entriesByUser = new Map<string, Map<string, EntryRow[]>>()
  for (const row of entriesRes.rows) {
    let byDate = entriesByUser.get(row.user_id)
    if (!byDate) {
      byDate = new Map()
      entriesByUser.set(row.user_id, byDate)
    }
    const list = byDate.get(row.local_date) ?? []
    list.push(row)
    byDate.set(row.local_date, list)
  }

  const windowStartSec = Math.max(0, parseHhMmToSeconds(input.startTime) - ANOMALY_AFTER_HOURS_BUFFER_SECONDS)
  const windowEndSec = Math.min(86400, parseHhMmToSeconds(input.endTime) + ANOMALY_AFTER_HOURS_BUFFER_SECONDS)
  const targetDates = enumerateDates(input.from, input.to)
  const leaveLookup = await loadApprovedLeaveAndHolidaysForRange(
    pool,
    userIds,
    input.from,
    input.to
  )

  const workingDaysSet = new Set(input.workingDays)
  const allItems: AnomalyItem[] = []
  for (const user of input.users) {
    const detected = detectAnomaliesForUser({
      user,
      targetDates,
      entriesByDate: entriesByUser.get(user.user_id) ?? new Map(),
      unproductiveMsByDate: unprodByUser.get(user.user_id) ?? new Map(),
      hasCategoryRules,
      timezone: input.timezone,
      todayLocal: input.todayLocal,
      workingDays: workingDaysSet,
      windowStartSec,
      windowEndSec,
      leaveLookup
    })
    allItems.push(...detected)
  }

  allItems.sort(compareAnomalies)
  return allItems
}

export async function getAnalyticsAnomalies(input: {
  viewerId: string
  viewerRole: UserRole
  viewerScopeMode: AdminScopeMode
  from?: string
  to?: string
  q?: string
  limit: number
  offset: number
}): Promise<AnalyticsAnomaliesResponse> {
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

  interface ScopedUserRow {
    user_id: string
    user_name: string
    user_email: string
    created_local_date: string
  }

  const tzIdx = params.length + 1
  const limIdx = params.length + 2
  const offIdx = params.length + 3
  const usersSql = `SELECT
       u.id AS user_id,
       u.name AS user_name,
       u.email AS user_email,
       (u.created_at AT TIME ZONE $${tzIdx})::date::text AS created_local_date
     FROM users u
     WHERE ${whereSql}
     ORDER BY u.name ASC, u.id ASC
     LIMIT $${limIdx} OFFSET $${offIdx}`

  const allAnomalies: AnomalyItem[] = []
  let userOffset = 0
  const maxUserBatches = 50
  for (let batch = 0; batch < maxUserBatches; batch++) {
    const usersRes = await pool.query<ScopedUserRow>(usersSql, [
      ...params,
      schedule.timezone,
      MAX_ANALYTICS_LIMIT,
      userOffset
    ])
    if (usersRes.rows.length === 0) break

    const batchAnomalies = await computeAnomaliesForUsers({
      users: usersRes.rows,
      from: range.from,
      to: range.to,
      timezone: schedule.timezone,
      todayLocal: nowLocal.date,
      workingDays: schedule.working_days,
      startTime: schedule.start_time,
      endTime: schedule.end_time
    })
    allAnomalies.push(...batchAnomalies)

    if (usersRes.rows.length < MAX_ANALYTICS_LIMIT) break
    userOffset += usersRes.rows.length
  }

  allAnomalies.sort(compareAnomalies)
  const total = allAnomalies.length
  const items = allAnomalies.slice(input.offset, input.offset + input.limit)

  return {
    from: range.from,
    to: range.to,
    timezone: schedule.timezone,
    label: ANOMALY_AI_LABEL,
    disclaimer: ANOMALY_STATS_DISCLAIMER,
    total,
    limit: input.limit,
    offset: input.offset,
    items
  }
}

export async function getAnomalyForExplain(input: {
  targetUserId: string
  date: string
  anomalyType: AnomalyType
}): Promise<AnomalyItem | null> {
  const pool = getPool()
  if (!pool) throw new AnalyticsServiceError(503, 'Analytics requires PostgreSQL')

  const { schedule, nowLocal } = await loadNormalizedSchedule()
  const userRes = await pool.query<{
    user_id: string
    user_name: string
    user_email: string
    created_local_date: string
  }>(
    `SELECT
       u.id AS user_id,
       u.name AS user_name,
       u.email AS user_email,
       (u.created_at AT TIME ZONE $2)::date::text AS created_local_date
     FROM users u
     WHERE u.id = $1 AND u.is_active = true`,
    [input.targetUserId, schedule.timezone]
  )
  if (userRes.rows.length === 0) return null

  const items = await computeAnomaliesForUsers({
    users: userRes.rows,
    from: input.date,
    to: input.date,
    timezone: schedule.timezone,
    todayLocal: nowLocal.date,
    workingDays: schedule.working_days,
    startTime: schedule.start_time,
    endTime: schedule.end_time
  })
  return items.find((item) => item.anomaly_type === input.anomalyType) ?? null
}
