// server/src/routes/superAdminRoutes.ts
// Super-admin-only routes for dashboard stats, platform-wide user management,
// block/unblock, screenshot overview, and audit logs.

import { Router, Request, Response } from 'express'
import rateLimit, { ipKeyGenerator } from 'express-rate-limit'
import { z } from 'zod'
import { getPool, isUsingMemoryFallback } from '../db.js'
import { AuthenticatedRequest, requireAuth, requireExactRole } from '../middleware/auth.js'
import { listAuditLogs } from '../services/auditService.js'
import { parseUtcDateRange } from '../services/reportsService.js'
import {
  blockPlatformUser,
  changeSuperAdminOwnPassword,
  getSuperAdminDashboardStats,
  getSuperAdminScreenshotSignedUrl,
  listPlatformUsers,
  listSuperAdminScreenshots,
  SuperAdminServiceError,
  unblockPlatformUser,
  updatePlatformUser,
  updateSuperAdminOwnProfile
} from '../services/superAdminService.js'
import { UserRoleSchema, UuidSchema } from '../types.js'

export const superAdminRouter = Router()

superAdminRouter.use(requireAuth, requireExactRole('super_admin'))

const selfPasswordRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 15,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req: Request): string => {
    const authReq = req as AuthenticatedRequest
    return `${ipKeyGenerator(req.ip || '127.0.0.1')}:${authReq.user?.id || 'anon'}`
  },
  message: { error: 'Too many authentication attempts, please try again later' }
})

const UpdateSelfProfileSchema = z
  .object({
    name: z.string().trim().min(1, 'Name cannot be empty').max(120).optional(),
    email: z.string().trim().email('Valid email is required').max(255).optional(),
    currentPassword: z.string().min(1).optional()
  })
  .strip()

const ChangeSelfPasswordSchema = z.object({
  currentPassword: z.string().min(1, 'Current password is required'),
  newPassword: z.string().min(12, 'New password must be at least 12 characters').max(128)
})

const ListUsersQuerySchema = z.object({
  search: z.string().trim().max(120).optional(),
  // TODO(remove-after-release): remove 'employee' -> 'user' compatibility alias
  role: z
    .enum(['super_admin', 'admin', 'manager', 'user', 'employee'])
    .transform((r): 'super_admin' | 'admin' | 'manager' | 'user' =>
      r === 'employee' ? 'user' : r
    )
    .optional(),
  status: z.enum(['active', 'blocked']).optional(),
  admin_id: UuidSchema.optional(),
  unassigned: z
    .enum(['true', 'false'])
    .transform((v) => v === 'true')
    .optional(),
  is_active: z
    .enum(['true', 'false'])
    .transform((v) => v === 'true')
    .optional(),
  tz: z.string().trim().min(1).max(64).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional().default(50),
  offset: z.coerce.number().int().min(0).optional().default(0)
})

const UpdatePlatformUserSchema = z
  .object({
    name: z.string().trim().min(1, 'Name cannot be empty').max(120).optional(),
    // TODO(remove-after-release): remove 'employee' -> 'user' compatibility alias
    role: z
      .enum(['admin', 'manager', 'user', 'employee'])
      .transform((r): 'admin' | 'manager' | 'user' => (r === 'employee' ? 'user' : r))
      .optional(),
    is_active: z.boolean().optional(),
    admin_id: UuidSchema.nullable().optional(),
    password: z.string().min(12, 'Password must be at least 12 characters').max(128).optional()
  })
  .refine((data) => Object.keys(data).length > 0, {
    message: 'At least one field must be provided'
  })

const BlockUserBodySchema = z
  .object({
    reason: z.string().trim().max(300).optional()
  })
  .optional()
  .default({})

const ListScreenshotsQuerySchema = z.object({
  admin_id: UuidSchema.optional(),
  user_id: UuidSchema.optional(),
  from: z.string().optional(),
  to: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(100).optional().default(50),
  offset: z.coerce.number().int().min(0).optional().default(0)
})

const ListAuditLogsQuerySchema = z.object({
  action: z.string().trim().max(100).optional(),
  actor_id: UuidSchema.optional(),
  limit: z.coerce.number().int().min(1).max(100).optional().default(50),
  offset: z.coerce.number().int().min(0).optional().default(0)
})

function handleServiceError(res: Response, err: unknown, fallbackMessage: string): void {
  if (err instanceof SuperAdminServiceError) {
    res.status(err.status).json({
      error: err.message,
      ...(err.code ? { code: err.code } : {})
    })
    return
  }
  console.error('[superAdminRoutes] error:', err instanceof Error ? err.message : String(err))
  res.status(500).json({ error: fallbackMessage })
}

function requirePostgres(_req: AuthenticatedRequest, res: Response): boolean {
  if (isUsingMemoryFallback() || !getPool()) {
    res.status(503).json({ error: 'Super admin endpoints require PostgreSQL' })
    return false
  }
  return true
}

superAdminRouter.get('/dashboard', async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  if (!requirePostgres(req, res)) return
  try {
    const stats = await getSuperAdminDashboardStats()
    res.json(stats)
  } catch (err) {
    handleServiceError(res, err, 'Failed to load dashboard stats')
  }
})

superAdminRouter.get('/users', async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  if (!requirePostgres(req, res)) return
  const parsed = ListUsersQuerySchema.safeParse(req.query)
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid query parameters', details: parsed.error.format() })
    return
  }
  try {
    const result = await listPlatformUsers(parsed.data)
    res.json(result)
  } catch (err) {
    handleServiceError(res, err, 'Failed to list platform users')
  }
})

superAdminRouter.patch('/users/:id', async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  if (!requirePostgres(req, res)) return
  const idCheck = UuidSchema.safeParse(req.params.id)
  if (!idCheck.success) {
    res.status(400).json({ error: 'Invalid user ID' })
    return
  }
  const parsed = UpdatePlatformUserSchema.safeParse(req.body)
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid user update payload', details: parsed.error.format() })
    return
  }
  try {
    const user = await updatePlatformUser(req.user!.id, idCheck.data, parsed.data)
    res.json({ user })
  } catch (err) {
    handleServiceError(res, err, 'Failed to update user')
  }
})

superAdminRouter.post('/users/:id/block', async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  if (!requirePostgres(req, res)) return
  const idCheck = UuidSchema.safeParse(req.params.id)
  if (!idCheck.success) {
    res.status(400).json({ error: 'Invalid user ID' })
    return
  }
  const parsed = BlockUserBodySchema.safeParse(req.body ?? {})
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid block payload', details: parsed.error.format() })
    return
  }
  try {
    const user = await blockPlatformUser(req.user!.id, idCheck.data, parsed.data.reason)
    res.json({ user })
  } catch (err) {
    handleServiceError(res, err, 'Failed to block user')
  }
})

superAdminRouter.post('/users/:id/unblock', async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  if (!requirePostgres(req, res)) return
  const idCheck = UuidSchema.safeParse(req.params.id)
  if (!idCheck.success) {
    res.status(400).json({ error: 'Invalid user ID' })
    return
  }
  try {
    const user = await unblockPlatformUser(req.user!.id, idCheck.data)
    res.json({ user })
  } catch (err) {
    handleServiceError(res, err, 'Failed to unblock user')
  }
})

superAdminRouter.get('/screenshots', async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  if (!requirePostgres(req, res)) return
  const parsed = ListScreenshotsQuerySchema.safeParse(req.query)
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid query parameters', details: parsed.error.format() })
    return
  }
  const range = parseUtcDateRange(parsed.data.from, parsed.data.to)
  if (!range.ok) {
    res.status(400).json({ error: range.error })
    return
  }
  try {
    const result = await listSuperAdminScreenshots({
      admin_id: parsed.data.admin_id,
      user_id: parsed.data.user_id,
      from: range.from,
      to: range.to,
      limit: parsed.data.limit,
      offset: parsed.data.offset
    })
    res.json(result)
  } catch (err) {
    handleServiceError(res, err, 'Failed to list screenshots')
  }
})

superAdminRouter.get('/screenshots/:id/url', async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  if (!requirePostgres(req, res)) return
  const idCheck = UuidSchema.safeParse(req.params.id)
  if (!idCheck.success) {
    res.status(400).json({ error: 'Invalid screenshot ID' })
    return
  }
  try {
    const result = await getSuperAdminScreenshotSignedUrl(req.user!.id, idCheck.data)
    res.json(result)
  } catch (err) {
    handleServiceError(res, err, 'Failed to generate screenshot URL')
  }
})

superAdminRouter.get('/audit-logs', async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  if (!requirePostgres(req, res)) return
  const parsed = ListAuditLogsQuerySchema.safeParse(req.query)
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid query parameters', details: parsed.error.format() })
    return
  }
  try {
    const result = await listAuditLogs({
      action: parsed.data.action,
      actorId: parsed.data.actor_id,
      limit: parsed.data.limit,
      offset: parsed.data.offset
    })
    res.json(result)
  } catch (err) {
    handleServiceError(res, err, 'Failed to list audit logs')
  }
})

superAdminRouter.patch(
  '/me',
  selfPasswordRateLimiter,
  async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    if (!requirePostgres(req, res)) return
    const parsed = UpdateSelfProfileSchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid profile update payload', details: parsed.error.format() })
      return
    }
    try {
      const user = await updateSuperAdminOwnProfile(req.user!.id, parsed.data)
      res.json({ user })
    } catch (err) {
      handleServiceError(res, err, 'Failed to update profile')
    }
  }
)

superAdminRouter.post(
  '/me/password',
  selfPasswordRateLimiter,
  async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    if (!requirePostgres(req, res)) return
    const parsed = ChangeSelfPasswordSchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid password change payload', details: parsed.error.format() })
      return
    }
    try {
      const result = await changeSuperAdminOwnPassword(req.user!.id, req.device?.id, parsed.data)
      res.json(result)
    } catch (err) {
      handleServiceError(res, err, 'Failed to change password')
    }
  }
)
