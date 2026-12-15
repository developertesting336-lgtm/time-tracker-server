// server/src/services/activityCategoryService.ts
// App productivity category rules and per-user app time summary (Release A).

import { getPool } from '../db.js'
import type { ActivityCategory, AdminScopeMode, UserRole } from '../types.js'
import { toLocalDateAndSeconds } from './attendanceCalc.js'
import { getSchedule } from './attendanceScheduleService.js'
import { recordAuditLog } from './auditService.js'
import { parseUtcDateRange } from './reportsService.js'
import { appendAssignedUserScopeCondition } from './scopeService.js'

const MAX_SUMMARY_RANGE_DAYS = 92
const DATE_ONLY_REGEX = /^\d{4}-\d{2}-\d{2}$/

export class ActivityCategoryServiceError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
    this.name = 'ActivityCategoryServiceError'
  }
}

export interface AppCategoryListItem {
  app_name: string
  normalized_app: string
  category: ActivityCategory | null
  rule_exists: boolean
  total_ms: number
  updated_at: string | null
}

export interface UserActivityAppItem {
  app_name: string
  normalized_app: string
  category: ActivityCategory | null
  rule_exists: boolean
  total_ms: number
}

export interface UserActivitySummaryResponse {
  user_id: string
  from: string
  to: string
  timezone: string
  category_totals: {
    productive_ms: number
    neutral_ms: number
    unclassified_ms: number
    unproductive_ms: number
  }
  apps: UserActivityAppItem[]
}

export async function listAppCategories(input: {
  viewerId: string
  viewerRole: UserRole
  viewerScopeMode: AdminScopeMode
}): Promise<{ items: AppCategoryListItem[] }> {
  const pool = getPool()
  if (!pool) {
    throw new ActivityCategoryServiceError(503, 'Activity categories require PostgreSQL')
  }

  const params: unknown[] = []
  const segConditions: string[] = [
    `s.started_at >= NOW() - INTERVAL '90 days'`,
    `TRIM(s.app_name) <> ''`,
    `t.status = 'stopped'`,
    `t.ended_at IS NOT NULL`
  ]

  appendAssignedUserScopeCondition(
    segConditions,
    params,
    't.user_id',
    'u.admin_id',
    input.viewerId,
    input.viewerRole,
    input.viewerScopeMode
  )

  const whereSegClause = segConditions.join(' AND ')

  const res = await pool.query<{
    normalized_app: string
    app_name: string
    category: ActivityCategory | null
    rule_exists?: boolean
    total_ms: string | number
    updated_at: Date | string | null
  }>(
    `WITH recent_apps AS (
       SELECT
         LOWER(TRIM(s.app_name)) AS normalized_app,
         MIN(TRIM(s.app_name)) AS app_name,
         COALESCE(
           SUM(GREATEST(0, EXTRACT(EPOCH FROM (s.ended_at - s.started_at)) * 1000)),
           0
         )::bigint AS total_ms
       FROM activity_segments s
       INNER JOIN time_entries t ON t.id = s.entry_id
       INNER JOIN users u ON u.id = t.user_id
       WHERE ${whereSegClause}
       GROUP BY LOWER(TRIM(s.app_name))
     ),
     saved_rules AS (
       SELECT
         target_value AS normalized_app,
         category,
         updated_at
       FROM activity_category_rules
       WHERE target_type = 'app'
     ),
     combined AS (
       SELECT
         COALESCE(ra.normalized_app, sr.normalized_app) AS normalized_app,
         COALESCE(ra.app_name, sr.normalized_app) AS app_name,
         sr.category AS category,
         (sr.category IS NOT NULL) AS rule_exists,
         COALESCE(ra.total_ms, 0)::bigint AS total_ms,
         sr.updated_at AS updated_at
       FROM recent_apps ra
       FULL OUTER JOIN saved_rules sr
         ON sr.normalized_app = ra.normalized_app
     )
     SELECT normalized_app, app_name, category, rule_exists, total_ms, updated_at
     FROM combined
     ORDER BY total_ms DESC, app_name ASC`,
    params
  )

  return {
    items: res.rows.map((row) => ({
      app_name: row.app_name,
      normalized_app: row.normalized_app,
      category: row.category ?? null,
      rule_exists: row.rule_exists ?? row.category !== null,
      total_ms: Number(row.total_ms ?? 0),
      updated_at: row.updated_at ? new Date(row.updated_at).toISOString() : null
    }))
  }
}

export async function upsertAppCategory(input: {
  targetValue: string
  category: ActivityCategory
  actorId: string
}): Promise<{
  rule: {
    id: string
    target_type: 'app'
    target_value: string
    category: ActivityCategory
    updated_at: string
  }
}> {
  const pool = getPool()
  if (!pool) {
    throw new ActivityCategoryServiceError(503, 'Activity categories require PostgreSQL')
  }

  const normalized = input.targetValue.trim().toLowerCase()
  if (!normalized) {
    throw new ActivityCategoryServiceError(400, 'App name is required')
  }

  const res = await pool.query<{
    id: string
    target_type: 'app'
    target_value: string
    category: ActivityCategory
    updated_at: Date | string
  }>(
    `INSERT INTO activity_category_rules (
       target_type, target_value, category, updated_by, updated_at
     ) VALUES ('app', $1, $2, $3, NOW())
     ON CONFLICT (target_type, target_value)
     DO UPDATE SET
       category = EXCLUDED.category,
       updated_by = EXCLUDED.updated_by,
       updated_at = NOW()
     RETURNING id, target_type, target_value, category, updated_at`,
    [normalized, input.category, input.actorId]
  )

  const row = res.rows[0]
  await recordAuditLog({
    actorId: input.actorId,
    action: 'activity.category.update',
    targetType: 'activity_category_rule',
    targetId: row.id,
    metadata: {
      target_type: row.target_type,
      target_value: row.target_value,
      category: row.category
    }
  })

  return {
    rule: {
      id: row.id,
      target_type: row.target_type,
      target_value: row.target_value,
      category: row.category,
      updated_at: new Date(row.updated_at).toISOString()
    }
  }
}

export async function getUserActivitySummary(input: {
  targetUserId: string
  from?: string
  to?: string
}): Promise<UserActivitySummaryResponse> {
  const pool = getPool()
  if (!pool) {
    throw new ActivityCategoryServiceError(503, 'Activity summary requires PostgreSQL')
  }

  const hasFrom = Boolean(input.from && input.from.trim())
  const hasTo = Boolean(input.to && input.to.trim())
  if (hasFrom !== hasTo) {
    throw new ActivityCategoryServiceError(400, 'from and to must be provided together')
  }

  const schedule = await getSchedule()
  const tz = schedule.timezone
  const todayLocal = toLocalDateAndSeconds(new Date(), tz).date
  const fromDate = hasFrom ? input.from!.trim() : todayLocal
  const toDate = hasTo ? input.to!.trim() : todayLocal

  if (!DATE_ONLY_REGEX.test(fromDate) || !DATE_ONLY_REGEX.test(toDate)) {
    throw new ActivityCategoryServiceError(400, 'Invalid date (expected YYYY-MM-DD)')
  }

  const range = parseUtcDateRange(fromDate, toDate, tz)
  if (!range.ok) {
    throw new ActivityCategoryServiceError(400, range.error)
  }
  if (range.from > range.to) {
    throw new ActivityCategoryServiceError(400, 'from date cannot be after to date')
  }
  const spanDays = (range.to.getTime() - range.from.getTime()) / 86_400_000
  if (spanDays > MAX_SUMMARY_RANGE_DAYS) {
    throw new ActivityCategoryServiceError(
      400,
      `Date range cannot exceed ${MAX_SUMMARY_RANGE_DAYS} days`
    )
  }

  const res = await pool.query<{
    app_name: string
    normalized_app: string
    category: ActivityCategory | null
    rule_exists?: boolean
    total_ms: string | number
  }>(
    `SELECT
       MIN(TRIM(s.app_name)) AS app_name,
       LOWER(TRIM(s.app_name)) AS normalized_app,
       r.category AS category,
       (r.category IS NOT NULL) AS rule_exists,
       COALESCE(
         SUM(
           GREATEST(
             0,
             EXTRACT(
               EPOCH FROM (LEAST(s.ended_at, $3::timestamptz) - GREATEST(s.started_at, $2::timestamptz))
             ) * 1000
           )
         ),
         0
       )::bigint AS total_ms
     FROM activity_segments s
     INNER JOIN time_entries t ON t.id = s.entry_id
     LEFT JOIN activity_category_rules r
       ON r.target_type = 'app'
      AND r.target_value = LOWER(TRIM(s.app_name))
     WHERE t.user_id = $1
       AND t.status = 'stopped'
       AND t.ended_at IS NOT NULL
       AND s.ended_at > $2::timestamptz
       AND s.started_at < $3::timestamptz
       AND TRIM(s.app_name) <> ''
     GROUP BY LOWER(TRIM(s.app_name)), r.category
     ORDER BY total_ms DESC, app_name ASC`,
    [input.targetUserId, range.from.toISOString(), range.to.toISOString()]
  )

  const categoryTotals = {
    productive_ms: 0,
    neutral_ms: 0,
    unclassified_ms: 0,
    unproductive_ms: 0
  }

  const apps: UserActivityAppItem[] = res.rows.map((row) => {
    const totalMs = Number(row.total_ms ?? 0)
    if (row.category === 'productive') {
      categoryTotals.productive_ms += totalMs
    } else if (row.category === 'unproductive') {
      categoryTotals.unproductive_ms += totalMs
    } else if (row.category === 'neutral') {
      categoryTotals.neutral_ms += totalMs
    } else {
      categoryTotals.unclassified_ms += totalMs
    }
    return {
      app_name: row.app_name,
      normalized_app: row.normalized_app,
      category: row.category ?? null,
      rule_exists: row.rule_exists ?? row.category !== null,
      total_ms: totalMs
    }
  })

  return {
    user_id: input.targetUserId,
    from: fromDate,
    to: toDate,
    timezone: tz,
    category_totals: categoryTotals,
    apps
  }
}
