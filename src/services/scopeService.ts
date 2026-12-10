// server/src/services/scopeService.ts
// Opt-in admin/manager scoping helpers and LIKE-wildcard escaping.
// super_admin is never scoped. scope_mode 'all' behaves identically to today.

import { getPool } from '../db.js'
import type { AdminScopeMode, UserRole } from '../types.js'

export interface AssignableProjectUser {
  id: string
  name: string
  email: string
  global_role: UserRole
}

export interface AdminPermissionsView {
  view_screenshots: boolean
  create_users: boolean
  export_reports: boolean
  edit_projects: boolean
}

export const DEFAULT_ADMIN_PERMISSIONS: AdminPermissionsView = {
  view_screenshots: true,
  create_users: true,
  export_reports: true,
  edit_projects: true
}

/**
 * Escapes SQL LIKE/ILIKE wildcards (\, %, _) so user search input is treated literally.
 */
export function escapeLikePattern(raw: string): string {
  return raw.replace(/[\\%_]/g, (ch) => `\\${ch}`)
}

/**
 * Loads an admin's stored permissions (defaults to all true if no row exists).
 */
export async function getAdminPermissions(userId: string): Promise<AdminPermissionsView> {
  const pool = getPool()
  if (!pool) return { ...DEFAULT_ADMIN_PERMISSIONS }

  const res = await pool.query<AdminPermissionsView>(
    `SELECT view_screenshots, create_users, export_reports, edit_projects
     FROM admin_permissions
     WHERE user_id = $1
     LIMIT 1`,
    [userId]
  )
  return res.rows[0] ?? { ...DEFAULT_ADMIN_PERMISSIONS }
}

/**
 * Returns true if viewer is allowed to access targetUserId under opt-in assigned scoping.
 * Only narrows access when scopeMode === 'assigned' for admin/manager; never widens access.
 */
export async function canAccessUserInAssignedScope(
  viewerId: string,
  viewerRole: UserRole,
  targetUserId: string,
  viewerScopeMode: AdminScopeMode = 'all'
): Promise<boolean> {
  if (viewerRole === 'super_admin') return true
  if (viewerScopeMode !== 'assigned') return true
  if (viewerId === targetUserId) return true

  const pool = getPool()
  if (!pool) return false

  const res = await pool.query(
    `SELECT 1 FROM users WHERE id = $1 AND admin_id = $2 LIMIT 1`,
    [targetUserId, viewerId]
  )
  return (res.rowCount ?? 0) > 0
}

/**
 * Appends SQL user-scope condition for assigned-scope admins, mirroring canAccessUserInAssignedScope.
 * super_admin, scope_mode='all' admins, and managers (handled separately) are not filtered here.
 */
export function appendAssignedUserScopeCondition(
  conditions: string[],
  params: unknown[],
  userIdExpr: string,
  adminIdExpr: string,
  viewerId: string,
  viewerRole: UserRole,
  viewerScopeMode: AdminScopeMode = 'all'
): void {
  if (viewerRole === 'admin' && viewerScopeMode === 'assigned') {
    params.push(viewerId)
    const idx = params.length
    conditions.push(`(${userIdExpr} = $${idx} OR ${adminIdExpr} = $${idx})`)
  }
}

/**
 * Appends SQL scope conditions for project-scoped queries.
 * NOTE: Keep in sync with the duplicated project-scope SQL in projectsAdminService.ts (listManagedProjects).
 * - super_admin & scope_mode='all' admins: no extra filter.
 * - assigned-scope admin: projects created by viewer OR with member = viewer / viewer's assigned users.
 * - manager: projects where viewer is a member (optionally restricted to role_in_project='manager').
 */
export function appendProjectScopeCondition(
  conditions: string[],
  params: unknown[],
  projectAlias: string,
  viewerId: string,
  viewerRole: UserRole,
  viewerScopeMode: AdminScopeMode = 'all',
  requireManagerRoleInProject: boolean = false
): void {
  if (viewerRole === 'manager') {
    params.push(viewerId)
    const managerRoleClause = requireManagerRoleInProject
      ? ` AND pm.role_in_project = 'manager'`
      : ''
    conditions.push(
      `EXISTS (
        SELECT 1 FROM project_members pm
        WHERE pm.project_id = ${projectAlias}.id
          AND pm.user_id = $${params.length}${managerRoleClause}
      )`
    )
  } else if (viewerRole === 'admin' && viewerScopeMode === 'assigned') {
    params.push(viewerId)
    const idx = params.length
    conditions.push(
      `(${projectAlias}.created_by = $${idx} OR EXISTS (
        SELECT 1 FROM project_members pm
        LEFT JOIN users pm_u ON pm_u.id = pm.user_id
        WHERE pm.project_id = ${projectAlias}.id
          AND (pm.user_id = $${idx} OR pm_u.admin_id = $${idx})
      ))`
    )
  }
}

/**
 * Checks whether an assigned-scope admin can access a specific project,
 * matching appendProjectScopeCondition.
 */
export async function canAssignedAdminAccessProject(
  viewerId: string,
  projectId: string,
  createdBy: string | null
): Promise<boolean> {
  if (createdBy === viewerId) return true
  const pool = getPool()
  if (!pool) return false
  const res = await pool.query(
    `SELECT 1
     FROM project_members pm
     LEFT JOIN users pm_u ON pm_u.id = pm.user_id
     WHERE pm.project_id = $1
       AND (pm.user_id = $2 OR pm_u.admin_id = $2)
     LIMIT 1`,
    [projectId, viewerId]
  )
  return (res.rowCount ?? 0) > 0
}

/**
 * Lists active non-admin users eligible to be added to a project, excluding existing members
 * and enforcing assigned-admin user scope.
 */
export async function listAssignableUsersForProject(input: {
  projectId: string
  viewerId: string
  viewerRole: UserRole
  viewerScopeMode: AdminScopeMode
  q?: string
  limit: number
  offset: number
}): Promise<{ total: number; limit: number; offset: number; users: AssignableProjectUser[] }> {
  const pool = getPool()
  if (!pool) {
    return { total: 0, limit: input.limit, offset: input.offset, users: [] }
  }

  const conditions: string[] = [
    'u.is_active = true',
    "u.status = 'active'",
    "u.role IN ('user', 'manager')",
    `NOT EXISTS (
      SELECT 1 FROM project_members pm
      WHERE pm.project_id = $1 AND pm.user_id = u.id
    )`
  ]
  const params: unknown[] = [input.projectId]

  appendAssignedUserScopeCondition(
    conditions,
    params,
    'u.id',
    'u.admin_id',
    input.viewerId,
    input.viewerRole,
    input.viewerScopeMode
  )

  if (input.q && input.q.trim().length > 0) {
    params.push(`%${escapeLikePattern(input.q.trim())}%`)
    const idx = params.length
    conditions.push(`(u.name ILIKE $${idx} ESCAPE '\\' OR u.email ILIKE $${idx} ESCAPE '\\')`)
  }

  const whereSql = `WHERE ${conditions.join(' AND ')}`
  const limitParam = `$${params.length + 1}`
  const offsetParam = `$${params.length + 2}`

  const [countRes, rowsRes] = await Promise.all([
    pool.query<{ total: string }>(
      `SELECT COUNT(*)::text AS total FROM users u ${whereSql}`,
      params
    ),
    pool.query<{ id: string; name: string; email: string; global_role: UserRole }>(
      `SELECT u.id, u.name, u.email, u.role AS global_role
       FROM users u
       ${whereSql}
       ORDER BY u.name ASC, u.email ASC, u.id ASC
       LIMIT ${limitParam} OFFSET ${offsetParam}`,
      [...params, input.limit, input.offset]
    )
  ])

  return {
    total: Number(countRes.rows[0]?.total ?? 0),
    limit: input.limit,
    offset: input.offset,
    users: rowsRes.rows
  }
}
