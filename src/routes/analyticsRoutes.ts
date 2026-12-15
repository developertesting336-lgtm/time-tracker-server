// server/src/routes/analyticsRoutes.ts
// Advanced Admin Analytics endpoints (/api/analytics/*).

import { Router, Response } from 'express'
import { z } from 'zod'
import { isUsingMemoryFallback, getUserById } from '../db.js'
import { AuthenticatedRequest, requireAuth, requireRole } from '../middleware/auth.js'
import {
  AnalyticsServiceError,
  getAnalyticsApps,
  getAnalyticsCompare,
  getAnalyticsMonthly,
  getAnalyticsOvertime,
  getAnalyticsProductivity,
  getAnalyticsWeekly,
  getAnalyticsWorkload,
  MAX_ANALYTICS_LIMIT,
  MAX_COMPARE_USERS
} from '../services/analyticsService.js'
import { getAnalyticsAnomalies } from '../services/analyticsAnomalyService.js'
import { getManagementReport } from '../services/managementReportService.js'
import { canAccessUserInAssignedScope } from '../services/scopeService.js'
import { ManagementReportQuerySchema } from '../types.js'

export const analyticsRouter = Router()

const BaseQuerySchema = z.object({
  from: z.string().trim().optional(),
  to: z.string().trim().optional(),
  q: z.string().trim().max(120).optional(),
  limit: z.coerce.number().int().min(1).max(MAX_ANALYTICS_LIMIT).default(10),
  offset: z.coerce.number().int().min(0).default(0)
})

const ProductivityQuerySchema = BaseQuerySchema.extend({
  sort: z.enum(['duration_desc', 'duration_asc', 'name_asc']).optional()
})

const CompareQuerySchema = z.object({
  user_ids: z.string().trim().min(1, 'user_ids is required'),
  from: z.string().trim().optional(),
  to: z.string().trim().optional()
})

const WeeklyQuerySchema = z.object({
  from: z.string().trim().optional(),
  to: z.string().trim().optional(),
  user_id: z.string().uuid('Invalid user_id').optional(),
  limit: z.coerce.number().int().min(1).max(MAX_ANALYTICS_LIMIT).default(10),
  offset: z.coerce.number().int().min(0).default(0)
})

const UuidSchema = z.string().uuid('Invalid user ID')

function handleError(res: Response, label: string, err: unknown): void {
  if (err instanceof AnalyticsServiceError) {
    res.status(err.status).json({ error: err.message })
    return
  }
  console.error(`[analyticsRoutes] ${label} error:`, err instanceof Error ? err.message : String(err))
  res.status(500).json({ error: 'Failed to load analytics' })
}

analyticsRouter.get(
  '/analytics/productivity',
  requireAuth,
  requireRole('super_admin', 'admin'),
  async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    if (isUsingMemoryFallback()) {
      res.status(503).json({ error: 'Analytics requires PostgreSQL' })
      return
    }
    const parsed = ProductivityQuerySchema.safeParse(req.query)
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid query parameters' })
      return
    }
    try {
      res.json(
        await getAnalyticsProductivity({
          viewerId: req.user!.id,
          viewerRole: req.user!.role,
          viewerScopeMode: req.user!.scope_mode ?? 'all',
          from: parsed.data.from,
          to: parsed.data.to,
          q: parsed.data.q,
          sort: parsed.data.sort,
          limit: parsed.data.limit,
          offset: parsed.data.offset
        })
      )
    } catch (err) {
      handleError(res, 'GET /analytics/productivity', err)
    }
  }
)

analyticsRouter.get(
  '/analytics/compare',
  requireAuth,
  requireRole('super_admin', 'admin'),
  async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    if (isUsingMemoryFallback()) {
      res.status(503).json({ error: 'Analytics requires PostgreSQL' })
      return
    }
    const parsed = CompareQuerySchema.safeParse(req.query)
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid query parameters' })
      return
    }
    const rawIds = parsed.data.user_ids
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
    const uniqueIds = Array.from(new Set(rawIds))
    if (uniqueIds.length < 2 || uniqueIds.length > MAX_COMPARE_USERS) {
      res
        .status(400)
        .json({ error: `Select between 2 and ${MAX_COMPARE_USERS} users to compare` })
      return
    }
    for (const id of uniqueIds) {
      if (!UuidSchema.safeParse(id).success) {
        res.status(400).json({ error: `Invalid user ID: ${id}` })
        return
      }
    }
    const scopeMode = req.user!.scope_mode ?? 'all'
    for (const id of uniqueIds) {
      const allowed = await canAccessUserInAssignedScope(
        req.user!.id,
        req.user!.role,
        id,
        scopeMode
      )
      if (!allowed) {
        res.status(403).json({ error: 'Forbidden: user is outside your admin scope' })
        return
      }
      const targetUser = await getUserById(id)
      if (!targetUser || !targetUser.is_active || targetUser.status !== 'active') {
        res.status(403).json({ error: 'Forbidden: user does not exist or is not active' })
        return
      }
    }
    try {
      const result = await getAnalyticsCompare({
        viewerId: req.user!.id,
        viewerRole: req.user!.role,
        viewerScopeMode: scopeMode,
        userIds: uniqueIds,
        from: parsed.data.from,
        to: parsed.data.to
      })
      if (result.users.length !== uniqueIds.length) {
        res.status(403).json({ error: 'Forbidden: one or more requested users are not accessible' })
        return
      }
      res.json(result)
    } catch (err) {
      handleError(res, 'GET /analytics/compare', err)
    }
  }
)

analyticsRouter.get(
  '/analytics/workload',
  requireAuth,
  requireRole('super_admin', 'admin'),
  async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    if (isUsingMemoryFallback()) {
      res.status(503).json({ error: 'Analytics requires PostgreSQL' })
      return
    }
    const parsed = BaseQuerySchema.safeParse(req.query)
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid query parameters' })
      return
    }
    try {
      res.json(
        await getAnalyticsWorkload({
          viewerId: req.user!.id,
          viewerRole: req.user!.role,
          viewerScopeMode: req.user!.scope_mode ?? 'all',
          from: parsed.data.from,
          to: parsed.data.to,
          q: parsed.data.q,
          limit: parsed.data.limit,
          offset: parsed.data.offset
        })
      )
    } catch (err) {
      handleError(res, 'GET /analytics/workload', err)
    }
  }
)

analyticsRouter.get(
  '/analytics/overtime',
  requireAuth,
  requireRole('super_admin', 'admin'),
  async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    if (isUsingMemoryFallback()) {
      res.status(503).json({ error: 'Analytics requires PostgreSQL' })
      return
    }
    const parsed = BaseQuerySchema.safeParse(req.query)
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid query parameters' })
      return
    }
    try {
      res.json(
        await getAnalyticsOvertime({
          viewerId: req.user!.id,
          viewerRole: req.user!.role,
          viewerScopeMode: req.user!.scope_mode ?? 'all',
          from: parsed.data.from,
          to: parsed.data.to,
          q: parsed.data.q,
          limit: parsed.data.limit,
          offset: parsed.data.offset
        })
      )
    } catch (err) {
      handleError(res, 'GET /analytics/overtime', err)
    }
  }
)

analyticsRouter.get(
  '/analytics/weekly',
  requireAuth,
  requireRole('super_admin', 'admin'),
  async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    if (isUsingMemoryFallback()) {
      res.status(503).json({ error: 'Analytics requires PostgreSQL' })
      return
    }
    const parsed = WeeklyQuerySchema.safeParse(req.query)
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid query parameters' })
      return
    }
    const scopeMode = req.user!.scope_mode ?? 'all'
    if (parsed.data.user_id) {
      const allowed = await canAccessUserInAssignedScope(
        req.user!.id,
        req.user!.role,
        parsed.data.user_id,
        scopeMode
      )
      if (!allowed) {
        res.status(403).json({ error: 'Forbidden: user is outside your admin scope' })
        return
      }
    }
    try {
      res.json(
        await getAnalyticsWeekly({
          viewerId: req.user!.id,
          viewerRole: req.user!.role,
          viewerScopeMode: scopeMode,
          from: parsed.data.from,
          to: parsed.data.to,
          userId: parsed.data.user_id,
          limit: parsed.data.limit,
          offset: parsed.data.offset
        })
      )
    } catch (err) {
      handleError(res, 'GET /analytics/weekly', err)
    }
  }
)

analyticsRouter.get(
  '/analytics/monthly',
  requireAuth,
  requireRole('super_admin', 'admin'),
  async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    if (isUsingMemoryFallback()) {
      res.status(503).json({ error: 'Analytics requires PostgreSQL' })
      return
    }
    const parsed = BaseQuerySchema.safeParse(req.query)
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid query parameters' })
      return
    }
    try {
      res.json(
        await getAnalyticsMonthly({
          viewerId: req.user!.id,
          viewerRole: req.user!.role,
          viewerScopeMode: req.user!.scope_mode ?? 'all',
          from: parsed.data.from,
          to: parsed.data.to,
          q: parsed.data.q,
          limit: parsed.data.limit,
          offset: parsed.data.offset
        })
      )
    } catch (err) {
      handleError(res, 'GET /analytics/monthly', err)
    }
  }
)

analyticsRouter.get(
  '/analytics/apps',
  requireAuth,
  requireRole('super_admin', 'admin'),
  async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    if (isUsingMemoryFallback()) {
      res.status(503).json({ error: 'Analytics requires PostgreSQL' })
      return
    }
    const parsed = BaseQuerySchema.safeParse(req.query)
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid query parameters' })
      return
    }
    try {
      res.json(
        await getAnalyticsApps({
          viewerId: req.user!.id,
          viewerRole: req.user!.role,
          viewerScopeMode: req.user!.scope_mode ?? 'all',
          from: parsed.data.from,
          to: parsed.data.to,
          q: parsed.data.q,
          limit: parsed.data.limit,
          offset: parsed.data.offset
        })
      )
    } catch (err) {
      handleError(res, 'GET /analytics/apps', err)
    }
  }
)

analyticsRouter.get(
  '/analytics/anomalies',
  requireAuth,
  requireRole('super_admin', 'admin'),
  async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    if (isUsingMemoryFallback()) {
      res.status(503).json({ error: 'Analytics requires PostgreSQL' })
      return
    }
    const parsed = BaseQuerySchema.safeParse(req.query)
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid query parameters' })
      return
    }
    try {
      res.json(
        await getAnalyticsAnomalies({
          viewerId: req.user!.id,
          viewerRole: req.user!.role,
          viewerScopeMode: req.user!.scope_mode ?? 'all',
          from: parsed.data.from,
          to: parsed.data.to,
          q: parsed.data.q,
          limit: parsed.data.limit,
          offset: parsed.data.offset
        })
      )
    } catch (err) {
      handleError(res, 'GET /analytics/anomalies', err)
    }
  }
)

analyticsRouter.get(
  '/analytics/management-report',
  requireAuth,
  requireRole('super_admin', 'admin'),
  async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    if (isUsingMemoryFallback()) {
      res.status(503).json({ error: 'Analytics requires PostgreSQL' })
      return
    }
    const parsed = ManagementReportQuerySchema.safeParse(req.query)
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid query parameters' })
      return
    }
    try {
      res.json(
        await getManagementReport({
          viewerId: req.user!.id,
          viewerRole: req.user!.role,
          viewerScopeMode: req.user!.scope_mode ?? 'all',
          from: parsed.data.from,
          to: parsed.data.to
        })
      )
    } catch (err) {
      handleError(res, 'GET /analytics/management-report', err)
    }
  }
)
