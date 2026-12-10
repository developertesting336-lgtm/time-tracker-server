// server/src/services/projectBreakdownService.ts
// Per-project (employee) and per-employee-per-project (admin/manager) time breakdown queries.

import { getPool } from '../db.js'
import type { AdminScopeMode, UserRole } from '../types.js'
import { parseUtcDateRange } from './reportsService.js'
import { appendAssignedUserScopeCondition, appendProjectScopeCondition } from './scopeService.js'

export class ProjectBreakdownServiceError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
    this.name = 'ProjectBreakdownServiceError'
  }
}

export interface MyProjectSummaryItem {
  project_id: string | null
  project_name: string
  is_personal: boolean
  archived: boolean
  entry_count: number
  open_entries_count: number
  total_duration_ms: number
}

export interface EmployeeProjectBreakdownItem {
  user_id: string
  user_name: string
  user_email: string
  project_id: string
  project_name: string
  archived: boolean
  entry_count: number
  open_entries_count: number
  total_duration_ms: number
}

export interface ParsedOptionalDateRange {
  from: Date | null
  to: Date | null
}

/**
 * Reuses reportsService.parseUtcDateRange when `from` and `to` are supplied.
 * If both are omitted, returns nulls (all-time, no date range filter).
 * If exactly one is supplied, returns an error.
 */
export function resolveOptionalDateRange(
  rawFrom?: string,
  rawTo?: string,
  rawTz: string = 'UTC'
): { ok: true; range: ParsedOptionalDateRange } | { ok: false; error: string } {
  const hasFrom = typeof rawFrom === 'string' && rawFrom.trim().length > 0
  const hasTo = typeof rawTo === 'string' && rawTo.trim().length > 0

  if (hasFrom !== hasTo) {
    return { ok: false, error: 'from and to must be provided together' }
  }

  if (!hasFrom && !hasTo) {
    const parsedTz = parseUtcDateRange(undefined, undefined, rawTz)
    if (!parsedTz.ok) return { ok: false, error: parsedTz.error }
    return { ok: true, range: { from: null, to: null } }
  }

  const parsed = parseUtcDateRange(rawFrom, rawTo, rawTz)
  if (!parsed.ok) {
    return { ok: false, error: parsed.error }
  }

  return {
    ok: true,
    range: {
      from: parsed.from,
      to: parsed.to
    }
  }
}

function requirePool() {
  const pool = getPool()
  if (!pool) {
    throw new ProjectBreakdownServiceError(503, 'Project breakdown requires PostgreSQL')
  }
  return pool
}

export async function getMyProjectSummary(input: {
  userId: string
  from: Date | null
  to: Date | null
}): Promise<{
  from: string | null
  to: string | null
  grand_total_duration_ms: number
  grand_open_entries_count: number
  items: MyProjectSummaryItem[]
}> {
  const pool = requirePool()
  const conditions: string[] = ['t.user_id = $1']
  const params: unknown[] = [input.userId]

  if (input.from) {
    params.push(input.from.toISOString())
    conditions.push(`t.started_at >= $${params.length}`)
  }
  if (input.to) {
    params.push(input.to.toISOString())
    conditions.push(`t.started_at <= $${params.length}`)
  }

  const whereSql = `WHERE ${conditions.join(' AND ')}`

  const res = await pool.query<{
    project_id: string | null
    project_name: string
    is_personal: boolean
    archived: boolean
    entry_count: number
    open_entries_count: number
    total_duration_ms: string
  }>(
    `SELECT
       t.project_id,
       COALESCE(p.name, 'No Project') AS project_name,
       COALESCE(p.is_personal, false) AS is_personal,
       (p.archived_at IS NOT NULL) AS archived,
       COUNT(*) FILTER (WHERE t.status = 'stopped' AND t.ended_at IS NOT NULL)::int AS entry_count,
       COUNT(*) FILTER (WHERE t.status IN ('running', 'paused'))::int AS open_entries_count,
       COALESCE(SUM(t.duration_ms) FILTER (WHERE t.status = 'stopped' AND t.ended_at IS NOT NULL), 0)::bigint AS total_duration_ms
     FROM time_entries t
     LEFT JOIN projects p ON p.id = t.project_id
     ${whereSql}
     GROUP BY t.project_id, p.name, p.is_personal, p.archived_at
     ORDER BY total_duration_ms DESC, project_name ASC, t.project_id ASC`,
    params
  )

  const items: MyProjectSummaryItem[] = res.rows.map((r) => ({
    project_id: r.project_id,
    project_name: r.project_name,
    is_personal: Boolean(r.is_personal),
    archived: Boolean(r.archived),
    entry_count: Number(r.entry_count ?? 0),
    open_entries_count: Number(r.open_entries_count ?? 0),
    total_duration_ms: Number(r.total_duration_ms ?? 0)
  }))

  let grandTotalMs = 0
  let grandOpen = 0
  for (const item of items) {
    grandTotalMs += item.total_duration_ms
    grandOpen += item.open_entries_count
  }

  return {
    from: input.from ? input.from.toISOString() : null,
    to: input.to ? input.to.toISOString() : null,
    grand_total_duration_ms: grandTotalMs,
    grand_open_entries_count: grandOpen,
    items
  }
}

export async function getEmployeeProjectBreakdown(input: {
  viewerId: string
  viewerRole: UserRole
  viewerScopeMode: AdminScopeMode
  from: Date | null
  to: Date | null
  userId?: string
  projectId?: string
  limit: number
  offset: number
}): Promise<{
  from: string | null
  to: string | null
  total: number
  limit: number
  offset: number
  grand_total_duration_ms: number
  grand_open_entries_count: number
  items: EmployeeProjectBreakdownItem[]
}> {
  const pool = requirePool()
  const conditions: string[] = ['p.is_personal = false', 't.user_id IS NOT NULL', 't.project_id IS NOT NULL']
  const params: unknown[] = []

  if (input.from) {
    params.push(input.from.toISOString())
    conditions.push(`t.started_at >= $${params.length}`)
  }
  if (input.to) {
    params.push(input.to.toISOString())
    conditions.push(`t.started_at <= $${params.length}`)
  }
  if (input.userId) {
    params.push(input.userId)
    conditions.push(`t.user_id = $${params.length}`)
  }
  if (input.projectId) {
    params.push(input.projectId)
    conditions.push(`t.project_id = $${params.length}`)
  }

  appendProjectScopeCondition(
    conditions,
    params,
    'p',
    input.viewerId,
    input.viewerRole,
    input.viewerScopeMode,
    true
  )

  appendAssignedUserScopeCondition(
    conditions,
    params,
    't.user_id',
    'u.admin_id',
    input.viewerId,
    input.viewerRole,
    input.viewerScopeMode
  )

  const whereSql = `WHERE ${conditions.join(' AND ')}`

  const baseCte = `
    WITH grouped AS (
      SELECT
        t.user_id,
        COALESCE(u.name, 'Unknown') AS user_name,
        COALESCE(u.email, '') AS user_email,
        t.project_id,
        COALESCE(p.name, 'Unknown') AS project_name,
        (p.archived_at IS NOT NULL) AS archived,
        COUNT(*) FILTER (WHERE t.status = 'stopped' AND t.ended_at IS NOT NULL)::int AS entry_count,
        COUNT(*) FILTER (WHERE t.status IN ('running', 'paused'))::int AS open_entries_count,
        COALESCE(SUM(t.duration_ms) FILTER (WHERE t.status = 'stopped' AND t.ended_at IS NOT NULL), 0)::bigint AS total_duration_ms
      FROM time_entries t
      JOIN projects p ON p.id = t.project_id
      LEFT JOIN users u ON u.id = t.user_id
      ${whereSql}
      GROUP BY t.user_id, u.name, u.email, t.project_id, p.name, p.archived_at
    )
  `

  const limitParam = `$${params.length + 1}`
  const offsetParam = `$${params.length + 2}`

  const [totalsRes, rowsRes] = await Promise.all([
    pool.query<{
      total: string
      grand_total_duration_ms: string
      grand_open_entries_count: string
    }>(
      `${baseCte}
       SELECT
         COUNT(*)::text AS total,
         COALESCE(SUM(total_duration_ms), 0)::bigint::text AS grand_total_duration_ms,
         COALESCE(SUM(open_entries_count), 0)::bigint::text AS grand_open_entries_count
       FROM grouped`,
      params
    ),
    pool.query<{
      user_id: string
      user_name: string
      user_email: string
      project_id: string
      project_name: string
      archived: boolean
      entry_count: number
      open_entries_count: number
      total_duration_ms: string
    }>(
      `${baseCte}
       SELECT *
       FROM grouped
       ORDER BY total_duration_ms DESC, user_name ASC, project_name ASC, user_id ASC, project_id ASC
       LIMIT ${limitParam} OFFSET ${offsetParam}`,
      [...params, input.limit, input.offset]
    )
  ])

  const totalsRow = totalsRes.rows[0]

  return {
    from: input.from ? input.from.toISOString() : null,
    to: input.to ? input.to.toISOString() : null,
    total: Number(totalsRow?.total ?? 0),
    limit: input.limit,
    offset: input.offset,
    grand_total_duration_ms: Number(totalsRow?.grand_total_duration_ms ?? 0),
    grand_open_entries_count: Number(totalsRow?.grand_open_entries_count ?? 0),
    items: rowsRes.rows.map((r) => ({
      user_id: r.user_id,
      user_name: r.user_name,
      user_email: r.user_email,
      project_id: r.project_id,
      project_name: r.project_name,
      archived: Boolean(r.archived),
      entry_count: Number(r.entry_count ?? 0),
      open_entries_count: Number(r.open_entries_count ?? 0),
      total_duration_ms: Number(r.total_duration_ms ?? 0)
    }))
  }
}
