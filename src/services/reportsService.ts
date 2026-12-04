// server/src/services/reportsService.ts
// Parameterized PostgreSQL reporting queries with UTC date grouping and role scoping.

import { getPool } from '../db.js'
import type { UserRole } from '../types.js'

const MAX_RANGE_MS = 366 * 24 * 60 * 60 * 1000
const DATE_ONLY_REGEX = /^\d{4}-\d{2}-\d{2}$/

export interface ReportFilter {
  from: Date
  to: Date
  tz?: string
  projectId?: string
  userId?: string
  viewerId: string
  viewerRole: UserRole
  limit: number
  offset: number
}

export function isValidTimeZone(tz: string): boolean {
  try {
    Intl.DateTimeFormat(undefined, { timeZone: tz })
    return true
  } catch {
    return false
  }
}

function zonedWallTimeToUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  ms: number,
  timeZone: string
): Date {
  const utcGuess = Date.UTC(year, month - 1, day, hour, minute, second, ms)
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
  const getOffsetMs = (ts: number): number => {
    const parts = formatter.formatToParts(new Date(ts))
    const map: Record<string, number> = {}
    for (const p of parts) {
      if (p.type !== 'literal') map[p.type] = Number(p.value)
    }
    const h = map.hour === 24 ? 0 : map.hour
    const asUtc = Date.UTC(map.year, map.month - 1, map.day, h, map.minute, map.second, 0)
    const tsRounded = Math.floor(ts / 1000) * 1000
    return asUtc - tsRounded
  }
  const offset1 = getOffsetMs(utcGuess)
  const candidate = utcGuess - offset1
  const offset2 = getOffsetMs(candidate)
  return new Date(utcGuess - offset2)
}

export function parseUtcDateRange(
  rawFrom?: string,
  rawTo?: string,
  rawTz: string = 'UTC'
): { ok: true; from: Date; to: Date } | { ok: false; error: string } {
  const tz = rawTz.trim() || 'UTC'
  if (!isValidTimeZone(tz)) {
    return { ok: false, error: 'Invalid "tz" timezone (expected IANA timezone name)' }
  }

  const now = new Date()
  let from: Date
  let to: Date

  if (rawFrom) {
    const trimmed = rawFrom.trim()
    if (DATE_ONLY_REGEX.test(trimmed)) {
      const [y, m, d] = trimmed.split('-').map(Number)
      from = zonedWallTimeToUtc(y, m, d, 0, 0, 0, 0, tz)
    } else {
      from = new Date(trimmed)
    }
    if (Number.isNaN(from.getTime())) {
      return { ok: false, error: 'Invalid "from" date (expected ISO 8601 date or timestamp)' }
    }
  } else {
    const defaultStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()))
    defaultStart.setUTCDate(defaultStart.getUTCDate() - 30)
    from = defaultStart
  }

  if (rawTo) {
    const trimmed = rawTo.trim()
    if (DATE_ONLY_REGEX.test(trimmed)) {
      const [y, m, d] = trimmed.split('-').map(Number)
      to = zonedWallTimeToUtc(y, m, d, 23, 59, 59, 999, tz)
    } else {
      to = new Date(trimmed)
    }
    if (Number.isNaN(to.getTime())) {
      return { ok: false, error: 'Invalid "to" date (expected ISO 8601 date or timestamp)' }
    }
  } else {
    to = now
  }

  if (from.getTime() > to.getTime()) {
    return { ok: false, error: '"from" must be before or equal to "to"' }
  }

  if (to.getTime() - from.getTime() > MAX_RANGE_MS) {
    return { ok: false, error: 'Date range cannot exceed 366 days' }
  }

  return { ok: true, from, to }
}

function buildWhereClause(filter: ReportFilter): { sql: string; params: unknown[] } {
  const conditions: string[] = [
    `((t.started_at >= $1 AND t.started_at <= $2) OR (t.status IN ('running', 'paused') AND t.ended_at IS NULL AND t.started_at <= $2))`
  ]
  const params: unknown[] = [filter.from.toISOString(), filter.to.toISOString()]

  if (filter.projectId) {
    params.push(filter.projectId)
    conditions.push(`t.project_id = $${params.length}`)
  }

  if (filter.userId) {
    params.push(filter.userId)
    conditions.push(`t.user_id = $${params.length}`)
  }

  if (filter.viewerRole !== 'super_admin') {
    conditions.push(
      `EXISTS (
        SELECT 1 FROM users u_vis
        WHERE u_vis.id = t.user_id AND u_vis.role <> 'super_admin'
      )`
    )
  }

  if (filter.viewerRole === 'manager') {
    params.push(filter.viewerId)
    conditions.push(
      `EXISTS (
        SELECT 1 FROM project_members pm
        WHERE pm.project_id = t.project_id
          AND pm.user_id = $${params.length}
          AND pm.role_in_project = 'manager'
      )`
    )
  }

  return { sql: `WHERE ${conditions.join(' AND ')}`, params }
}

export async function getReportSummary(filter: ReportFilter) {
  const pool = getPool()!
  const { sql: whereSql, params } = buildWhereClause(filter)

  const totalsSql = `
    WITH bucket_sums AS (
      SELECT entry_id,
             COALESCE(SUM(key_count), 0)::bigint AS key_count,
             COALESCE(SUM(click_count), 0)::bigint AS click_count,
             COALESCE(SUM(mouse_active_seconds), 0)::bigint AS mouse_active_seconds
      FROM input_buckets
      GROUP BY entry_id
    )
    SELECT
      COUNT(*) FILTER (WHERE t.status = 'stopped' AND t.ended_at IS NOT NULL)::int AS entry_count,
      COALESCE(SUM(t.duration_ms) FILTER (WHERE t.status = 'stopped' AND t.ended_at IS NOT NULL), 0)::bigint AS total_duration_ms,
      COUNT(*) FILTER (WHERE t.status = 'stopped' AND t.ended_at IS NOT NULL AND t.flag_reason IN ('unknown_project', 'not_assigned'))::int AS flagged_entries_count,
      COALESCE(SUM(b.key_count), 0)::bigint AS key_count,
      COALESCE(SUM(b.click_count), 0)::bigint AS click_count,
      COALESCE(SUM(b.mouse_active_seconds), 0)::bigint AS mouse_active_seconds
    FROM time_entries t
    LEFT JOIN bucket_sums b ON b.entry_id = t.id
    ${whereSql}
  `

  const openSql = `
    SELECT t.id, t.user_id, u.name AS user_name, u.email AS user_email,
           t.project_id, p.name AS project_name, t.status, t.started_at
    FROM time_entries t
    LEFT JOIN users u ON u.id = t.user_id
    LEFT JOIN projects p ON p.id = t.project_id
    ${whereSql}
      AND t.status IN ('running', 'paused')
    ORDER BY t.started_at DESC
    LIMIT 100
  `

  const openCountSql = `
    SELECT COUNT(*)::int AS open_count
    FROM time_entries t
    ${whereSql}
      AND t.status IN ('running', 'paused')
  `

  const [totalsRes, openRes, openCountRes] = await Promise.all([
    pool.query(totalsSql, params),
    pool.query(openSql, params),
    pool.query(openCountSql, params)
  ])

  const row = totalsRes.rows[0]
  return {
    from: filter.from.toISOString(),
    to: filter.to.toISOString(),
    totals: {
      entry_count: Number(row.entry_count ?? 0),
      total_duration_ms: Number(row.total_duration_ms ?? 0),
      flagged_entries_count: Number(row.flagged_entries_count ?? 0),
      input_totals: {
        key_count: Number(row.key_count ?? 0),
        click_count: Number(row.click_count ?? 0),
        mouse_active_seconds: Number(row.mouse_active_seconds ?? 0)
      }
    },
    open_entries: {
      count: Number(openCountRes.rows[0]?.open_count ?? 0),
      entries: openRes.rows.map((r) => ({
        id: r.id,
        user_id: r.user_id,
        user_name: r.user_name ?? null,
        user_email: r.user_email ?? null,
        project_id: r.project_id,
        project_name: r.project_name ?? null,
        status: r.status,
        started_at: r.started_at
      }))
    }
  }
}

export async function getReportByUser(filter: ReportFilter) {
  const pool = getPool()!
  const { sql: whereSql, params } = buildWhereClause(filter)
  const limitParam = `$${params.length + 1}`
  const offsetParam = `$${params.length + 2}`

  const baseCte = `
    WITH bucket_sums AS (
      SELECT entry_id,
             COALESCE(SUM(key_count), 0)::bigint AS key_count,
             COALESCE(SUM(click_count), 0)::bigint AS click_count,
             COALESCE(SUM(mouse_active_seconds), 0)::bigint AS mouse_active_seconds
      FROM input_buckets
      GROUP BY entry_id
    ),
    grouped AS (
      SELECT
        t.user_id,
        COALESCE(u.name, 'Unknown') AS user_name,
        u.email AS user_email,
        COUNT(*) FILTER (WHERE t.status = 'stopped' AND t.ended_at IS NOT NULL)::int AS entry_count,
        COALESCE(SUM(t.duration_ms) FILTER (WHERE t.status = 'stopped' AND t.ended_at IS NOT NULL), 0)::bigint AS total_duration_ms,
        COUNT(*) FILTER (WHERE t.status = 'stopped' AND t.ended_at IS NOT NULL AND t.flag_reason IN ('unknown_project', 'not_assigned'))::int AS flagged_entries_count,
        COUNT(*) FILTER (WHERE t.status IN ('running', 'paused'))::int AS open_entries_count,
        COALESCE(SUM(b.key_count), 0)::bigint AS key_count,
        COALESCE(SUM(b.click_count), 0)::bigint AS click_count,
        COALESCE(SUM(b.mouse_active_seconds), 0)::bigint AS mouse_active_seconds
      FROM time_entries t
      LEFT JOIN users u ON u.id = t.user_id
      LEFT JOIN bucket_sums b ON b.entry_id = t.id
      ${whereSql}
      GROUP BY t.user_id, u.name, u.email
    )
  `

  const [countRes, rowsRes] = await Promise.all([
    pool.query(`${baseCte} SELECT COUNT(*)::int AS total FROM grouped`, params),
    pool.query(
      `${baseCte}
       SELECT * FROM grouped
       ORDER BY total_duration_ms DESC, user_name ASC
       LIMIT ${limitParam} OFFSET ${offsetParam}`,
      [...params, filter.limit, filter.offset]
    )
  ])

  return {
    from: filter.from.toISOString(),
    to: filter.to.toISOString(),
    total: Number(countRes.rows[0]?.total ?? 0),
    limit: filter.limit,
    offset: filter.offset,
    items: rowsRes.rows.map((r) => ({
      user_id: r.user_id,
      user_name: r.user_name,
      user_email: r.user_email ?? null,
      entry_count: Number(r.entry_count ?? 0),
      total_duration_ms: Number(r.total_duration_ms ?? 0),
      flagged_entries_count: Number(r.flagged_entries_count ?? 0),
      open_entries_count: Number(r.open_entries_count ?? 0),
      input_totals: {
        key_count: Number(r.key_count ?? 0),
        click_count: Number(r.click_count ?? 0),
        mouse_active_seconds: Number(r.mouse_active_seconds ?? 0)
      }
    }))
  }
}

export async function getReportByProject(filter: ReportFilter) {
  const pool = getPool()!
  const { sql: whereSql, params } = buildWhereClause(filter)
  const limitParam = `$${params.length + 1}`
  const offsetParam = `$${params.length + 2}`

  const baseCte = `
    WITH bucket_sums AS (
      SELECT entry_id,
             COALESCE(SUM(key_count), 0)::bigint AS key_count,
             COALESCE(SUM(click_count), 0)::bigint AS click_count,
             COALESCE(SUM(mouse_active_seconds), 0)::bigint AS mouse_active_seconds
      FROM input_buckets
      GROUP BY entry_id
    ),
    grouped AS (
      SELECT
        t.project_id,
        COALESCE(p.name, 'Unknown') AS project_name,
        COALESCE(p.is_personal, false) AS is_personal,
        COUNT(*) FILTER (WHERE t.status = 'stopped' AND t.ended_at IS NOT NULL)::int AS entry_count,
        COALESCE(SUM(t.duration_ms) FILTER (WHERE t.status = 'stopped' AND t.ended_at IS NOT NULL), 0)::bigint AS total_duration_ms,
        COUNT(*) FILTER (WHERE t.status = 'stopped' AND t.ended_at IS NOT NULL AND t.flag_reason IN ('unknown_project', 'not_assigned'))::int AS flagged_entries_count,
        COUNT(*) FILTER (WHERE t.status IN ('running', 'paused'))::int AS open_entries_count,
        COALESCE(SUM(b.key_count), 0)::bigint AS key_count,
        COALESCE(SUM(b.click_count), 0)::bigint AS click_count,
        COALESCE(SUM(b.mouse_active_seconds), 0)::bigint AS mouse_active_seconds
      FROM time_entries t
      LEFT JOIN projects p ON p.id = t.project_id
      LEFT JOIN bucket_sums b ON b.entry_id = t.id
      ${whereSql}
      GROUP BY t.project_id, p.name, p.is_personal
    )
  `

  const [countRes, rowsRes] = await Promise.all([
    pool.query(`${baseCte} SELECT COUNT(*)::int AS total FROM grouped`, params),
    pool.query(
      `${baseCte}
       SELECT * FROM grouped
       ORDER BY total_duration_ms DESC, project_name ASC
       LIMIT ${limitParam} OFFSET ${offsetParam}`,
      [...params, filter.limit, filter.offset]
    )
  ])

  return {
    from: filter.from.toISOString(),
    to: filter.to.toISOString(),
    total: Number(countRes.rows[0]?.total ?? 0),
    limit: filter.limit,
    offset: filter.offset,
    items: rowsRes.rows.map((r) => ({
      project_id: r.project_id,
      project_name: r.project_name,
      is_personal: Boolean(r.is_personal),
      entry_count: Number(r.entry_count ?? 0),
      total_duration_ms: Number(r.total_duration_ms ?? 0),
      flagged_entries_count: Number(r.flagged_entries_count ?? 0),
      open_entries_count: Number(r.open_entries_count ?? 0),
      input_totals: {
        key_count: Number(r.key_count ?? 0),
        click_count: Number(r.click_count ?? 0),
        mouse_active_seconds: Number(r.mouse_active_seconds ?? 0)
      }
    }))
  }
}

export async function getReportByDay(filter: ReportFilter) {
  const pool = getPool()!
  const { sql: whereSql, params } = buildWhereClause(filter)

  const tz = filter.tz ?? 'UTC'
  if (!isValidTimeZone(tz)) {
    throw new Error('Invalid "tz" timezone (expected IANA timezone name)')
  }

  const queryParams = [...params, tz]
  const tzParamIndex = queryParams.length
  const limitParam = `$${queryParams.length + 1}`
  const offsetParam = `$${queryParams.length + 2}`

  const baseCte = `
    WITH bucket_sums AS (
      SELECT entry_id,
             COALESCE(SUM(key_count), 0)::bigint AS key_count,
             COALESCE(SUM(click_count), 0)::bigint AS click_count,
             COALESCE(SUM(mouse_active_seconds), 0)::bigint AS mouse_active_seconds
      FROM input_buckets
      GROUP BY entry_id
    ),
    grouped AS (
      SELECT
        TO_CHAR(t.started_at AT TIME ZONE $${tzParamIndex}, 'YYYY-MM-DD') AS day_local,
        COUNT(*) FILTER (WHERE t.status = 'stopped' AND t.ended_at IS NOT NULL)::int AS entry_count,
        COALESCE(SUM(t.duration_ms) FILTER (WHERE t.status = 'stopped' AND t.ended_at IS NOT NULL), 0)::bigint AS total_duration_ms,
        COUNT(*) FILTER (WHERE t.status = 'stopped' AND t.ended_at IS NOT NULL AND t.flag_reason IN ('unknown_project', 'not_assigned'))::int AS flagged_entries_count,
        COUNT(*) FILTER (WHERE t.status IN ('running', 'paused'))::int AS open_entries_count,
        COALESCE(SUM(b.key_count), 0)::bigint AS key_count,
        COALESCE(SUM(b.click_count), 0)::bigint AS click_count,
        COALESCE(SUM(b.mouse_active_seconds), 0)::bigint AS mouse_active_seconds
      FROM time_entries t
      LEFT JOIN bucket_sums b ON b.entry_id = t.id
      ${whereSql}
      GROUP BY TO_CHAR(t.started_at AT TIME ZONE $${tzParamIndex}, 'YYYY-MM-DD')
    )
  `

  const [countRes, rowsRes] = await Promise.all([
    pool.query(`${baseCte} SELECT COUNT(*)::int AS total FROM grouped`, queryParams),
    pool.query(
      `${baseCte}
       SELECT * FROM grouped
       ORDER BY day_local ASC
       LIMIT ${limitParam} OFFSET ${offsetParam}`,
      [...queryParams, filter.limit, filter.offset]
    )
  ])

  return {
    from: filter.from.toISOString(),
    to: filter.to.toISOString(),
    total: Number(countRes.rows[0]?.total ?? 0),
    limit: filter.limit,
    offset: filter.offset,
    items: rowsRes.rows.map((r) => ({
      date: r.day_local,
      entry_count: Number(r.entry_count ?? 0),
      total_duration_ms: Number(r.total_duration_ms ?? 0),
      flagged_entries_count: Number(r.flagged_entries_count ?? 0),
      open_entries_count: Number(r.open_entries_count ?? 0),
      input_totals: {
        key_count: Number(r.key_count ?? 0),
        click_count: Number(r.click_count ?? 0),
        mouse_active_seconds: Number(r.mouse_active_seconds ?? 0)
      }
    }))
  }
}
