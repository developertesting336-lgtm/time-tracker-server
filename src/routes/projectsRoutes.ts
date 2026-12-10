// server/src/routes/projectsRoutes.ts
// Project, membership, and flagged-entry routes with role and Personal-project enforcement.

import { Router, Response } from 'express'
import { z } from 'zod'
import {
  AddProjectMemberSchema,
  CreateProjectSchema,
  UpdateProjectSchema,
  UuidSchema
} from '../types.js'
import {
  createProjectWithManager,
  getAllProjects,
  getAllProjectsForAdmin,
  getFlaggedEntriesForProject,
  getProjectById,
  getProjectMemberRole,
  getProjectsForUser,
  getUserById,
  isProjectNameTaken,
  isUsingMemoryFallback,
  listProjectMembers,
  removeProjectMember,
  updateProjectById,
  upsertProjectMember
} from '../db.js'
import { AuthenticatedRequest, isAdminLike, requireAuth, requireRole } from '../middleware/auth.js'
import {
  canAccessUserInAssignedScope,
  canAssignedAdminAccessProject,
  listAssignableUsersForProject
} from '../services/scopeService.js'

export const projectsRouter = Router()

const AssignableUsersQuerySchema = z.object({
  q: z.string().trim().max(120).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(10),
  offset: z.coerce.number().int().min(0).default(0)
})

async function canManageProject(
  req: AuthenticatedRequest,
  projectId: string
): Promise<{ allowed: boolean; notFound?: boolean; isPersonal?: boolean; isArchived?: boolean }> {
  const project = await getProjectById(projectId)
  if (!project) return { allowed: false, notFound: true }
  if (project.is_personal) return { allowed: false, isPersonal: true }
  const isArchived = Boolean(project.archived_at)
  if (req.user?.role === 'super_admin') return { allowed: true, isArchived }
  if (req.user?.role === 'admin') {
    if (req.user.scope_mode === 'assigned') {
      const inScope = await canAssignedAdminAccessProject(req.user.id, project.id, project.created_by)
      return { allowed: inScope, isArchived }
    }
    return { allowed: true, isArchived }
  }
  if (req.user?.role === 'manager') {
    const memberRole = await getProjectMemberRole(projectId, req.user.id)
    if (memberRole === 'manager') return { allowed: true, isArchived }
  }
  return { allowed: false, isArchived }
}

projectsRouter.get('/projects/mine', requireAuth, async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  if (isUsingMemoryFallback()) {
    res.status(503).json({ error: 'Project membership requires PostgreSQL' })
    return
  }
  if (!req.user) {
    res.status(401).json({ error: 'User authentication required' })
    return
  }

  try {
    const includeArchived = req.query.include_archived === 'true'
    const projects = await getProjectsForUser(req.user.id, includeArchived)
    res.json({ projects })
  } catch (err) {
    console.error('[projectsRoutes] /projects/mine error:', err instanceof Error ? err.message : String(err))
    res.status(500).json({ error: 'Failed to retrieve projects' })
  }
})

projectsRouter.get('/projects', requireAuth, async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    if (isUsingMemoryFallback() || !req.user) {
      const projects = await getAllProjects()
      res.json({ projects })
      return
    }

    if (isAdminLike(req.user.role)) {
      const projects = await getAllProjectsForAdmin()
      res.json({ projects })
      return
    }

    const projects = await getProjectsForUser(req.user.id, false)
    res.json({ projects })
  } catch (err) {
    console.error('[projectsRoutes] /projects error:', err instanceof Error ? err.message : String(err))
    res.status(500).json({ error: 'Failed to retrieve projects' })
  }
})

projectsRouter.post(
  '/projects',
  requireAuth,
  requireRole('admin', 'manager'),
  async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    if (isUsingMemoryFallback()) {
      res.status(503).json({ error: 'Project creation requires PostgreSQL' })
      return
    }

    const parseResult = CreateProjectSchema.safeParse(req.body)
    if (!parseResult.success) {
      res.status(400).json({ error: 'Invalid project payload', details: parseResult.error.format() })
      return
    }

    try {
      const taken = await isProjectNameTaken(parseResult.data.name)
      if (taken) {
        res.status(409).json({ error: 'A project with this name already exists' })
        return
      }

      const project = await createProjectWithManager(parseResult.data.name, req.user!.id)
      res.status(201).json({ project })
    } catch (err) {
      console.error('[projectsRoutes] Create project error:', err instanceof Error ? err.message : String(err))
      res.status(500).json({ error: 'Failed to create project' })
    }
  }
)

projectsRouter.patch('/projects/:id', requireAuth, async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  if (isUsingMemoryFallback()) {
    res.status(503).json({ error: 'Project update requires PostgreSQL' })
    return
  }
  if (!req.user) {
    res.status(401).json({ error: 'User authentication required' })
    return
  }

  const parseResult = UpdateProjectSchema.safeParse(req.body)
  if (!parseResult.success) {
    res.status(400).json({ error: 'Invalid project update payload', details: parseResult.error.format() })
    return
  }

  try {
    const access = await canManageProject(req, req.params.id)
    if (access.notFound) {
      res.status(404).json({ error: 'Project not found' })
      return
    }
    if (access.isPersonal) {
      res.status(400).json({ error: 'Personal projects cannot be modified or archived' })
      return
    }
    if (!access.allowed) {
      res.status(403).json({ error: 'Forbidden: requires admin or project manager' })
      return
    }

    if (parseResult.data.name !== undefined) {
      const taken = await isProjectNameTaken(parseResult.data.name, req.params.id)
      if (taken) {
        res.status(409).json({ error: 'A project with this name already exists' })
        return
      }
    }

    const updated = await updateProjectById(req.params.id, parseResult.data)
    res.json({ project: updated })
  } catch (err) {
    console.error('[projectsRoutes] Update project error:', err instanceof Error ? err.message : String(err))
    res.status(500).json({ error: 'Failed to update project' })
  }
})

projectsRouter.get(
  '/projects/:id/assignable-users',
  requireAuth,
  requireRole('super_admin', 'admin'),
  async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    if (isUsingMemoryFallback()) {
      res.status(503).json({ error: 'Project members require PostgreSQL' })
      return
    }
    if (!req.user) {
      res.status(401).json({ error: 'User authentication required' })
      return
    }
    const parsed = AssignableUsersQuerySchema.safeParse(req.query)
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid query parameters', details: parsed.error.format() })
      return
    }

    try {
      const access = await canManageProject(req, req.params.id)
      if (access.notFound) {
        res.status(404).json({ error: 'Project not found' })
        return
      }
      if (access.isPersonal) {
        res.status(400).json({ error: 'Personal projects do not have members' })
        return
      }
      if (!access.allowed) {
        res.status(403).json({ error: 'Forbidden: project is outside your admin scope' })
        return
      }

      const result = await listAssignableUsersForProject({
        projectId: req.params.id,
        viewerId: req.user.id,
        viewerRole: req.user.role,
        viewerScopeMode: req.user.scope_mode ?? 'all',
        q: parsed.data.q,
        limit: parsed.data.limit,
        offset: parsed.data.offset
      })
      res.json(result)
    } catch (err) {
      console.error('[projectsRoutes] Assignable users error:', err instanceof Error ? err.message : String(err))
      res.status(500).json({ error: 'Failed to list assignable users' })
    }
  }
)

projectsRouter.get('/projects/:id/members', requireAuth, async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  if (isUsingMemoryFallback()) {
    res.status(503).json({ error: 'Project members require PostgreSQL' })
    return
  }
  if (!req.user) {
    res.status(401).json({ error: 'User authentication required' })
    return
  }

  try {
    const access = await canManageProject(req, req.params.id)
    if (access.notFound) {
      res.status(404).json({ error: 'Project not found' })
      return
    }
    if (access.isPersonal) {
      res.status(400).json({ error: 'Personal projects do not have members' })
      return
    }
    if (!access.allowed) {
      res.status(403).json({ error: 'Forbidden: requires admin or project manager' })
      return
    }

    const members = await listProjectMembers(req.params.id)
    res.json({ members })
  } catch (err) {
    console.error('[projectsRoutes] List members error:', err instanceof Error ? err.message : String(err))
    res.status(500).json({ error: 'Failed to list project members' })
  }
})

projectsRouter.post('/projects/:id/members', requireAuth, async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  if (isUsingMemoryFallback()) {
    res.status(503).json({ error: 'Project members require PostgreSQL' })
    return
  }
  if (!req.user) {
    res.status(401).json({ error: 'User authentication required' })
    return
  }

  const parseResult = AddProjectMemberSchema.safeParse(req.body)
  if (!parseResult.success) {
    res.status(400).json({ error: 'Invalid member payload', details: parseResult.error.format() })
    return
  }

  try {
    const access = await canManageProject(req, req.params.id)
    if (access.notFound) {
      res.status(404).json({ error: 'Project not found' })
      return
    }
    if (access.isPersonal) {
      res.status(400).json({ error: 'Cannot add members to a Personal project' })
      return
    }
    if (!access.allowed) {
      res.status(403).json({ error: 'Forbidden: requires admin or project manager' })
      return
    }
    if (access.isArchived) {
      res.status(409).json({ error: 'Cannot add members to an archived project' })
      return
    }

    const targetUser = await getUserById(parseResult.data.user_id)
    if (!targetUser || !targetUser.is_active) {
      res.status(400).json({ error: 'Target user not found or inactive' })
      return
    }
    if (req.user!.role !== 'super_admin' && targetUser.role === 'super_admin') {
      res.status(403).json({ error: 'Forbidden' })
      return
    }
    if (req.user.role === 'admin' && req.user.scope_mode === 'assigned') {
      const targetAllowedInScope = await canAccessUserInAssignedScope(
        req.user.id,
        req.user.role,
        targetUser.id,
        req.user.scope_mode
      )
      if (!targetAllowedInScope) {
        res.status(403).json({ error: 'Forbidden: target user is outside your admin scope' })
        return
      }
    }

    if (
      parseResult.data.role_in_project === 'manager' &&
      targetUser.role !== 'manager' &&
      !isAdminLike(targetUser.role)
    ) {
      res.status(400).json({ error: 'Only users with global manager or admin role can be project managers' })
      return
    }

    const member = await upsertProjectMember(
      req.params.id,
      targetUser.id,
      parseResult.data.role_in_project,
      req.user.id
    )
    res.status(201).json({ member })
  } catch (err) {
    console.error('[projectsRoutes] Add member error:', err instanceof Error ? err.message : String(err))
    res.status(500).json({ error: 'Failed to add project member' })
  }
})

projectsRouter.delete(
  '/projects/:id/members/:userId',
  requireAuth,
  async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    if (isUsingMemoryFallback()) {
      res.status(503).json({ error: 'Project members require PostgreSQL' })
      return
    }
    if (!req.user) {
      res.status(401).json({ error: 'User authentication required' })
      return
    }

    const userIdCheck = UuidSchema.safeParse(req.params.userId)
    if (!userIdCheck.success) {
      res.status(400).json({ error: 'Invalid user ID' })
      return
    }

    try {
      const access = await canManageProject(req, req.params.id)
      if (access.notFound) {
        res.status(404).json({ error: 'Project not found' })
        return
      }
      if (access.isPersonal) {
        res.status(400).json({ error: 'Cannot modify members of a Personal project' })
        return
      }
      if (!access.allowed) {
        res.status(403).json({ error: 'Forbidden: requires admin or project manager' })
        return
      }

      const result = await removeProjectMember(
        req.params.id,
        userIdCheck.data,
        isAdminLike(req.user.role)
      )
      if (!result.removed) {
        if (result.reason === 'last_manager') {
          res.status(400).json({ error: 'Cannot remove the last project manager' })
          return
        }
        res.status(404).json({ error: 'Member not found on this project' })
        return
      }

      res.json({ success: true })
    } catch (err) {
      console.error('[projectsRoutes] Remove member error:', err instanceof Error ? err.message : String(err))
      res.status(500).json({ error: 'Failed to remove project member' })
    }
  }
)

projectsRouter.get(
  '/projects/:id/flagged-entries',
  requireAuth,
  async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    if (isUsingMemoryFallback()) {
      res.status(503).json({ error: 'Flagged entries require PostgreSQL' })
      return
    }
    if (!req.user) {
      res.status(401).json({ error: 'User authentication required' })
      return
    }

    try {
      const access = await canManageProject(req, req.params.id)
      if (access.notFound) {
        res.status(404).json({ error: 'Project not found' })
        return
      }
      if (access.isPersonal) {
        res.status(400).json({ error: 'Personal projects do not expose flagged entries' })
        return
      }
      if (!access.allowed) {
        res.status(403).json({ error: 'Forbidden: requires admin or project manager' })
        return
      }

      const entries = await getFlaggedEntriesForProject(req.params.id)
      res.json({ entries })
    } catch (err) {
      console.error('[projectsRoutes] Flagged entries error:', err instanceof Error ? err.message : String(err))
      res.status(500).json({ error: 'Failed to retrieve flagged entries' })
    }
  }
)
