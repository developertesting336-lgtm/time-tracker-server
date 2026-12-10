// server/src/services/tasksService.ts
// Business logic, variance calculations, and PostgreSQL queries for task-based time tracking.

import { getPool } from '../db.js'
import type { AdminScopeMode, TaskStatus, UserRole } from '../types.js'
import { canAccessUserInAssignedScope, escapeLikePattern } from './scopeService.js'

export class TaskServiceError extends Error {
  status: number

  constructor(status: number, message: string) {
    super(message)
    this.status = status
    this.name = 'TaskServiceError'
  }
}

export interface TaskWithActual {
  id: string
  project_id: string
  project_name: string
  assignee_id: string
  assignee_name: string
  assignee_email: string
  created_by: string | null
  title: string
  description: string
  estimated_seconds: number
  actual_seconds: number
  status: TaskStatus
  completed_at: string | null
  created_at: string
  updated_at: string
}

export interface TaskVarianceResult {
  variance_seconds: number
  variance_pct: number | null
  over_estimate: boolean
}

export interface TaskReportRow extends TaskWithActual, TaskVarianceResult {
  active_seconds: number
  elapsed_seconds: number
  sessions_count: number
}

export interface TaskReportTotals {
  total_tasks: number
  total_estimated_seconds: number
  total_actual_seconds: number
  over_estimate_count: number
  unassigned_seconds: number
}

export interface TaskSessionView {
  id: string
  task_id: string
  user_id: string
  time_entry_id: string | null
  started_at: string
  ended_at: string
  active_seconds: number
  created_at: string
}

/**
 * Pure calculation for elapsed wall-clock seconds between first session start
 * and completed_at (or last session end if not completed). Returns 0 if no sessions.
 */
export function computeTaskElapsedSeconds(
  firstStart: Date | string | null,
  lastEnd: Date | string | null,
  completedAt: Date | string | null
): number {
  if (!firstStart) return 0
  const startMs = new Date(firstStart).getTime()
  const endRef = completedAt ?? lastEnd
  if (!endRef) return 0
  const endMs = new Date(endRef).getTime()
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
    return 0
  }
  return Math.floor((endMs - startMs) / 1000)
}

/**
 * Pure calculation for unassigned time (project time entries minus task sessions, floored at 0).
 */
export function computeUnassignedSeconds(
  totalEntrySeconds: number,
  totalSessionSeconds: number
): number {
  return Math.max(0, Math.round(totalEntrySeconds) - Math.round(totalSessionSeconds))
}

/**
 * Pure calculation for task estimate-vs-actual variance.
 * An estimate of 0 means "no estimate", so variance_pct is null and over_estimate is false.
 */
export function computeTaskVariance(
  estimatedSeconds: number,
  actualSeconds: number
): TaskVarianceResult {
  const est = Math.max(0, Math.round(estimatedSeconds))
  const act = Math.max(0, Math.round(actualSeconds))
  if (est === 0) {
    return {
      variance_seconds: act,
      variance_pct: null,
      over_estimate: false
    }
  }
  const varianceSeconds = act - est
  const variancePct = Math.round((varianceSeconds / est) * 1000) / 10
  return {
    variance_seconds: varianceSeconds,
    variance_pct: variancePct,
    over_estimate: act > est
  }
}

/**
 * Pure role-based status transition guard.
 * - admin / super_admin may set any status.
 * - assignee (non-admin) may set 'in_progress' or 'completed' (cannot revert to 'pending').
 */
export function canTransitionTaskStatus(
  actorRole: UserRole,
  isAssignee: boolean,
  _currentStatus: TaskStatus,
  nextStatus: TaskStatus
): { ok: true } | { ok: false; error: string } {
  if (actorRole === 'super_admin' || actorRole === 'admin') {
    return { ok: true }
  }
  if (isAssignee) {
    if (nextStatus === 'in_progress' || nextStatus === 'completed') {
      return { ok: true }
    }
    return { ok: false, error: 'Assignees can only mark a task in_progress or completed' }
  }
  return { ok: false, error: 'Forbidden: you do not have permission to update this task status' }
}

interface RawTaskRow {
  id: string
  project_id: string
  project_name: string
  assignee_id: string
  assignee_name: string
  assignee_email: string
  created_by: string | null
  title: string
  description: string
  estimated_seconds: number
  actual_seconds: number
  status: TaskStatus
  completed_at: Date | null
  created_at: Date
  updated_at: Date
}

function mapTaskRow(row: RawTaskRow): TaskWithActual {
  return {
    id: row.id,
    project_id: row.project_id,
    project_name: row.project_name,
    assignee_id: row.assignee_id,
    assignee_name: row.assignee_name,
    assignee_email: row.assignee_email,
    created_by: row.created_by,
    title: row.title,
    description: row.description,
    estimated_seconds: Number(row.estimated_seconds ?? 0),
    actual_seconds: Number(row.actual_seconds ?? 0),
    status: row.status,
    completed_at: row.completed_at ? new Date(row.completed_at).toISOString() : null,
    created_at: new Date(row.created_at).toISOString(),
    updated_at: new Date(row.updated_at).toISOString()
  }
}

function requirePool() {
  const pool = getPool()
  if (!pool) {
    throw new TaskServiceError(503, 'Tasks require PostgreSQL')
  }
  return pool
}

function appendScopeConditions(
  conditions: string[],
  params: unknown[],
  viewerId: string,
  viewerRole: UserRole,
  viewerScopeMode: AdminScopeMode
): void {
  if (viewerRole === 'admin' && viewerScopeMode === 'assigned') {
    params.push(viewerId)
    conditions.push(`u.admin_id = $${params.length}`)
  } else if (viewerRole === 'manager') {
    params.push(viewerId)
    conditions.push(
      `EXISTS (
        SELECT 1 FROM project_members pm
        WHERE pm.project_id = t.project_id
          AND pm.user_id = $${params.length}
          AND pm.role_in_project = 'manager'
      )`
    )
  }
}

export async function createTask(input: {
  project_id: string
  assignee_id: string
  created_by: string
  creator_role: UserRole
  creator_scope_mode: AdminScopeMode
  title: string
  description: string
  estimated_seconds: number
}): Promise<TaskWithActual> {
  const pool = requirePool()

  const projRes = await pool.query<{ id: string }>(
    `SELECT id FROM projects WHERE id = $1 LIMIT 1`,
    [input.project_id]
  )
  if (!projRes.rows[0]) {
    throw new TaskServiceError(404, 'Project not found')
  }

  const userRes = await pool.query<{ id: string; role: UserRole }>(
    `SELECT id, role FROM users WHERE id = $1 LIMIT 1`,
    [input.assignee_id]
  )
  const assignee = userRes.rows[0]
  if (!assignee) {
    throw new TaskServiceError(404, 'Assignee user not found')
  }
  if (assignee.role !== 'user') {
    throw new TaskServiceError(400, 'Tasks can only be assigned to employees (role = user)')
  }

  const allowed = await canAccessUserInAssignedScope(
    input.created_by,
    input.creator_role,
    input.assignee_id,
    input.creator_scope_mode
  )
  if (!allowed) {
    throw new TaskServiceError(403, 'Forbidden: assignee is outside your admin scope')
  }

  const insertRes = await pool.query<{ id: string }>(
    `INSERT INTO tasks (
      project_id, assignee_id, created_by, title, description, estimated_seconds
    ) VALUES ($1, $2, $3, $4, $5, $6)
    RETURNING id`,
    [
      input.project_id,
      input.assignee_id,
      input.created_by,
      input.title,
      input.description,
      input.estimated_seconds
    ]
  )

  return getTaskById(insertRes.rows[0].id)
}

async function getTaskById(taskId: string): Promise<TaskWithActual> {
  const pool = requirePool()
  const res = await pool.query<RawTaskRow>(
    `SELECT
      t.id, t.project_id, p.name AS project_name,
      t.assignee_id, u.name AS assignee_name, u.email AS assignee_email,
      t.created_by, t.title, t.description, t.estimated_seconds,
      COALESCE(SUM(ts.active_seconds), 0)::int AS actual_seconds,
      t.status, t.completed_at, t.created_at, t.updated_at
     FROM tasks t
     JOIN projects p ON p.id = t.project_id
     JOIN users u ON u.id = t.assignee_id
     LEFT JOIN task_sessions ts ON ts.task_id = t.id
     WHERE t.id = $1
     GROUP BY t.id, p.name, u.name, u.email
     LIMIT 1`,
    [taskId]
  )
  if (!res.rows[0]) {
    throw new TaskServiceError(404, 'Task not found')
  }
  return mapTaskRow(res.rows[0])
}

export async function listTasks(filter: {
  viewerId: string
  viewerRole: UserRole
  viewerScopeMode: AdminScopeMode
  status?: TaskStatus
  project_id?: string
  assignee_id?: string
  q?: string
  limit: number
  offset: number
}): Promise<{ total: number; limit: number; offset: number; items: TaskWithActual[] }> {
  const pool = requirePool()
  const conditions: string[] = []
  const params: unknown[] = []

  appendScopeConditions(conditions, params, filter.viewerId, filter.viewerRole, filter.viewerScopeMode)

  if (filter.status) {
    params.push(filter.status)
    conditions.push(`t.status = $${params.length}`)
  }
  if (filter.project_id) {
    params.push(filter.project_id)
    conditions.push(`t.project_id = $${params.length}`)
  }
  if (filter.assignee_id) {
    params.push(filter.assignee_id)
    conditions.push(`t.assignee_id = $${params.length}`)
  }
  if (filter.q && filter.q.trim().length > 0) {
    params.push(`%${escapeLikePattern(filter.q.trim())}%`)
    conditions.push(`(t.title ILIKE $${params.length} ESCAPE '\\' OR t.description ILIKE $${params.length} ESCAPE '\\')`)
  }

  const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''

  const countRes = await pool.query<{ total: number }>(
    `SELECT COUNT(*)::int AS total
     FROM tasks t
     JOIN users u ON u.id = t.assignee_id
     ${whereSql}`,
    params
  )
  const total = countRes.rows[0]?.total ?? 0

  const dataParams = [...params, filter.limit, filter.offset]
  const limitParam = `$${params.length + 1}`
  const offsetParam = `$${params.length + 2}`

  const rowsRes = await pool.query<RawTaskRow>(
    `SELECT
      t.id, t.project_id, p.name AS project_name,
      t.assignee_id, u.name AS assignee_name, u.email AS assignee_email,
      t.created_by, t.title, t.description, t.estimated_seconds,
      COALESCE(SUM(ts.active_seconds), 0)::int AS actual_seconds,
      t.status, t.completed_at, t.created_at, t.updated_at
     FROM tasks t
     JOIN projects p ON p.id = t.project_id
     JOIN users u ON u.id = t.assignee_id
     LEFT JOIN task_sessions ts ON ts.task_id = t.id
     ${whereSql}
     GROUP BY t.id, p.name, u.name, u.email
     ORDER BY t.updated_at DESC, t.created_at DESC
     LIMIT ${limitParam} OFFSET ${offsetParam}`,
    dataParams
  )

  return {
    total,
    limit: filter.limit,
    offset: filter.offset,
    items: rowsRes.rows.map(mapTaskRow)
  }
}

export async function listMyTasks(
  userId: string,
  status?: TaskStatus
): Promise<TaskWithActual[]> {
  const pool = requirePool()
  const params: unknown[] = [userId]
  let statusSql = ''
  if (status) {
    params.push(status)
    statusSql = `AND t.status = $2`
  }

  const res = await pool.query<RawTaskRow>(
    `SELECT
      t.id, t.project_id, p.name AS project_name,
      t.assignee_id, u.name AS assignee_name, u.email AS assignee_email,
      t.created_by, t.title, t.description, t.estimated_seconds,
      COALESCE(SUM(ts.active_seconds), 0)::int AS actual_seconds,
      t.status, t.completed_at, t.created_at, t.updated_at
     FROM tasks t
     JOIN projects p ON p.id = t.project_id
     JOIN users u ON u.id = t.assignee_id
     LEFT JOIN task_sessions ts ON ts.task_id = t.id
     WHERE t.assignee_id = $1 ${statusSql}
     GROUP BY t.id, p.name, u.name, u.email
     ORDER BY
       CASE t.status WHEN 'in_progress' THEN 0 WHEN 'pending' THEN 1 ELSE 2 END,
       t.updated_at DESC`,
    params
  )

  return res.rows.map(mapTaskRow)
}

export async function updateTask(input: {
  taskId: string
  actorId: string
  actorRole: UserRole
  actorScopeMode: AdminScopeMode
  title?: string
  description?: string
  estimated_seconds?: number
  project_id?: string
  assignee_id?: string
}): Promise<TaskWithActual> {
  const pool = requirePool()
  const existing = await getTaskById(input.taskId)

  const existingAllowed = await canAccessUserInAssignedScope(
    input.actorId,
    input.actorRole,
    existing.assignee_id,
    input.actorScopeMode
  )
  if (!existingAllowed) {
    throw new TaskServiceError(403, 'Forbidden: task is outside your admin scope')
  }

  if (input.project_id) {
    const projRes = await pool.query(`SELECT 1 FROM projects WHERE id = $1 LIMIT 1`, [input.project_id])
    if ((projRes.rowCount ?? 0) === 0) {
      throw new TaskServiceError(404, 'Project not found')
    }
  }

  if (input.assignee_id) {
    const userRes = await pool.query<{ id: string; role: UserRole }>(
      `SELECT id, role FROM users WHERE id = $1 LIMIT 1`,
      [input.assignee_id]
    )
    if (!userRes.rows[0]) {
      throw new TaskServiceError(404, 'Assignee user not found')
    }
    if (userRes.rows[0].role !== 'user') {
      throw new TaskServiceError(400, 'Tasks can only be assigned to employees (role = user)')
    }
    const newAllowed = await canAccessUserInAssignedScope(
      input.actorId,
      input.actorRole,
      input.assignee_id,
      input.actorScopeMode
    )
    if (!newAllowed) {
      throw new TaskServiceError(403, 'Forbidden: new assignee is outside your admin scope')
    }
  }

  await pool.query(
    `UPDATE tasks
     SET
       title = COALESCE($2, title),
       description = COALESCE($3, description),
       estimated_seconds = COALESCE($4, estimated_seconds),
       project_id = COALESCE($5, project_id),
       assignee_id = COALESCE($6, assignee_id),
       updated_at = NOW()
     WHERE id = $1`,
    [
      input.taskId,
      input.title ?? null,
      input.description ?? null,
      input.estimated_seconds ?? null,
      input.project_id ?? null,
      input.assignee_id ?? null
    ]
  )

  return getTaskById(input.taskId)
}

export async function updateTaskStatus(input: {
  taskId: string
  actorId: string
  actorRole: UserRole
  actorScopeMode: AdminScopeMode
  status: TaskStatus
}): Promise<TaskWithActual> {
  const pool = requirePool()
  const existing = await getTaskById(input.taskId)
  const isAssignee = existing.assignee_id === input.actorId

  const guard = canTransitionTaskStatus(input.actorRole, isAssignee, existing.status, input.status)
  if (!guard.ok) {
    throw new TaskServiceError(403, guard.error)
  }

  if (input.actorRole === 'admin' || input.actorRole === 'super_admin') {
    const allowed = await canAccessUserInAssignedScope(
      input.actorId,
      input.actorRole,
      existing.assignee_id,
      input.actorScopeMode
    )
    if (!allowed) {
      throw new TaskServiceError(403, 'Forbidden: task is outside your admin scope')
    }
  }

  await pool.query(
    `UPDATE tasks
     SET
       status = $2::text,
       completed_at = CASE
         WHEN $2::text = 'completed' THEN COALESCE(completed_at, NOW())
         ELSE NULL
       END,
       updated_at = NOW()
     WHERE id = $1`,
    [input.taskId, input.status]
  )

  return getTaskById(input.taskId)
}

export async function deleteTask(input: {
  taskId: string
  actorId: string
  actorRole: UserRole
  actorScopeMode: AdminScopeMode
}): Promise<void> {
  const pool = requirePool()
  const existing = await getTaskById(input.taskId)

  const allowed = await canAccessUserInAssignedScope(
    input.actorId,
    input.actorRole,
    existing.assignee_id,
    input.actorScopeMode
  )
  if (!allowed) {
    throw new TaskServiceError(403, 'Forbidden: task is outside your admin scope')
  }

  await pool.query(`DELETE FROM tasks WHERE id = $1`, [input.taskId])
}

export type TaskReportSort =
  | 'variance_desc'
  | 'variance_asc'
  | 'variance_pct_desc'
  | 'actual_desc'
  | 'updated_desc'

export async function getTaskReport(filter: {
  viewerId: string
  viewerRole: UserRole
  viewerScopeMode: AdminScopeMode
  status?: TaskStatus
  project_id?: string
  assignee_id?: string
  from?: Date
  to?: Date
  sort?: TaskReportSort
}): Promise<{ items: TaskReportRow[]; totals: TaskReportTotals }> {
  const pool = requirePool()
  const conditions: string[] = []
  const params: unknown[] = []

  appendScopeConditions(conditions, params, filter.viewerId, filter.viewerRole, filter.viewerScopeMode)

  if (filter.status) {
    params.push(filter.status)
    conditions.push(`t.status = $${params.length}`)
  }
  if (filter.project_id) {
    params.push(filter.project_id)
    conditions.push(`t.project_id = $${params.length}`)
  }
  if (filter.assignee_id) {
    params.push(filter.assignee_id)
    conditions.push(`t.assignee_id = $${params.length}`)
  }

  const joinFilters: string[] = [`ts.task_id = t.id`]
  if (filter.from) {
    params.push(filter.from.toISOString())
    joinFilters.push(`ts.started_at >= $${params.length}`)
  }
  if (filter.to) {
    params.push(filter.to.toISOString())
    joinFilters.push(`ts.started_at <= $${params.length}`)
  }

  const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''
  const joinSql = joinFilters.join(' AND ')

  interface RawReportRow extends RawTaskRow {
    sessions_count: number
    first_session_start: Date | null
    last_session_end: Date | null
  }

  const res = await pool.query<RawReportRow>(
    `SELECT
      t.id, t.project_id, p.name AS project_name,
      t.assignee_id, u.name AS assignee_name, u.email AS assignee_email,
      t.created_by, t.title, t.description, t.estimated_seconds,
      COALESCE(SUM(ts.active_seconds), 0)::int AS actual_seconds,
      COUNT(ts.id)::int AS sessions_count,
      MIN(ts.started_at) AS first_session_start,
      MAX(ts.ended_at) AS last_session_end,
      t.status, t.completed_at, t.created_at, t.updated_at
     FROM tasks t
     JOIN projects p ON p.id = t.project_id
     JOIN users u ON u.id = t.assignee_id
     LEFT JOIN task_sessions ts ON ${joinSql}
     ${whereSql}
     GROUP BY t.id, p.name, u.name, u.email
     ORDER BY t.updated_at DESC`,
    params
  )

  // Compute scoped unassigned time = total time_entries seconds in scope - total task_sessions seconds in scope
  const entryConds: string[] = []
  const entryParams: unknown[] = []
  const sessConds: string[] = []
  const sessParams: unknown[] = []

  if (filter.viewerRole === 'admin' && filter.viewerScopeMode === 'assigned') {
    entryParams.push(filter.viewerId)
    entryConds.push(`u.admin_id = $${entryParams.length}`)
    sessParams.push(filter.viewerId)
    sessConds.push(`u.admin_id = $${sessParams.length}`)
  } else if (filter.viewerRole === 'manager') {
    entryParams.push(filter.viewerId)
    entryConds.push(
      `EXISTS (
        SELECT 1 FROM project_members pm
        WHERE pm.project_id = te.project_id AND pm.user_id = $${entryParams.length} AND pm.role_in_project = 'manager'
      )`
    )
    sessParams.push(filter.viewerId)
    sessConds.push(
      `EXISTS (
        SELECT 1 FROM project_members pm
        WHERE pm.project_id = t.project_id AND pm.user_id = $${sessParams.length} AND pm.role_in_project = 'manager'
      )`
    )
  }

  if (filter.project_id) {
    entryParams.push(filter.project_id)
    entryConds.push(`te.project_id = $${entryParams.length}`)
    sessParams.push(filter.project_id)
    sessConds.push(`t.project_id = $${sessParams.length}`)
  }
  if (filter.assignee_id) {
    entryParams.push(filter.assignee_id)
    entryConds.push(`te.user_id = $${entryParams.length}`)
    sessParams.push(filter.assignee_id)
    sessConds.push(`ts.user_id = $${sessParams.length}`)
  }
  if (filter.from) {
    entryParams.push(filter.from.toISOString())
    entryConds.push(`te.started_at >= $${entryParams.length}`)
    sessParams.push(filter.from.toISOString())
    sessConds.push(`ts.started_at >= $${sessParams.length}`)
  }
  if (filter.to) {
    entryParams.push(filter.to.toISOString())
    entryConds.push(`te.started_at <= $${entryParams.length}`)
    sessParams.push(filter.to.toISOString())
    sessConds.push(`ts.started_at <= $${sessParams.length}`)
  }

  const entryWhere = entryConds.length > 0 ? `WHERE ${entryConds.join(' AND ')}` : ''
  const sessWhere = sessConds.length > 0 ? `WHERE ${sessConds.join(' AND ')}` : ''

  const [entryTotalRes, sessTotalRes] = await Promise.all([
    pool.query<{ total_seconds: number }>(
      `SELECT COALESCE(SUM(FLOOR(te.duration_ms / 1000.0)), 0)::int AS total_seconds
       FROM time_entries te
       JOIN users u ON u.id = te.user_id
       ${entryWhere}`,
      entryParams
    ),
    pool.query<{ total_seconds: number }>(
      `SELECT COALESCE(SUM(ts.active_seconds), 0)::int AS total_seconds
       FROM task_sessions ts
       JOIN tasks t ON t.id = ts.task_id
       JOIN users u ON u.id = ts.user_id
       ${sessWhere}`,
      sessParams
    )
  ])

  const unassignedSeconds = computeUnassignedSeconds(
    entryTotalRes.rows[0]?.total_seconds ?? 0,
    sessTotalRes.rows[0]?.total_seconds ?? 0
  )

  let totalEstimated = 0
  let totalActual = 0
  let overCount = 0

  const items: TaskReportRow[] = res.rows.map((row) => {
    const mapped = mapTaskRow(row)
    const variance = computeTaskVariance(mapped.estimated_seconds, mapped.actual_seconds)
    const elapsedSeconds = computeTaskElapsedSeconds(
      row.first_session_start,
      row.last_session_end,
      row.completed_at
    )
    totalEstimated += mapped.estimated_seconds
    totalActual += mapped.actual_seconds
    if (variance.over_estimate) overCount += 1
    return {
      ...mapped,
      ...variance,
      active_seconds: mapped.actual_seconds,
      elapsed_seconds: elapsedSeconds,
      sessions_count: Number(row.sessions_count ?? 0)
    }
  })

  switch (filter.sort) {
    case 'variance_desc':
      items.sort((a, b) => b.variance_seconds - a.variance_seconds)
      break
    case 'variance_asc':
      items.sort((a, b) => a.variance_seconds - b.variance_seconds)
      break
    case 'variance_pct_desc':
      items.sort((a, b) => (b.variance_pct ?? -Infinity) - (a.variance_pct ?? -Infinity))
      break
    case 'actual_desc':
      items.sort((a, b) => b.actual_seconds - a.actual_seconds)
      break
    case 'updated_desc':
    default:
      break
  }

  return {
    items,
    totals: {
      total_tasks: items.length,
      total_estimated_seconds: totalEstimated,
      total_actual_seconds: totalActual,
      over_estimate_count: overCount,
      unassigned_seconds: unassignedSeconds
    }
  }
}

export async function listTaskSessions(input: {
  taskId: string
  viewerId: string
  viewerRole: UserRole
  viewerScopeMode: AdminScopeMode
}): Promise<TaskSessionView[]> {
  const pool = requirePool()
  const task = await getTaskById(input.taskId)

  if (input.viewerRole === 'super_admin') {
    // Allowed
  } else if (input.viewerRole === 'admin') {
    const allowed = await canAccessUserInAssignedScope(
      input.viewerId,
      input.viewerRole,
      task.assignee_id,
      input.viewerScopeMode
    )
    if (!allowed) {
      throw new TaskServiceError(403, 'Forbidden: task is outside your admin scope')
    }
  } else if (input.viewerRole === 'manager') {
    const pmRes = await pool.query(
      `SELECT 1 FROM project_members
       WHERE project_id = $1 AND user_id = $2 AND role_in_project = 'manager'
       LIMIT 1`,
      [task.project_id, input.viewerId]
    )
    if ((pmRes.rowCount ?? 0) === 0 && task.assignee_id !== input.viewerId) {
      throw new TaskServiceError(403, 'Forbidden: task is outside your managed projects')
    }
  } else if (task.assignee_id !== input.viewerId) {
    throw new TaskServiceError(403, 'Forbidden: you can only view sessions for your own tasks')
  }

  const res = await pool.query<{
    id: string
    task_id: string
    user_id: string
    time_entry_id: string | null
    started_at: Date
    ended_at: Date
    active_seconds: number
    created_at: Date
  }>(
    `SELECT id, task_id, user_id, time_entry_id, started_at, ended_at, active_seconds, created_at
     FROM task_sessions
     WHERE task_id = $1
     ORDER BY started_at ASC`,
    [input.taskId]
  )

  return res.rows.map((r) => ({
    id: r.id,
    task_id: r.task_id,
    user_id: r.user_id,
    time_entry_id: r.time_entry_id,
    started_at: new Date(r.started_at).toISOString(),
    ended_at: new Date(r.ended_at).toISOString(),
    active_seconds: Number(r.active_seconds ?? 0),
    created_at: new Date(r.created_at).toISOString()
  }))
}
