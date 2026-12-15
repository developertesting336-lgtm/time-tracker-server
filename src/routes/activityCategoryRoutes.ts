// server/src/routes/activityCategoryRoutes.ts
// App productivity category rules and per-user app time summary routes (Release A).

import { Router, Response } from 'express'
import { z } from 'zod'
import { isUsingMemoryFallback } from '../db.js'
import { AuthenticatedRequest, requireAuth, requireRole } from '../middleware/auth.js'
import {
  ActivityCategoryServiceError,
  getUserActivitySummary,
  listAppCategories,
  upsertAppCategory
} from '../services/activityCategoryService.js'
import { canAccessUserInAssignedScope } from '../services/scopeService.js'
import { UpsertActivityCategorySchema } from '../types.js'

export const activityCategoryRouter = Router()

const UuidSchema = z.string().uuid('Invalid user ID')

const UserActivitySummaryQuerySchema = z.object({
  from: z.string().trim().optional(),
  to: z.string().trim().optional()
})

activityCategoryRouter.get(
  '/activity/categories',
  requireAuth,
  requireRole('super_admin', 'admin'),
  async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    if (isUsingMemoryFallback()) {
      res.status(503).json({ error: 'Activity categories require PostgreSQL' })
      return
    }
    try {
      const result = await listAppCategories({
        viewerId: req.user!.id,
        viewerRole: req.user!.role,
        viewerScopeMode: req.user!.scope_mode ?? 'all'
      })
      res.json(result)
    } catch (err) {
      if (err instanceof ActivityCategoryServiceError) {
        res.status(err.status).json({ error: err.message })
        return
      }
      console.error(
        '[activityCategoryRoutes] GET /activity/categories error:',
        err instanceof Error ? err.message : String(err)
      )
      res.status(500).json({ error: 'Failed to load activity categories' })
    }
  }
)

activityCategoryRouter.put(
  '/activity/categories',
  requireAuth,
  requireRole('super_admin'),
  async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    if (isUsingMemoryFallback()) {
      res.status(503).json({ error: 'Activity categories require PostgreSQL' })
      return
    }
    const parsed = UpsertActivityCategorySchema.safeParse(req.body)
    if (!parsed.success) {
      const message = parsed.error.issues[0]?.message ?? 'Invalid category payload'
      res.status(400).json({ error: message, details: parsed.error.format() })
      return
    }
    try {
      const result = await upsertAppCategory({
        targetValue: parsed.data.target_value,
        category: parsed.data.category,
        actorId: req.user!.id
      })
      res.json(result)
    } catch (err) {
      if (err instanceof ActivityCategoryServiceError) {
        res.status(err.status).json({ error: err.message })
        return
      }
      console.error(
        '[activityCategoryRoutes] PUT /activity/categories error:',
        err instanceof Error ? err.message : String(err)
      )
      res.status(500).json({ error: 'Failed to update activity category' })
    }
  }
)

activityCategoryRouter.get(
  '/activity/users/:id/summary',
  requireAuth,
  requireRole('super_admin', 'admin'),
  async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    if (isUsingMemoryFallback()) {
      res.status(503).json({ error: 'Activity summary requires PostgreSQL' })
      return
    }
    const idCheck = UuidSchema.safeParse(req.params.id)
    if (!idCheck.success) {
      res.status(400).json({ error: 'Invalid user ID' })
      return
    }
    const allowed = await canAccessUserInAssignedScope(
      req.user!.id,
      req.user!.role,
      idCheck.data,
      req.user!.scope_mode ?? 'all'
    )
    if (!allowed) {
      res.status(403).json({ error: 'Forbidden: user is outside your admin scope' })
      return
    }
    const queryCheck = UserActivitySummaryQuerySchema.safeParse(req.query)
    if (!queryCheck.success) {
      res.status(400).json({ error: 'Invalid query parameters' })
      return
    }
    try {
      const result = await getUserActivitySummary({
        targetUserId: idCheck.data,
        from: queryCheck.data.from,
        to: queryCheck.data.to
      })
      res.json(result)
    } catch (err) {
      if (err instanceof ActivityCategoryServiceError) {
        res.status(err.status).json({ error: err.message })
        return
      }
      console.error(
        '[activityCategoryRoutes] GET /activity/users/:id/summary error:',
        err instanceof Error ? err.message : String(err)
      )
      res.status(500).json({ error: 'Failed to load user activity summary' })
    }
  }
)
