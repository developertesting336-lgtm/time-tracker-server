// server/src/services/projectsAdminService.ts
// Admin project management (paginated list with aggregates, safe delete).

import { getPool } from '../db.js'
import type { AdminScopeMode, UserRole } from '../types.js'
import { recordAuditLog } from './auditService.js'
import { escapeLikePattern } from './scopeService.js'

export class ProjectAdminServiceError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
    this.name = 'ProjectAdminServiceError'
  }
}

export interface ManagedProjectItem {
  id: string
  name: string
  is_personal: boolean
  created_by: string | null
  created_at: string
  updated_at: string
  member_count: number
  task_count: number
  tracked_seconds: number
}

export function normalizeProjectName(name: string): string {
  return name.trim()
}

export function isValidProjectName(name: string): boolean {
  const trimmed = normalizeProjectName(name)
  return trimmed.length >= 1 && trimmed.length <= 120
}

export function isPersonalProjectId(id: string): boolean {
  return id.startsWith('personal_')
}

export function canHardDeleteProject(
  entryCount: number,
  taskCount: number,
  isPersonal: boolean
): { allowed: boolean; reason?: string } {
  if (isPersonal) {
    return { allowed: false, reason: 'Personal projects cannot be deleted' }
  }
  if (entryCount > 0 || taskCount > 0) {
    return {
      allowed: false,
      reason: 'This project has time entries or tasks and cannot be deleted.'
    }
  }
  return { allowed: true }
}

function requirePool() {
  const pool = getPool()
  if (!pool) {
    throw new ProjectAdminServiceError(503, 'Project management requires PostgreSQL')
  }
  return pool
}

export async function listManagedProjects(filter: {
  viewerId: string
  viewerRole: UserRole
  viewerScopeMode: AdminScopeMode
  q?: string
  limit: number
  offset: number
}): Promise<{ total: number; limit: number; offset: number; items: ManagedProjectItem[] }> {
  const pool = requirePool()
  const conditions: string[] = ['p.is_personal = false']
  const params: unknown[] = []

  if (filter.q && filter.q.trim().length > 0) {
    params.push(`%${escapeLikePattern(filter.q.trim())}%`)
    conditions.push(`p.name ILIKE $${params.length} ESCAPE '\\'`)
  }

  // Scoping copied from GET /api/projects (getProjectsForUser) + scopeService.ts
  // NOTE: Keep in sync with appendProjectScopeCondition in scopeService.ts (duplicated intentionally).
  if (filter.viewerRole === 'manager') {
    params.push(filter.viewerId)
    conditions.push(
      `EXISTS (
        SELECT 1 FROM project_members pm
        WHERE pm.project_id = p.id AND pm.user_id = $${params.length}
      )`
    )
  } else if (filter.viewerRole === 'admin' && filter.viewerScopeMode === 'assigned') {
    params.push(filter.viewerId)
    const idx = params.length
    conditions.push(
      `(p.created_by = $${idx} OR EXISTS (
        SELECT 1 FROM project_members pm
        LEFT JOIN users u ON u.id = pm.user_id
        WHERE pm.project_id = p.id
          AND (pm.user_id = $${idx} OR u.admin_id = $${idx})
      ))`
    )
  }

  const whereClause = `WHERE ${conditions.join(' AND ')}`

  const countRes = await pool.query<{ total: string }>(
    `SELECT COUNT(*)::text AS total FROM projects p ${whereClause}`,
    params
  )
  const total = Number(countRes.rows[0]?.total ?? 0)

  const limitParam = params.length + 1
  const offsetParam = params.length + 2
  const rowsRes = await pool.query<{
    id: string
    name: string
    is_personal: boolean
    created_by: string | null
    created_at: Date
    updated_at: Date
    member_count: number
    task_count: number
    tracked_seconds: number
  }>(
    `WITH member_counts AS (
       SELECT project_id, COUNT(*)::int AS member_count
       FROM project_members
       GROUP BY project_id
     ),
     task_counts AS (
       SELECT project_id, COUNT(*)::int AS task_count
       FROM tasks
       GROUP BY project_id
     ),
     entry_totals AS (
       SELECT project_id,
              FLOOR(
                COALESCE(SUM(duration_ms) FILTER (WHERE status = 'stopped' AND ended_at IS NOT NULL), 0) / 1000.0
              )::int AS tracked_seconds
       FROM time_entries
       WHERE project_id IS NOT NULL
       GROUP BY project_id
     )
     SELECT
       p.id,
       p.name,
       p.is_personal,
       p.created_by,
       p.created_at,
       p.updated_at,
       COALESCE(mc.member_count, 0)::int AS member_count,
       COALESCE(tc.task_count, 0)::int AS task_count,
       COALESCE(et.tracked_seconds, 0)::int AS tracked_seconds
     FROM projects p
     LEFT JOIN member_counts mc ON mc.project_id = p.id
     LEFT JOIN task_counts tc ON tc.project_id = p.id
     LEFT JOIN entry_totals et ON et.project_id = p.id
     ${whereClause}
     ORDER BY p.name ASC
     LIMIT $${limitParam} OFFSET $${offsetParam}`,
    [...params, filter.limit, filter.offset]
  )

  return {
    total,
    limit: filter.limit,
    offset: filter.offset,
    items: rowsRes.rows.map((row) => ({
      id: row.id,
      name: row.name,
      is_personal: Boolean(row.is_personal),
      created_by: row.created_by,
      created_at: new Date(row.created_at).toISOString(),
      updated_at: new Date(row.updated_at).toISOString(),
      member_count: Number(row.member_count ?? 0),
      task_count: Number(row.task_count ?? 0),
      tracked_seconds: Number(row.tracked_seconds ?? 0)
    }))
  }
}

export async function deleteProject(input: {
  projectId: string
  actorId: string
  actorRole: UserRole
  actorScopeMode: AdminScopeMode
}): Promise<{ deleted: true; id: string }> {
  const pool = requirePool()
  const client = await pool.connect()
  try {
    await client.query('BEGIN')

    const projRes = await client.query<{
      id: string
      name: string
      is_personal: boolean
      created_by: string | null
    }>(
      `SELECT id, name, is_personal, created_by
       FROM projects
       WHERE id = $1
       FOR UPDATE`,
      [input.projectId]
    )
    const project = projRes.rows[0]
    if (!project) {
      await client.query('ROLLBACK')
      throw new ProjectAdminServiceError(404, 'Project not found')
    }

    if (project.is_personal || isPersonalProjectId(project.id)) {
      await client.query('ROLLBACK')
      throw new ProjectAdminServiceError(400, 'Personal projects cannot be deleted')
    }

    if (input.actorRole === 'admin' && input.actorScopeMode === 'assigned') {
      const scopeRes = await client.query(
        `SELECT 1
         FROM project_members pm
         LEFT JOIN users u ON u.id = pm.user_id
         WHERE pm.project_id = $1
           AND (pm.user_id = $2 OR u.admin_id = $2)
         LIMIT 1`,
        [project.id, input.actorId]
      )
      if (project.created_by !== input.actorId && (scopeRes.rowCount ?? 0) === 0) {
        await client.query('ROLLBACK')
        throw new ProjectAdminServiceError(403, 'Forbidden: project is outside your admin scope')
      }
    }

    const entryRes = await client.query(
      `SELECT 1 FROM time_entries WHERE project_id = $1 OR original_project_id = $1 LIMIT 1`,
      [input.projectId]
    )
    const taskRes = await client.query(
      `SELECT 1 FROM tasks WHERE project_id = $1 LIMIT 1`,
      [input.projectId]
    )

    const check = canHardDeleteProject(
      entryRes.rowCount ?? 0,
      taskRes.rowCount ?? 0,
      project.is_personal || isPersonalProjectId(project.id)
    )
    if (!check.allowed) {
      await client.query('ROLLBACK')
      throw new ProjectAdminServiceError(
        409,
        check.reason ?? 'This project has time entries or tasks and cannot be deleted.'
      )
    }

    await client.query(`DELETE FROM project_members WHERE project_id = $1`, [input.projectId])
    await client.query(`DELETE FROM projects WHERE id = $1`, [input.projectId])

    await recordAuditLog({
      actorId: input.actorId,
      action: 'project.delete',
      targetType: 'project',
      targetId: input.projectId,
      metadata: { name: project.name },
      client
    })

    await client.query('COMMIT')
    return { deleted: true, id: input.projectId }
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
