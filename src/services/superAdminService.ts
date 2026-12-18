// server/src/services/superAdminService.ts
// Super Admin dashboard stats, centralized user/admin management, block/unblock,
// permissions, user assignment, and screenshot monitoring overview.

import crypto from 'crypto'
import pg from 'pg'
import { getPool } from '../db.js'
import { getScreenshotSignedUrlTtlSeconds } from '../config.js'
import { hashPassword, verifyPassword } from './authService.js'
import { recordAuditLog } from './auditService.js'
import { disconnectUserSockets } from '../socket.js'
import { AdminPermissionsView, DEFAULT_ADMIN_PERMISSIONS, escapeLikePattern } from './scopeService.js'
import { getScreenshotStorage } from './screenshotStorage.js'
import { logScreenshotAccess } from './screenshotsService.js'
import { isValidTimeZone } from './reportsService.js'
import type { AdminScopeMode, UserRole, UserStatus } from '../types.js'

export class SuperAdminServiceError extends Error {
  status: number
  code?: string

  constructor(status: number, message: string, code?: string) {
    super(message)
    this.status = status
    this.code = code
  }
}

export interface SuperAdminUserView {
  id: string
  email: string
  name: string
  role: UserRole
  is_active: boolean
  must_change_password: boolean
  uses_default_password?: boolean
  status: UserStatus
  blocked_at: Date | null
  blocked_by: string | null
  cascade_blocked_by?: string | null
  admin_id: string | null
  admin_name?: string | null
  admin_email?: string | null
  scope_mode: AdminScopeMode
  today_duration_ms?: number
  total_duration_ms?: number
  total_clicks?: number
  total_keys?: number
  created_at: Date
  updated_at: Date
}

export interface AdminWithDetails extends SuperAdminUserView {
  assigned_users_count: number
  total_duration_ms?: number
  permissions: AdminPermissionsView
}

const USER_PUBLIC_COLUMNS = `
  id, email, name, role, is_active, must_change_password, uses_default_password,
  status, blocked_at, blocked_by, cascade_blocked_by, admin_id, scope_mode,
  created_at, updated_at
`

const OFFSET_TZ_REGEX = /^([+-])([01]\d|2[0-3]):([0-5]\d)$/

export function getTodayStartInTz(rawTz?: string): Date {
  const tz = (rawTz ?? 'Asia/Kolkata').trim() || 'Asia/Kolkata'
  const offsetMatch = OFFSET_TZ_REGEX.exec(tz)
  if (offsetMatch) {
    const sign = offsetMatch[1] === '-' ? -1 : 1
    const hours = parseInt(offsetMatch[2], 10)
    const mins = parseInt(offsetMatch[3], 10)
    const offsetMs = sign * (hours * 60 + mins) * 60 * 1000
    const shifted = new Date(Date.now() + offsetMs)
    const midnightUtc = Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate())
    return new Date(midnightUtc - offsetMs)
  }

  if (!isValidTimeZone(tz)) {
    throw new SuperAdminServiceError(400, 'Invalid "tz" timezone (expected IANA timezone or ±HH:MM offset)')
  }

  const now = new Date()
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(now)
  const map: Record<string, number> = {}
  for (const p of parts) {
    if (p.type !== 'literal') map[p.type] = Number(p.value)
  }

  const guessUtc = Date.UTC(map.year, map.month - 1, map.day, 0, 0, 0, 0)
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false
  })
  const getOffsetMs = (ts: number): number => {
    const fParts = fmt.formatToParts(new Date(ts))
    const fMap: Record<string, number> = {}
    for (const p of fParts) {
      if (p.type !== 'literal') fMap[p.type] = Number(p.value)
    }
    const h = fMap.hour === 24 ? 0 : fMap.hour
    const asUtc = Date.UTC(fMap.year, fMap.month - 1, fMap.day, h, fMap.minute, fMap.second, 0)
    return asUtc - Math.floor(ts / 1000) * 1000
  }
  const offset1 = getOffsetMs(guessUtc)
  const offset2 = getOffsetMs(guessUtc - offset1)
  return new Date(guessUtc - offset2)
}

async function lockTargetUser(client: pg.PoolClient, targetUserId: string): Promise<SuperAdminUserView> {
  const res = await client.query<SuperAdminUserView>(
    `SELECT ${USER_PUBLIC_COLUMNS} FROM users WHERE id = $1 FOR UPDATE`,
    [targetUserId]
  )
  const target = res.rows[0]
  if (!target) {
    throw new SuperAdminServiceError(404, 'User not found')
  }
  return target
}

async function assertNotSelfOrSuperAdminTarget(
  client: pg.PoolClient,
  actorId: string,
  target: SuperAdminUserView,
  actionLabel: string
): Promise<void> {
  if (target.id === actorId) {
    throw new SuperAdminServiceError(400, `Cannot ${actionLabel} your own account`)
  }
  if (target.role === 'super_admin') {
    // Also lock active super_admin rows to prevent concurrent last-super-admin races
    await client.query(
      `SELECT id FROM users WHERE role = 'super_admin' AND is_active = true AND status = 'active' FOR UPDATE`
    )
    throw new SuperAdminServiceError(403, `Cannot ${actionLabel} a super_admin account`)
  }
}

export async function getSuperAdminDashboardStats(): Promise<{
  total_users: number
  active_users: number
  blocked_users: number
  total_admins: number
  active_admins: number
  blocked_admins: number
  total_employees: number
  active_employees: number
  total_screenshots: number
  active_timers: number
  live_sessions: number
}> {
  const pool = getPool()!
  const [userStats, shotStats, timerStats] = await Promise.all([
    pool.query<{
      total_users: number
      active_users: number
      blocked_users: number
      total_admins: number
      active_admins: number
      blocked_admins: number
      total_employees: number
      active_employees: number
    }>(`
      SELECT
        COUNT(*)::int AS total_users,
        COUNT(*) FILTER (WHERE is_active = true AND status = 'active')::int AS active_users,
        COUNT(*) FILTER (WHERE status = 'blocked')::int AS blocked_users,
        COUNT(*) FILTER (WHERE role = 'admin')::int AS total_admins,
        COUNT(*) FILTER (WHERE role = 'admin' AND is_active = true AND status = 'active')::int AS active_admins,
        COUNT(*) FILTER (WHERE role = 'admin' AND status = 'blocked')::int AS blocked_admins,
        COUNT(*) FILTER (WHERE role IN ('user', 'manager'))::int AS total_employees,
        COUNT(*) FILTER (WHERE role IN ('user', 'manager') AND is_active = true AND status = 'active')::int AS active_employees
      FROM users
    `),
    pool.query<{ total_screenshots: number }>(
      `SELECT CASE
         WHEN to_regclass('public.screenshots') IS NULL THEN 0
         ELSE (SELECT COUNT(*)::int FROM screenshots)
       END AS total_screenshots`
    ),
    pool.query<{ active_timers: number; live_sessions: number }>(
      `SELECT
         COUNT(*) FILTER (WHERE status IN ('running', 'paused'))::int AS active_timers,
         COUNT(*) FILTER (WHERE status = 'running' AND updated_at >= NOW() - INTERVAL '2 minutes')::int AS live_sessions
       FROM time_entries`
    )
  ])

  const u = userStats.rows[0]
  return {
    total_users: u?.total_users ?? 0,
    active_users: u?.active_users ?? 0,
    blocked_users: u?.blocked_users ?? 0,
    total_admins: u?.total_admins ?? 0,
    active_admins: u?.active_admins ?? 0,
    blocked_admins: u?.blocked_admins ?? 0,
    total_employees: u?.total_employees ?? 0,
    active_employees: u?.active_employees ?? 0,
    total_screenshots: shotStats.rows[0]?.total_screenshots ?? 0,
    active_timers: timerStats.rows[0]?.active_timers ?? 0,
    live_sessions: timerStats.rows[0]?.live_sessions ?? 0
  }
}

export interface AdminUserListItem {
  id: string
  email: string
  name: string
  role: 'admin' | 'manager' | 'user'
  is_active: boolean
  status: UserStatus
  uses_default_password: boolean
  tracking_status: 'running' | 'paused' | 'stopped'
  today_duration_ms: number
  total_duration_ms: number
  today_clicks: number
  total_clicks: number
  today_keys: number
  total_keys: number
  today_mouse_seconds: number
  created_at: Date
  updated_at: Date
}

export interface AdminUsersListResult {
  items: AdminUserListItem[]
  total: number
  page: number
  pageSize: number
}

const ADMIN_USERS_SORT_MAP: Record<string, string> = {
  created_at_desc: 'u.created_at DESC, u.id ASC',
  created_at_asc: 'u.created_at ASC, u.id ASC',
  name_asc: 'LOWER(u.name) ASC, u.id ASC',
  name_desc: 'LOWER(u.name) DESC, u.id ASC',
  role_asc: 'u.role ASC, LOWER(u.name) ASC, u.id ASC',
  status_asc: 'u.status ASC, LOWER(u.name) ASC, u.id ASC'
}

function parseDateBoundary(raw: string, endOfDay: boolean): Date {
  const trimmed = raw.trim()
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const iso = endOfDay ? `${trimmed}T23:59:59.999Z` : `${trimmed}T00:00:00.000Z`
    const parsed = new Date(iso)
    if (Number.isNaN(parsed.getTime())) {
      throw new SuperAdminServiceError(400, 'Invalid date parameter')
    }
    return parsed
  }
  const parsed = new Date(trimmed)
  if (Number.isNaN(parsed.getTime())) {
    throw new SuperAdminServiceError(400, 'Invalid date parameter')
  }
  return parsed
}

async function fetchUserActivityStats(
  pool: pg.Pool,
  userIds: string[],
  todayStart: Date,
  rangeFrom?: Date,
  rangeTo?: Date
): Promise<{
  timeMap: Map<string, { today_duration_ms: number; total_duration_ms: number; tracking_status: 'running' | 'paused' | 'stopped' }>
  inputMap: Map<string, { today_clicks: number; total_clicks: number; today_keys: number; total_keys: number; today_mouse_seconds: number }>
}> {
  const timeMap = new Map<
    string,
    { today_duration_ms: number; total_duration_ms: number; tracking_status: 'running' | 'paused' | 'stopped' }
  >()
  const inputMap = new Map<
    string,
    { today_clicks: number; total_clicks: number; today_keys: number; total_keys: number; today_mouse_seconds: number }
  >()
  if (userIds.length === 0) {
    return { timeMap, inputMap }
  }

  const timeParams: unknown[] = [userIds, todayStart.toISOString()]
  let rangeFilterSql = ''
  if (rangeFrom && rangeTo) {
    timeParams.push(rangeFrom.toISOString(), rangeTo.toISOString())
    rangeFilterSql = `FILTER (WHERE started_at >= $3 AND started_at <= $4)`
  }

  const inputParams: unknown[] = [userIds, todayStart.toISOString()]
  let inputRangeFilterSql = ''
  if (rangeFrom && rangeTo) {
    inputParams.push(rangeFrom.toISOString(), rangeTo.toISOString())
    inputRangeFilterSql = `FILTER (WHERE bucket_start >= $3 AND bucket_start <= $4)`
  }

  const [timeAgg, inputAgg] = await Promise.all([
    pool.query<{
      user_id: string
      today_duration_ms: string
      total_duration_ms: string
      has_running: boolean
      has_paused: boolean
    }>(
      `SELECT user_id,
              COALESCE(SUM(
                CASE
                  WHEN status = 'stopped' AND ended_at IS NOT NULL THEN COALESCE(duration_ms, 0)
                  WHEN status = 'running' AND ended_at IS NULL AND updated_at >= NOW() - INTERVAL '2 minutes'
                    THEN GREATEST(0, COALESCE(accumulated_ms, 0) + (EXTRACT(EPOCH FROM (NOW() - started_at)) * 1000)::bigint)
                  ELSE 0
                END
              ) FILTER (WHERE started_at >= $2), 0)::bigint AS today_duration_ms,
              COALESCE(SUM(
                CASE
                  WHEN status = 'stopped' AND ended_at IS NOT NULL THEN COALESCE(duration_ms, 0)
                  WHEN status = 'running' AND ended_at IS NULL AND updated_at >= NOW() - INTERVAL '2 minutes'
                    THEN GREATEST(0, COALESCE(accumulated_ms, 0) + (EXTRACT(EPOCH FROM (NOW() - started_at)) * 1000)::bigint)
                  ELSE 0
                END
              ) ${rangeFilterSql}, 0)::bigint AS total_duration_ms,
              BOOL_OR(status = 'running' AND ended_at IS NULL) AS has_running,
              BOOL_OR(status = 'paused' AND ended_at IS NULL) AS has_paused
       FROM time_entries
       WHERE user_id = ANY($1::uuid[])
       GROUP BY user_id`,
      timeParams
    ),
    pool.query<{
      user_id: string
      today_clicks: string
      total_clicks: string
      today_keys: string
      total_keys: string
      today_mouse_seconds: string
    }>(
      `SELECT user_id,
              COALESCE(SUM(click_count) FILTER (WHERE bucket_start >= $2), 0)::bigint AS today_clicks,
              COALESCE(SUM(click_count) ${inputRangeFilterSql}, 0)::bigint AS total_clicks,
              COALESCE(SUM(key_count) FILTER (WHERE bucket_start >= $2), 0)::bigint AS today_keys,
              COALESCE(SUM(key_count) ${inputRangeFilterSql}, 0)::bigint AS total_keys,
              COALESCE(SUM(mouse_active_seconds) FILTER (WHERE bucket_start >= $2), 0)::bigint AS today_mouse_seconds
       FROM input_buckets
       WHERE user_id = ANY($1::uuid[])
       GROUP BY user_id`,
      inputParams
    )
  ])

  for (const row of timeAgg.rows) {
    timeMap.set(row.user_id, {
      today_duration_ms: Number(row.today_duration_ms ?? 0),
      total_duration_ms: Number(row.total_duration_ms ?? 0),
      tracking_status: row.has_running ? 'running' : row.has_paused ? 'paused' : 'stopped'
    })
  }
  for (const row of inputAgg.rows) {
    inputMap.set(row.user_id, {
      today_clicks: Number(row.today_clicks ?? 0),
      total_clicks: Number(row.total_clicks ?? 0),
      today_keys: Number(row.today_keys ?? 0),
      total_keys: Number(row.total_keys ?? 0),
      today_mouse_seconds: Number(row.today_mouse_seconds ?? 0)
    })
  }

  return { timeMap, inputMap }
}

export async function listAdminUsers(filter: {
  search?: string
  role?: 'admin' | 'manager' | 'user'
  status?: UserStatus
  page: number
  pageSize: number
  sort?: string
  from?: string
  to?: string
  tz?: string
}): Promise<AdminUsersListResult> {
  const todayStart = getTodayStartInTz(filter.tz)
  let rangeFrom: Date | undefined
  let rangeTo: Date | undefined
  if (filter.from && filter.to) {
    rangeFrom = parseDateBoundary(filter.from, false)
    rangeTo = parseDateBoundary(filter.to, true)
    if (rangeFrom > rangeTo) {
      throw new SuperAdminServiceError(400, '"from" date must be before or equal to "to" date')
    }
  } else if (filter.from || filter.to) {
    throw new SuperAdminServiceError(400, 'Both "from" and "to" must be provided together')
  }

  const pool = getPool()!
  const conditions: string[] = [`u.role <> 'super_admin'`]
  const params: unknown[] = []

  if (filter.search && filter.search.trim()) {
    const escaped = `%${escapeLikePattern(filter.search.trim())}%`
    params.push(escaped)
    conditions.push(`(u.email ILIKE $${params.length} ESCAPE '\\' OR u.name ILIKE $${params.length} ESCAPE '\\')`)
  }
  if (filter.role) {
    params.push(filter.role)
    conditions.push(`u.role = $${params.length}`)
  }
  if (filter.status) {
    params.push(filter.status)
    conditions.push(`u.status = $${params.length}`)
  }

  const whereSql = `WHERE ${conditions.join(' AND ')}`
  const isTimeSort = filter.sort === 'today_time_desc' || filter.sort === 'total_time_desc'
  let sortJoinSql = ''
  let orderBySql =
    (filter.sort && ADMIN_USERS_SORT_MAP[filter.sort]) || ADMIN_USERS_SORT_MAP.created_at_desc

  if (filter.sort === 'today_time_desc') {
    params.push(todayStart.toISOString())
    const todayParam = `$${params.length}`
    sortJoinSql = `
      LEFT JOIN (
        SELECT user_id,
               COALESCE(SUM(
                 CASE
                   WHEN status = 'stopped' AND ended_at IS NOT NULL THEN COALESCE(duration_ms, 0)
                   WHEN status = 'running' AND ended_at IS NULL AND updated_at >= NOW() - INTERVAL '2 minutes'
                     THEN GREATEST(0, COALESCE(accumulated_ms, 0) + (EXTRACT(EPOCH FROM (NOW() - started_at)) * 1000)::bigint)
                   ELSE 0
                 END
               ), 0)::bigint AS sort_duration_ms
        FROM time_entries
        WHERE started_at >= ${todayParam}
        GROUP BY user_id
      ) te_sort ON te_sort.user_id = u.id`
    orderBySql = 'COALESCE(te_sort.sort_duration_ms, 0) DESC, u.id ASC'
  } else if (filter.sort === 'total_time_desc') {
    let totalWhereSql = ''
    if (rangeFrom && rangeTo) {
      params.push(rangeFrom.toISOString(), rangeTo.toISOString())
      totalWhereSql = `WHERE started_at >= $${params.length - 1} AND started_at <= $${params.length}`
    }
    sortJoinSql = `
      LEFT JOIN (
        SELECT user_id,
               COALESCE(SUM(
                 CASE
                   WHEN status = 'stopped' AND ended_at IS NOT NULL THEN COALESCE(duration_ms, 0)
                   WHEN status = 'running' AND ended_at IS NULL AND updated_at >= NOW() - INTERVAL '2 minutes'
                     THEN GREATEST(0, COALESCE(accumulated_ms, 0) + (EXTRACT(EPOCH FROM (NOW() - started_at)) * 1000)::bigint)
                   ELSE 0
                 END
               ), 0)::bigint AS sort_duration_ms
        FROM time_entries
        ${totalWhereSql}
        GROUP BY user_id
      ) te_sort ON te_sort.user_id = u.id`
    orderBySql = 'COALESCE(te_sort.sort_duration_ms, 0) DESC, u.id ASC'
  }

  const countParams = isTimeSort ? params.slice(0, params.length - (filter.sort === 'today_time_desc' ? 1 : rangeFrom && rangeTo ? 2 : 0)) : params
  const countRes = await pool.query<{ total: number }>(
    `SELECT COUNT(*)::int AS total FROM users u ${whereSql}`,
    countParams
  )
  const total = Number(countRes.rows[0]?.total ?? 0)
  const lastValidPage = Math.max(1, Math.ceil(total / filter.pageSize))
  const safePage = Math.min(Math.max(1, filter.page), lastValidPage)
  const offset = (safePage - 1) * filter.pageSize

  const limitParam = `$${params.length + 1}`
  const offsetParam = `$${params.length + 2}`
  const rowsRes = await pool.query<
    Omit<
      AdminUserListItem,
      | 'tracking_status'
      | 'today_duration_ms'
      | 'total_duration_ms'
      | 'today_clicks'
      | 'total_clicks'
      | 'today_keys'
      | 'total_keys'
      | 'today_mouse_seconds'
    >
  >(
    `SELECT u.id, u.email, u.name, u.role, u.is_active, u.status, u.uses_default_password,
            u.created_at, u.updated_at
     FROM users u
     ${sortJoinSql}
     ${whereSql}
     ORDER BY ${orderBySql}
     LIMIT ${limitParam} OFFSET ${offsetParam}`,
    [...params, filter.pageSize, offset]
  )

  const { timeMap, inputMap } = await fetchUserActivityStats(
    pool,
    rowsRes.rows.map((r) => r.id),
    todayStart,
    rangeFrom,
    rangeTo
  )

  const items: AdminUserListItem[] = rowsRes.rows.map((u) => {
    const t = timeMap.get(u.id)
    const inp = inputMap.get(u.id)
    return {
      ...u,
      tracking_status: t?.tracking_status ?? 'stopped',
      today_duration_ms: t?.today_duration_ms ?? 0,
      total_duration_ms: t?.total_duration_ms ?? 0,
      today_clicks: inp?.today_clicks ?? 0,
      total_clicks: inp?.total_clicks ?? 0,
      today_keys: inp?.today_keys ?? 0,
      total_keys: inp?.total_keys ?? 0,
      today_mouse_seconds: inp?.today_mouse_seconds ?? 0
    }
  })

  return {
    items,
    total,
    page: safePage,
    pageSize: filter.pageSize
  }
}

export async function listPlatformUsers(filter: {
  search?: string
  role?: UserRole
  status?: UserStatus
  admin_id?: string
  unassigned?: boolean
  is_active?: boolean
  tz?: string
  limit: number
  offset: number
}): Promise<{ total: number; limit: number; offset: number; items: SuperAdminUserView[] }> {
  const todayStart = getTodayStartInTz(filter.tz)
  const pool = getPool()!
  const conditions: string[] = []
  const params: unknown[] = []

  if (filter.search) {
    const escaped = `%${escapeLikePattern(filter.search.trim())}%`
    params.push(escaped)
    conditions.push(`(u.email ILIKE $${params.length} ESCAPE '\\' OR u.name ILIKE $${params.length} ESCAPE '\\')`)
  }
  if (filter.role) {
    params.push(filter.role)
    conditions.push(`u.role = $${params.length}`)
  }
  if (filter.status) {
    params.push(filter.status)
    conditions.push(`u.status = $${params.length}`)
  }
  if (filter.admin_id) {
    params.push(filter.admin_id)
    conditions.push(`u.admin_id = $${params.length}`)
  }
  if (filter.unassigned === true) {
    conditions.push(`u.admin_id IS NULL`)
  }
  if (typeof filter.is_active === 'boolean') {
    params.push(filter.is_active)
    conditions.push(`u.is_active = $${params.length}`)
  }

  const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''
  const limitParam = `$${params.length + 1}`
  const offsetParam = `$${params.length + 2}`

  const [countRes, rowsRes] = await Promise.all([
    pool.query<{ total: number }>(`SELECT COUNT(*)::int AS total FROM users u ${whereSql}`, params),
    pool.query<SuperAdminUserView>(
      `SELECT u.id, u.email, u.name, u.role, u.is_active, u.must_change_password, u.uses_default_password,
              u.status, u.blocked_at, u.blocked_by, u.cascade_blocked_by, u.admin_id,
              adm.name AS admin_name, adm.email AS admin_email,
              u.scope_mode, u.created_at, u.updated_at
       FROM users u
       LEFT JOIN users adm ON adm.id = u.admin_id
       ${whereSql}
       ORDER BY u.created_at DESC
       LIMIT ${limitParam} OFFSET ${offsetParam}`,
      [...params, filter.limit, filter.offset]
    )
  ])

  const { timeMap, inputMap } = await fetchUserActivityStats(
    pool,
    rowsRes.rows.map((r) => r.id),
    todayStart
  )

  const items = rowsRes.rows.map((u) => {
    const t = timeMap.get(u.id)
    const inp = inputMap.get(u.id)
    return {
      ...u,
      today_duration_ms: t?.today_duration_ms ?? 0,
      total_duration_ms: t?.total_duration_ms ?? 0,
      total_clicks: inp?.total_clicks ?? 0,
      total_keys: inp?.total_keys ?? 0
    }
  })

  return {
    total: Number(countRes.rows[0]?.total ?? 0),
    limit: filter.limit,
    offset: filter.offset,
    items
  }
}

export async function updatePlatformUser(
  actorId: string,
  targetUserId: string,
  updates: {
    name?: string
    role?: 'admin' | 'manager' | 'user'
    is_active?: boolean
    admin_id?: string | null
    password?: string
  }
): Promise<SuperAdminUserView> {
  const pool = getPool()!
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const target = await lockTargetUser(client, targetUserId)
    await assertNotSelfOrSuperAdminTarget(client, actorId, target, 'modify')

    const nextRole = updates.role ?? target.role
    if (
      (nextRole === 'admin' || nextRole === 'manager') &&
      target.uses_default_password &&
      !updates.password
    ) {
      throw new SuperAdminServiceError(
        400,
        'A personal password is required when promoting a default-password user to admin or manager'
      )
    }
    const newPersonalHash = updates.password ? await hashPassword(updates.password) : null

    if (updates.role !== undefined && target.role === 'admin' && updates.role !== 'admin') {
      const assignedRes = await client.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt FROM users WHERE admin_id = $1`,
        [targetUserId]
      )
      const assignedCount = assignedRes.rows[0]?.cnt ?? 0
      if (assignedCount > 0) {
        throw new SuperAdminServiceError(
          409,
          `Cannot change role while ${assignedCount} user(s) are assigned to this admin`
        )
      }
    }

    if (updates.admin_id !== undefined && updates.admin_id !== null) {
      const adminRes = await client.query<{ id: string; role: UserRole; is_active: boolean; status: UserStatus }>(
        `SELECT id, role, is_active, status FROM users WHERE id = $1`,
        [updates.admin_id]
      )
      const adminRow = adminRes.rows[0]
      if (!adminRow || adminRow.role !== 'admin' || !adminRow.is_active || adminRow.status !== 'active') {
        throw new SuperAdminServiceError(400, 'Assigned admin_id must be an active admin user')
      }
      const nextRole = updates.role ?? target.role
      if (nextRole !== 'manager' && nextRole !== 'user') {
        throw new SuperAdminServiceError(400, 'Only manager or user accounts can be assigned to an admin')
      }
    }

    const promotingToAdmin = updates.role === 'admin'
    const nextAdminId = promotingToAdmin
      ? null
      : updates.admin_id === undefined
        ? target.admin_id
        : updates.admin_id
    const adminChanged = promotingToAdmin
      ? target.admin_id !== null
      : updates.admin_id !== undefined && updates.admin_id !== target.admin_id
    const res = await client.query<SuperAdminUserView>(
      `UPDATE users
       SET name = COALESCE($2, name),
           role = COALESCE($3, role),
           is_active = COALESCE($4, is_active),
           admin_id = $5,
           cascade_blocked_by = CASE WHEN $6 THEN NULL ELSE cascade_blocked_by END,
           password_hash = COALESCE($7, password_hash),
           uses_default_password = CASE WHEN $7 IS NOT NULL THEN false ELSE uses_default_password END,
           updated_at = NOW()
       WHERE id = $1
       RETURNING ${USER_PUBLIC_COLUMNS}`,
      [
        targetUserId,
        updates.name?.trim() ?? null,
        updates.role ?? null,
        updates.is_active ?? null,
        nextAdminId,
        adminChanged,
        newPersonalHash
      ]
    )

    await recordAuditLog({
      actorId,
      action: 'user.update',
      targetType: 'user',
      targetId: targetUserId,
      metadata: {
        updated_fields: Object.keys(updates).filter(
          (k) => k !== 'password' && (updates as Record<string, unknown>)[k] !== undefined
        )
      },
      client
    })

    await client.query('COMMIT')
    if (!res.rows[0].is_active) {
      void disconnectUserSockets(targetUserId)
    }
    return res.rows[0]
  } catch (err) {
    try {
      await client.query('ROLLBACK')
    } catch {
      // ignore
    }
    throw err
  } finally {
    client.release()
  }
}

export async function blockPlatformUser(
  actorId: string,
  targetUserId: string,
  reason?: string
): Promise<SuperAdminUserView & { cascade_blocked_count?: number }> {
  const pool = getPool()!
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    // Lock target and any assigned users in deterministic id order to prevent deadlocks
    const lockedRes = await client.query<SuperAdminUserView>(
      `SELECT ${USER_PUBLIC_COLUMNS}
       FROM users
       WHERE id = $1 OR admin_id = $1
       ORDER BY id ASC
       FOR UPDATE`,
      [targetUserId]
    )
    const target = lockedRes.rows.find((r) => r.id === targetUserId)
    if (!target) {
      throw new SuperAdminServiceError(404, 'User not found')
    }
    await assertNotSelfOrSuperAdminTarget(client, actorId, target, 'block')

    // Do NOT revoke devices or delete refresh tokens so requireAuth, login and refresh
    // all return 403 ACCOUNT_BLOCKED consistently.
    const res = await client.query<SuperAdminUserView>(
      `UPDATE users
       SET status = 'blocked',
           blocked_at = COALESCE(blocked_at, NOW()),
           blocked_by = COALESCE(blocked_by, $2),
           cascade_blocked_by = NULL,
           updated_at = NOW()
       WHERE id = $1
       RETURNING ${USER_PUBLIC_COLUMNS}`,
      [targetUserId, actorId]
    )

    if (target.role === 'admin') {
      const cascadeRes = await client.query<{ id: string }>(
        `UPDATE users
         SET status = 'blocked',
             blocked_at = NOW(),
             blocked_by = $2,
             cascade_blocked_by = $1,
             updated_at = NOW()
         WHERE admin_id = $1
           AND role IN ('user', 'manager')
           AND status = 'active'
         RETURNING id`,
        [targetUserId, actorId]
      )
      const cascadedIds = cascadeRes.rows.map((r) => r.id)
      await recordAuditLog({
        actorId,
        action: 'admin.block',
        targetType: 'user',
        targetId: targetUserId,
        metadata: {
          cascade_blocked_count: cascadedIds.length,
          cascade_blocked_ids: cascadedIds.slice(0, 50),
          ...(reason ? { reason } : {})
        },
        client
      })
      await client.query('COMMIT')
      return { ...res.rows[0], cascade_blocked_count: cascadedIds.length }
    }

    await recordAuditLog({
      actorId,
      action: 'user.block',
      targetType: 'user',
      targetId: targetUserId,
      metadata: reason ? { reason } : {},
      client
    })

    await client.query('COMMIT')
    return res.rows[0]
  } catch (err) {
    try {
      await client.query('ROLLBACK')
    } catch {
      // ignore
    }
    throw err
  } finally {
    client.release()
  }
}

export async function unblockPlatformUser(
  actorId: string,
  targetUserId: string
): Promise<SuperAdminUserView & { cascade_unblocked_count?: number }> {
  const pool = getPool()!
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const lockedRes = await client.query<SuperAdminUserView>(
      `SELECT ${USER_PUBLIC_COLUMNS}
       FROM users
       WHERE id = $1 OR cascade_blocked_by = $1
       ORDER BY id ASC
       FOR UPDATE`,
      [targetUserId]
    )
    const target = lockedRes.rows.find((r) => r.id === targetUserId)
    if (!target) {
      throw new SuperAdminServiceError(404, 'User not found')
    }
    await assertNotSelfOrSuperAdminTarget(client, actorId, target, 'unblock')

    const res = await client.query<SuperAdminUserView>(
      `UPDATE users
       SET status = 'active',
           blocked_at = NULL,
           blocked_by = NULL,
           cascade_blocked_by = NULL,
           updated_at = NOW()
       WHERE id = $1
       RETURNING ${USER_PUBLIC_COLUMNS}`,
      [targetUserId]
    )

    if (target.role === 'admin') {
      const cascadeRes = await client.query<{ id: string }>(
        `UPDATE users
         SET status = 'active',
             blocked_at = NULL,
             blocked_by = NULL,
             cascade_blocked_by = NULL,
             updated_at = NOW()
         WHERE cascade_blocked_by = $1
           AND role IN ('user', 'manager')
         RETURNING id`,
        [targetUserId]
      )
      const restoredIds = cascadeRes.rows.map((r) => r.id)
      await recordAuditLog({
        actorId,
        action: 'admin.unblock',
        targetType: 'user',
        targetId: targetUserId,
        metadata: {
          cascade_unblocked_count: restoredIds.length,
          cascade_unblocked_ids: restoredIds.slice(0, 50)
        },
        client
      })
      await client.query('COMMIT')
      return { ...res.rows[0], cascade_unblocked_count: restoredIds.length }
    }

    await recordAuditLog({
      actorId,
      action: 'user.unblock',
      targetType: 'user',
      targetId: targetUserId,
      metadata: {},
      client
    })

    await client.query('COMMIT')
    return res.rows[0]
  } catch (err) {
    try {
      await client.query('ROLLBACK')
    } catch {
      // ignore
    }
    throw err
  } finally {
    client.release()
  }
}

export async function listAdmins(): Promise<AdminWithDetails[]> {
  const pool = getPool()!
  const res = await pool.query<
    SuperAdminUserView & {
      assigned_users_count: number
      view_screenshots: boolean | null
      create_users: boolean | null
      export_reports: boolean | null
      edit_projects: boolean | null
    }
  >(`
    SELECT u.id, u.email, u.name, u.role, u.is_active, u.must_change_password,
           u.status, u.blocked_at, u.blocked_by, u.admin_id, u.scope_mode,
           u.created_at, u.updated_at,
           COUNT(assigned.id)::int AS assigned_users_count,
           ap.view_screenshots, ap.create_users, ap.export_reports, ap.edit_projects
    FROM users u
    LEFT JOIN users assigned ON assigned.admin_id = u.id
    LEFT JOIN admin_permissions ap ON ap.user_id = u.id
    WHERE u.role = 'admin'
    GROUP BY u.id, ap.view_screenshots, ap.create_users, ap.export_reports, ap.edit_projects
    ORDER BY u.created_at DESC
  `)

  const adminIds = res.rows.map((r) => r.id)
  const adminDurationMap = new Map<string, number>()
  if (adminIds.length > 0) {
    const durRes = await pool.query<{ admin_id: string; total_duration_ms: string }>(
      `SELECT u.admin_id,
              COALESCE(SUM(
                CASE
                  WHEN t.status = 'stopped' AND t.ended_at IS NOT NULL THEN COALESCE(t.duration_ms, 0)
                  WHEN t.status = 'running' AND t.ended_at IS NULL AND t.updated_at >= NOW() - INTERVAL '2 minutes'
                    THEN GREATEST(0, COALESCE(t.accumulated_ms, 0) + (EXTRACT(EPOCH FROM (NOW() - t.started_at)) * 1000)::bigint)
                  ELSE 0
                END
              ), 0)::bigint AS total_duration_ms
       FROM users u
       JOIN time_entries t ON t.user_id = u.id
       WHERE u.admin_id = ANY($1::uuid[])
       GROUP BY u.admin_id`,
      [adminIds]
    )
    for (const r of durRes.rows) {
      adminDurationMap.set(r.admin_id, Number(r.total_duration_ms ?? 0))
    }
  }

  return res.rows.map((row) => ({
    id: row.id,
    email: row.email,
    name: row.name,
    role: row.role,
    is_active: row.is_active,
    must_change_password: row.must_change_password,
    status: row.status,
    blocked_at: row.blocked_at,
    blocked_by: row.blocked_by,
    admin_id: row.admin_id,
    scope_mode: row.scope_mode,
    created_at: row.created_at,
    updated_at: row.updated_at,
    assigned_users_count: row.assigned_users_count,
    total_duration_ms: adminDurationMap.get(row.id) ?? 0,
    permissions: {
      view_screenshots: row.view_screenshots ?? DEFAULT_ADMIN_PERMISSIONS.view_screenshots,
      create_users: row.create_users ?? DEFAULT_ADMIN_PERMISSIONS.create_users,
      export_reports: row.export_reports ?? DEFAULT_ADMIN_PERMISSIONS.export_reports,
      edit_projects: row.edit_projects ?? DEFAULT_ADMIN_PERMISSIONS.edit_projects
    }
  }))
}

export async function createAdminAccount(
  actorId: string,
  input: { email: string; name: string; password?: string }
): Promise<SuperAdminUserView> {
  const pool = getPool()!
  const normalizedEmail = input.email.trim().toLowerCase()
  const temporaryPassword =
    typeof input.password === 'string' && input.password.length > 0
      ? input.password
      : crypto.randomBytes(18).toString('base64url')
  const passwordHash = await hashPassword(temporaryPassword)

  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const existing = await client.query(`SELECT id FROM users WHERE lower(email) = lower($1) LIMIT 1`, [
      normalizedEmail
    ])
    if ((existing.rowCount ?? 0) > 0) {
      throw new SuperAdminServiceError(409, 'A user with this email already exists')
    }

    const res = await client.query<SuperAdminUserView>(
      `INSERT INTO users (email, name, password_hash, uses_default_password, role, must_change_password, scope_mode)
       VALUES ($1, $2, $3, false, 'admin', false, 'all')
       RETURNING ${USER_PUBLIC_COLUMNS}`,
      [normalizedEmail, input.name.trim(), passwordHash]
    )
    const created = res.rows[0]

    await client.query(
      `INSERT INTO projects (id, name, owner_id, is_personal, created_by)
       VALUES ($1, 'Personal', $2, true, $2)
       ON CONFLICT (id) DO NOTHING`,
      [`personal_${created.id}`, created.id]
    )

    await client.query(
      `INSERT INTO admin_permissions (user_id, view_screenshots, create_users, export_reports, edit_projects, updated_by)
       VALUES ($1, true, true, true, true, $2)
       ON CONFLICT (user_id) DO NOTHING`,
      [created.id, actorId]
    )

    await recordAuditLog({
      actorId,
      action: 'admin.create',
      targetType: 'user',
      targetId: created.id,
      metadata: { email: created.email, role: 'admin' },
      client
    })

    await client.query('COMMIT')
    return created
  } catch (err) {
    try {
      await client.query('ROLLBACK')
    } catch {
      // ignore
    }
    throw err
  } finally {
    client.release()
  }
}

export async function updateAdminAccount(
  actorId: string,
  adminId: string,
  updates: { name?: string; is_active?: boolean; scope_mode?: AdminScopeMode }
): Promise<SuperAdminUserView> {
  if (updates.scope_mode === 'assigned') {
    throw new SuperAdminServiceError(
      400,
      "scope_mode 'assigned' is not yet enabled because scoping is not yet enforced on all admin-readable routes"
    )
  }

  const pool = getPool()!
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const target = await lockTargetUser(client, adminId)
    await assertNotSelfOrSuperAdminTarget(client, actorId, target, 'modify')
    if (target.role !== 'admin') {
      throw new SuperAdminServiceError(400, 'Target user is not an admin')
    }

    const res = await client.query<SuperAdminUserView>(
      `UPDATE users
       SET name = COALESCE($2, name),
           is_active = COALESCE($3, is_active),
           scope_mode = COALESCE($4, scope_mode),
           updated_at = NOW()
       WHERE id = $1
       RETURNING ${USER_PUBLIC_COLUMNS}`,
      [adminId, updates.name?.trim() ?? null, updates.is_active ?? null, updates.scope_mode ?? null]
    )

    await recordAuditLog({
      actorId,
      action: 'admin.update',
      targetType: 'user',
      targetId: adminId,
      metadata: {
        updated_fields: Object.keys(updates).filter((k) => (updates as Record<string, unknown>)[k] !== undefined)
      },
      client
    })

    await client.query('COMMIT')
    return res.rows[0]
  } catch (err) {
    try {
      await client.query('ROLLBACK')
    } catch {
      // ignore
    }
    throw err
  } finally {
    client.release()
  }
}

export async function deactivateAdminAccount(
  actorId: string,
  adminId: string
): Promise<{ admin: SuperAdminUserView; unassigned_count: number }> {
  const pool = getPool()!
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const target = await lockTargetUser(client, adminId)
    await assertNotSelfOrSuperAdminTarget(client, actorId, target, 'deactivate')
    if (target.role !== 'admin') {
      throw new SuperAdminServiceError(400, 'Target user is not an admin')
    }

    const adminRes = await client.query<SuperAdminUserView>(
      `UPDATE users
       SET is_active = false,
           updated_at = NOW()
       WHERE id = $1
       RETURNING ${USER_PUBLIC_COLUMNS}`,
      [adminId]
    )

    const unassignRes = await client.query(
      `UPDATE users SET admin_id = NULL, updated_at = NOW() WHERE admin_id = $1`,
      [adminId]
    )
    const unassignedCount = unassignRes.rowCount ?? 0

    await recordAuditLog({
      actorId,
      action: 'admin.deactivate',
      targetType: 'user',
      targetId: adminId,
      metadata: { unassigned_users_count: unassignedCount },
      client
    })

    await client.query('COMMIT')
    void disconnectUserSockets(adminId)
    return { admin: adminRes.rows[0], unassigned_count: unassignedCount }
  } catch (err) {
    try {
      await client.query('ROLLBACK')
    } catch {
      // ignore
    }
    throw err
  } finally {
    client.release()
  }
}

export async function updateAdminPermissions(
  actorId: string,
  adminId: string,
  perms: Partial<AdminPermissionsView>
): Promise<AdminPermissionsView> {
  const pool = getPool()!
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const target = await lockTargetUser(client, adminId)
    await assertNotSelfOrSuperAdminTarget(client, actorId, target, 'modify permissions for')
    if (target.role !== 'admin') {
      throw new SuperAdminServiceError(400, 'Target user is not an admin')
    }

    const existingRes = await client.query<AdminPermissionsView>(
      `SELECT view_screenshots, create_users, export_reports, edit_projects
       FROM admin_permissions WHERE user_id = $1`,
      [adminId]
    )
    const current = existingRes.rows[0] ?? DEFAULT_ADMIN_PERMISSIONS
    const next: AdminPermissionsView = {
      view_screenshots: perms.view_screenshots ?? current.view_screenshots,
      create_users: perms.create_users ?? current.create_users,
      export_reports: perms.export_reports ?? current.export_reports,
      edit_projects: perms.edit_projects ?? current.edit_projects
    }

    await client.query(
      `INSERT INTO admin_permissions (user_id, view_screenshots, create_users, export_reports, edit_projects, updated_by, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, NOW())
       ON CONFLICT (user_id) DO UPDATE SET
         view_screenshots = EXCLUDED.view_screenshots,
         create_users = EXCLUDED.create_users,
         export_reports = EXCLUDED.export_reports,
         edit_projects = EXCLUDED.edit_projects,
         updated_by = EXCLUDED.updated_by,
         updated_at = NOW()`,
      [adminId, next.view_screenshots, next.create_users, next.export_reports, next.edit_projects, actorId]
    )

    await recordAuditLog({
      actorId,
      action: 'admin.permissions_update',
      targetType: 'user',
      targetId: adminId,
      metadata: { permissions: next },
      client
    })

    await client.query('COMMIT')
    return next
  } catch (err) {
    try {
      await client.query('ROLLBACK')
    } catch {
      // ignore
    }
    throw err
  } finally {
    client.release()
  }
}

export async function assignUsersToAdmin(
  actorId: string,
  adminId: string,
  userIds: string[]
): Promise<{ assigned_count: number }> {
  const pool = getPool()!
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const targetAdmin = await lockTargetUser(client, adminId)
    if (targetAdmin.role !== 'admin' || !targetAdmin.is_active || targetAdmin.status !== 'active') {
      throw new SuperAdminServiceError(400, 'Target must be an active admin account')
    }

    const uniqueIds = Array.from(new Set(userIds))
    if (uniqueIds.length > 0) {
      const usersRes = await client.query<{ id: string; role: UserRole }>(
        `SELECT id, role FROM users WHERE id = ANY($1::uuid[]) FOR UPDATE`,
        [uniqueIds]
      )
      if (usersRes.rows.length !== uniqueIds.length) {
        throw new SuperAdminServiceError(404, 'One or more target users were not found')
      }
      for (const u of usersRes.rows) {
        if (u.role !== 'manager' && u.role !== 'user') {
          throw new SuperAdminServiceError(400, 'Only manager or user users can be assigned to an admin')
        }
      }

      await client.query(
        `UPDATE users
         SET admin_id = $1,
             cascade_blocked_by = CASE WHEN admin_id IS DISTINCT FROM $1 THEN NULL ELSE cascade_blocked_by END,
             updated_at = NOW()
         WHERE id = ANY($2::uuid[])`,
        [adminId, uniqueIds]
      )
    }

    await recordAuditLog({
      actorId,
      action: 'admin.assign_users',
      targetType: 'user',
      targetId: adminId,
      metadata: { user_ids: uniqueIds, count: uniqueIds.length },
      client
    })

    await client.query('COMMIT')
    return { assigned_count: uniqueIds.length }
  } catch (err) {
    try {
      await client.query('ROLLBACK')
    } catch {
      // ignore
    }
    throw err
  } finally {
    client.release()
  }
}

export async function listSuperAdminScreenshots(filter: {
  admin_id?: string
  user_id?: string
  from: Date
  to: Date
  limit: number
  offset: number
}): Promise<{
  from: string
  to: string
  total: number
  limit: number
  offset: number
  items: Array<{
    id: string
    entry_id: string
    user_id: string
    user_name: string | null
    user_email: string | null
    admin_id: string | null
    captured_at: string
    size_bytes: number
    width: number | null
    height: number | null
    created_at: string
  }>
}> {
  const pool = getPool()!
  const conditions: string[] = ['s.captured_at >= $1', 's.captured_at <= $2']
  const params: unknown[] = [filter.from.toISOString(), filter.to.toISOString()]

  if (filter.user_id) {
    params.push(filter.user_id)
    conditions.push(`s.user_id = $${params.length}`)
  }
  if (filter.admin_id) {
    params.push(filter.admin_id)
    conditions.push(`u.admin_id = $${params.length}`)
  }

  const whereSql = `WHERE ${conditions.join(' AND ')}`
  const limitParam = `$${params.length + 1}`
  const offsetParam = `$${params.length + 2}`

  const [countRes, rowsRes] = await Promise.all([
    pool.query<{ total: number }>(
      `SELECT COUNT(*)::int AS total
       FROM screenshots s
       LEFT JOIN users u ON u.id = s.user_id
       ${whereSql}`,
      params
    ),
    pool.query(
      `SELECT s.id, s.entry_id, s.user_id, u.name AS user_name, u.email AS user_email,
              u.admin_id, s.captured_at, s.size_bytes, s.width, s.height, s.created_at
       FROM screenshots s
       LEFT JOIN users u ON u.id = s.user_id
       ${whereSql}
       ORDER BY s.captured_at DESC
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
    items: rowsRes.rows
  }
}

export async function getSuperAdminScreenshotSignedUrl(
  actorId: string,
  screenshotId: string
): Promise<{ url: string; expires_in_seconds: number }> {
  const pool = getPool()!
  const res = await pool.query<{ id: string; storage_path: string }>(
    `SELECT id, storage_path FROM screenshots WHERE id = $1 LIMIT 1`,
    [screenshotId]
  )
  const row = res.rows[0]
  if (!row) {
    throw new SuperAdminServiceError(404, 'Screenshot not found')
  }

  const ttl = getScreenshotSignedUrlTtlSeconds()
  const url = await getScreenshotStorage().createSignedUrl(row.storage_path, ttl)
  await logScreenshotAccess(row.id, actorId, 'url')
  return { url, expires_in_seconds: ttl }
}

export async function updateSuperAdminOwnProfile(
  actorId: string,
  input: { name?: string; email?: string; currentPassword?: string }
): Promise<SuperAdminUserView> {
  const pool = getPool()!
  const nextName = input.name !== undefined ? input.name.trim() : undefined
  const nextEmail = input.email !== undefined ? input.email.trim().toLowerCase() : undefined

  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const currentRes = await client.query<
      SuperAdminUserView & { password_hash: string }
    >(
      `SELECT ${USER_PUBLIC_COLUMNS}, password_hash
       FROM users
       WHERE id = $1
       FOR UPDATE`,
      [actorId]
    )
    const current = currentRes.rows[0]
    if (!current || current.role !== 'super_admin') {
      throw new SuperAdminServiceError(404, 'Super admin account not found')
    }

    const nameChanged = nextName !== undefined && nextName !== current.name
    const emailChanged = nextEmail !== undefined && nextEmail !== current.email

    if (!nameChanged && !emailChanged) {
      await client.query('COMMIT')
      const { password_hash: _ph, ...pub } = current
      return pub
    }

    if (emailChanged) {
      if (!input.currentPassword || input.currentPassword.length === 0) {
        throw new SuperAdminServiceError(400, 'Current password is required to change email')
      }
      const passwordOk = await verifyPassword(current.password_hash, input.currentPassword)
      if (!passwordOk) {
        throw new SuperAdminServiceError(401, 'Current password is incorrect')
      }

      const dupRes = await client.query<{ id: string }>(
        `SELECT id FROM users WHERE lower(email) = lower($1) AND id <> $2 LIMIT 1`,
        [nextEmail, actorId]
      )
      if ((dupRes.rowCount ?? 0) > 0) {
        throw new SuperAdminServiceError(409, 'A user with this email already exists')
      }
    }

    const finalName = nameChanged ? nextName! : current.name
    const finalEmail = emailChanged ? nextEmail! : current.email

    const updatedRes = await client.query<SuperAdminUserView>(
      `UPDATE users
       SET name = $2,
           email = $3,
           updated_at = NOW()
       WHERE id = $1
       RETURNING ${USER_PUBLIC_COLUMNS}`,
      [actorId, finalName, finalEmail]
    )
    const updated = updatedRes.rows[0]

    await recordAuditLog({
      actorId,
      action: 'super_admin.profile_update',
      targetType: 'user',
      targetId: actorId,
      metadata: {
        old_name: current.name,
        new_name: updated.name,
        old_email: current.email,
        new_email: updated.email
      },
      client
    })

    await client.query('COMMIT')
    return updated
  } catch (err: any) {
    try {
      await client.query('ROLLBACK')
    } catch {
      // ignore
    }
    if (err?.code === '23505') {
      throw new SuperAdminServiceError(409, 'A user with this email already exists')
    }
    throw err
  } finally {
    client.release()
  }
}

export async function changeSuperAdminOwnPassword(
  actorId: string,
  deviceId: string | undefined,
  input: { currentPassword: string; newPassword: string }
): Promise<{ success: true; reauth_required: boolean }> {
  const pool = getPool()!
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const userRes = await client.query<{ id: string; role: UserRole; password_hash: string }>(
      `SELECT id, role, password_hash FROM users WHERE id = $1 FOR UPDATE`,
      [actorId]
    )
    const user = userRes.rows[0]
    if (!user || user.role !== 'super_admin') {
      throw new SuperAdminServiceError(404, 'Super admin account not found')
    }

    const passwordOk = await verifyPassword(user.password_hash, input.currentPassword)
    if (!passwordOk) {
      throw new SuperAdminServiceError(401, 'Current password is incorrect')
    }

    const nextHash = await hashPassword(input.newPassword)
    await client.query(
      `UPDATE users
       SET password_hash = $2,
           must_change_password = false,
           updated_at = NOW()
       WHERE id = $1`,
      [actorId, nextHash]
    )

    let reauthRequired = false
    if (deviceId) {
      await client.query(
        `UPDATE refresh_tokens
         SET revoked_at = COALESCE(revoked_at, NOW())
         WHERE user_id = $1 AND (device_id IS NULL OR device_id <> $2)`,
        [actorId, deviceId]
      )
    } else {
      reauthRequired = true
      await client.query(
        `UPDATE refresh_tokens
         SET revoked_at = COALESCE(revoked_at, NOW())
         WHERE user_id = $1`,
        [actorId]
      )
    }

    await recordAuditLog({
      actorId,
      action: 'super_admin.password_change',
      targetType: 'user',
      targetId: actorId,
      metadata: {
        self: true,
        reauth_required: reauthRequired
      },
      client
    })

    await client.query('COMMIT')
    return { success: true, reauth_required: reauthRequired }
  } catch (err) {
    try {
      await client.query('ROLLBACK')
    } catch {
      // ignore
    }
    throw err
  } finally {
    client.release()
  }
}
