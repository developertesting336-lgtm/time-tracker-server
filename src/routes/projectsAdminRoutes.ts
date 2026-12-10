// server/src/routes/projectsAdminRoutes.ts
// Admin project management routes: paginated list (/manage), archive, restore, and delete.

import { Router, Response } from 'express'
import { z } from 'zod'
import { isUsingMemoryFallback } from '../db.js'
import { AuthenticatedRequest, requireAuth, requireRole } from '../middleware/auth.js'
import {
  deleteProject,
  listManagedProjects,
  ProjectAdminServiceError,
  setProjectArchived
} from '../services/projectsAdminService.js'
import {
  getEmployeeProjectBreakdown,
  getMyProjectSummary,
  ProjectBreakdownServiceError,
  resolveOptionalDateRange
} from '../services/projectBreakdownService.js'
import { UuidSchema } from '../types.js'

export const projectsAdminRouter = Router()

const ManageProjectsQuerySchema = z.object({
  q: z.string().trim().max(120).optional(),
  status: z.enum(['active', 'archived', 'all']).default('active'),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  offset: z.coerce.number().int().min(0).default(0)
})

const MySummaryQuerySchema = z.object({
  from: z.string().trim().optional(),
  to: z.string().trim().optional(),
  tz: z.string().trim().optional()
})

const EmployeeBreakdownQuerySchema = z.object({
  from: z.string().trim().optional(),
  to: z.string().trim().optional(),
  tz: z.string().trim().optional(),
  user_id: UuidSchema.optional(),
  project_id: z.string().trim().min(1).max(64).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(10),
  offset: z.coerce.number().int().min(0).default(0)
})

function handleServiceError(res: Response, err: unknown, fallback: string): void {
  if (err instanceof ProjectAdminServiceError || err instanceof ProjectBreakdownServiceError) {
    res.status(err.status).json({ error: err.message })
    return
  }
  console.error('[projectsAdminRoutes]', fallback, err instanceof Error ? err.message : String(err))
  res.status(500).json({ error: fallback })
}

// Static routes registered before any /projects/:id routes
projectsAdminRouter.get(
  '/projects/my-summary',
  requireAuth,
  async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    if (isUsingMemoryFallback()) {
      res.status(503).json({ error: 'Project summary requires PostgreSQL' })
      return
    }
    if (!req.user) {
      res.status(401).json({ error: 'User authentication required' })
      return
    }
    const parsed = MySummaryQuerySchema.safeParse(req.query)
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid query parameters', details: parsed.error.format() })
      return
    }
    const resolved = resolveOptionalDateRange(parsed.data.from, parsed.data.to, parsed.data.tz)
    if (!resolved.ok) {
      res.status(400).json({ error: resolved.error })
      return
    }
    try {
      const result = await getMyProjectSummary({
        userId: req.user.id,
        from: resolved.range.from,
        to: resolved.range.to
      })
      res.json(result)
    } catch (err) {
      handleServiceError(res, err, 'Failed to load project summary')
    }
  }
)

projectsAdminRouter.get(
  '/projects/employee-breakdown',
  requireAuth,
  requireRole('super_admin', 'admin', 'manager'),
  async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    if (isUsingMemoryFallback()) {
      res.status(503).json({ error: 'Project breakdown requires PostgreSQL' })
      return
    }
    const parsed = EmployeeBreakdownQuerySchema.safeParse(req.query)
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid query parameters', details: parsed.error.format() })
      return
    }
    const resolved = resolveOptionalDateRange(parsed.data.from, parsed.data.to, parsed.data.tz)
    if (!resolved.ok) {
      res.status(400).json({ error: resolved.error })
      return
    }
    try {
      const result = await getEmployeeProjectBreakdown({
        viewerId: req.user!.id,
        viewerRole: req.user!.role,
        viewerScopeMode: req.user!.scope_mode ?? 'all',
        from: resolved.range.from,
        to: resolved.range.to,
        userId: parsed.data.user_id,
        projectId: parsed.data.project_id,
        limit: parsed.data.limit,
        offset: parsed.data.offset
      })
      res.json(result)
    } catch (err) {
      handleServiceError(res, err, 'Failed to load employee project breakdown')
    }
  }
)

projectsAdminRouter.get(
  '/projects/manage',
  requireAuth,
  requireRole('admin', 'manager'),
  async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    if (isUsingMemoryFallback()) {
      res.status(503).json({ error: 'Project management requires PostgreSQL' })
      return
    }
    const parsed = ManageProjectsQuerySchema.safeParse(req.query)
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid query parameters', details: parsed.error.format() })
      return
    }

    try {
      const result = await listManagedProjects({
        viewerId: req.user!.id,
        viewerRole: req.user!.role,
        viewerScopeMode: req.user!.scope_mode ?? 'all',
        q: parsed.data.q,
        status: parsed.data.status,
        limit: parsed.data.limit,
        offset: parsed.data.offset
      })
      res.json(result)
    } catch (err) {
      handleServiceError(res, err, 'Failed to list managed projects')
    }
  }
)

projectsAdminRouter.post(
  '/projects/:id/archive',
  requireAuth,
  requireRole('admin'),
  async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    if (isUsingMemoryFallback()) {
      res.status(503).json({ error: 'Project management requires PostgreSQL' })
      return
    }
    try {
      const project = await setProjectArchived({
        projectId: req.params.id,
        archived: true,
        actorId: req.user!.id,
        actorRole: req.user!.role,
        actorScopeMode: req.user!.scope_mode ?? 'all'
      })
      res.json({ project })
    } catch (err) {
      handleServiceError(res, err, 'Failed to archive project')
    }
  }
)

projectsAdminRouter.post(
  '/projects/:id/restore',
  requireAuth,
  requireRole('admin'),
  async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    if (isUsingMemoryFallback()) {
      res.status(503).json({ error: 'Project management requires PostgreSQL' })
      return
    }
    try {
      const project = await setProjectArchived({
        projectId: req.params.id,
        archived: false,
        actorId: req.user!.id,
        actorRole: req.user!.role,
        actorScopeMode: req.user!.scope_mode ?? 'all'
      })
      res.json({ project })
    } catch (err) {
      handleServiceError(res, err, 'Failed to restore project')
    }
  }
)

projectsAdminRouter.delete(
  '/projects/:id',
  requireAuth,
  requireRole('admin'),
  async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    if (isUsingMemoryFallback()) {
      res.status(503).json({ error: 'Project management requires PostgreSQL' })
      return
    }
    try {
      const result = await deleteProject({
        projectId: req.params.id,
        actorId: req.user!.id,
        actorRole: req.user!.role,
        actorScopeMode: req.user!.scope_mode ?? 'all'
      })
      res.json(result)
    } catch (err) {
      handleServiceError(res, err, 'Failed to delete project')
    }
  }
)
