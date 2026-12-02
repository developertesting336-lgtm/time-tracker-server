// server/src/services/scopeService.ts
// Opt-in admin/manager scoping helpers and LIKE-wildcard escaping.
// super_admin is never scoped. scope_mode 'all' behaves identically to today.

import { getPool } from '../db.js'
import type { AdminScopeMode, UserRole } from '../types.js'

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
