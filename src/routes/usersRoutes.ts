// server/src/routes/usersRoutes.ts
// Admin-only user management and device revocation routes.

import { Router, Request, Response } from 'express'
import rateLimit, { ipKeyGenerator } from 'express-rate-limit'
import { z } from 'zod'
import {
  CreateUserSchema,
  ResetPasswordSchema,
  UpdateUserSchema,
  UuidSchema
} from '../types.js'
import {
  createUser,
  getDefaultPasswordHash,
  getDefaultPasswordStatus,
  getUserById,
  isUsingMemoryFallback,
  listUsers,
  resetUserPassword,
  revokeDevice,
  setDefaultPasswordSetting,
  updateUser
} from '../db.js'
import { hashPassword, verifyUserOrDefaultPassword } from '../services/authService.js'
import { deleteUserScreenshots } from '../services/screenshotsService.js'
import { listAdminUsers, SuperAdminServiceError } from '../services/superAdminService.js'
import { AuthenticatedRequest, requireAuth, requireExactRole, requireRole } from '../middleware/auth.js'

export const usersRouter = Router()

usersRouter.use(requireAuth, requireRole('admin'))

const defaultPasswordLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 15,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req: Request): string => {
    const authReq = req as AuthenticatedRequest
    return `${ipKeyGenerator(req.ip || '127.0.0.1')}:${authReq.user?.id || 'anon'}`
  },
  message: { error: 'Too many requests, please try again later' }
})

const adminUsersListLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req: Request): string => {
    const authReq = req as AuthenticatedRequest
    return `${ipKeyGenerator(req.ip || '127.0.0.1')}:${authReq.user?.id || 'anon'}`
  },
  message: { error: 'Too many requests, please try again later' }
})

const AdminUsersQuerySchema = z.object({
  search: z.string().trim().max(120).optional(),
  role: z.string().trim().optional(),
  status: z.enum(['active', 'blocked']).optional(),
  page: z.coerce.number().int().min(1).optional().default(1),
  pageSize: z.coerce.number().int().min(1).max(50).optional().default(10),
  sort: z.string().trim().max(40).optional(),
  from: z.string().trim().max(64).optional(),
  to: z.string().trim().max(64).optional(),
  tz: z.string().trim().min(1).max(64).optional()
})

const SetDefaultPasswordSchema = z.object({
  currentPassword: z.string().min(1, 'Current password is required'),
  newPassword: z.string().min(12, 'Default password must be at least 12 characters').max(128),
  signOutUsers: z.boolean().optional().default(false)
})

usersRouter.post('/users', async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  if (isUsingMemoryFallback()) {
    res.status(503).json({ error: 'User management requires PostgreSQL' })
    return
  }

  if (req.body?.role === 'super_admin' && req.user!.role !== 'super_admin') {
    res.status(403).json({ error: 'Forbidden: cannot create super_admin accounts' })
    return
  }

  const parseResult = CreateUserSchema.safeParse(req.body)
  if (!parseResult.success) {
    res.status(400).json({ error: 'Invalid user payload', details: parseResult.error.format() })
    return
  }

  try {
    const rawPassword =
      typeof parseResult.data.temporary_password === 'string'
        ? parseResult.data.temporary_password
        : ''
    const hasCustomPassword = rawPassword.length > 0

    if (!hasCustomPassword) {
      if (parseResult.data.role !== 'user') {
        res.status(400).json({ error: 'Admins and managers must have a personal password' })
        return
      }
      const defaultHash = await getDefaultPasswordHash()
      if (!defaultHash) {
        res.status(400).json({ error: "The default password isn't set. Ask the Super Admin to set it." })
        return
      }
    }

    const passwordHash = hasCustomPassword ? await hashPassword(rawPassword) : null
    const user = await createUser({
      email: parseResult.data.email,
      name: parseResult.data.name,
      passwordHash,
      usesDefaultPassword: !hasCustomPassword,
      role: parseResult.data.role,
      mustChangePassword: false
    })
    res.status(201).json({ user })
  } catch (err: any) {
    if (err?.code === '23505') {
      res.status(409).json({ error: 'A user with this email already exists' })
      return
    }
    console.error('[usersRoutes] Create user error:', err instanceof Error ? err.message : String(err))
    res.status(500).json({ error: 'Failed to create user' })
  }
})

usersRouter.get(
  '/admins/users',
  adminUsersListLimiter,
  async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    if (isUsingMemoryFallback()) {
      res.status(503).json({ error: 'User management requires PostgreSQL' })
      return
    }
    const parsed = AdminUsersQuerySchema.safeParse(req.query)
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid query parameters', details: parsed.error.format() })
      return
    }

    let roleFilter: 'admin' | 'manager' | 'user' | undefined
    if (parsed.data.role !== undefined && parsed.data.role !== '') {
      if (parsed.data.role === 'super_admin') {
        res.status(400).json({ error: 'super_admin accounts are not accessible via this endpoint' })
        return
      }
      // TODO(remove-after-release): remove 'employee' -> 'user' compatibility alias
      const normalizedRole = parsed.data.role === 'employee' ? 'user' : parsed.data.role
      if (normalizedRole !== 'admin' && normalizedRole !== 'manager' && normalizedRole !== 'user') {
        res.status(400).json({ error: 'Invalid role filter' })
        return
      }
      roleFilter = normalizedRole
    }

    try {
      const result = await listAdminUsers({
        search: parsed.data.search,
        role: roleFilter,
        status: parsed.data.status,
        page: parsed.data.page,
        pageSize: parsed.data.pageSize,
        sort: parsed.data.sort,
        from: parsed.data.from,
        to: parsed.data.to,
        tz: parsed.data.tz
      })
      res.json(result)
    } catch (err) {
      if (err instanceof SuperAdminServiceError) {
        res.status(err.status).json({ error: err.message })
        return
      }
      console.error(
        '[usersRoutes] Admin users list error:',
        err instanceof Error ? err.message : String(err)
      )
      res.status(500).json({ error: 'Failed to list users' })
    }
  }
)

usersRouter.get('/users', async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  if (isUsingMemoryFallback()) {
    res.status(503).json({ error: 'User management requires PostgreSQL' })
    return
  }

  try {
    const users = await listUsers({ excludeSuperAdmin: req.user!.role !== 'super_admin' })
    res.json({ users })
  } catch (err) {
    console.error('[usersRoutes] List users error:', err instanceof Error ? err.message : String(err))
    res.status(500).json({ error: 'Failed to list users' })
  }
})

usersRouter.patch('/users/:id', async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  if (isUsingMemoryFallback()) {
    res.status(503).json({ error: 'User management requires PostgreSQL' })
    return
  }

  const idResult = UuidSchema.safeParse(req.params.id)
  if (!idResult.success) {
    res.status(400).json({ error: 'Invalid user ID' })
    return
  }

  if (req.body?.role === 'super_admin') {
    res.status(403).json({ error: 'Cannot promote a user to super_admin' })
    return
  }

  const parseResult = UpdateUserSchema.safeParse(req.body)
  if (!parseResult.success) {
    res.status(400).json({ error: 'Invalid update payload', details: parseResult.error.format() })
    return
  }

  const targetId = idResult.data
  if (targetId === req.user!.id) {
    if (parseResult.data.role !== undefined && parseResult.data.role !== req.user!.role) {
      res.status(400).json({ error: 'Admins cannot demote themselves' })
      return
    }
    if (parseResult.data.is_active === false) {
      res.status(400).json({ error: 'Admins cannot deactivate themselves' })
      return
    }
  }

  try {
    const existingTarget = await getUserById(targetId)
    if (!existingTarget) {
      res.status(404).json({ error: 'User not found' })
      return
    }
    if (existingTarget.role === 'super_admin') {
      res.status(403).json({ error: 'Cannot modify a super_admin account' })
      return
    }
    if (
      (parseResult.data.role === 'admin' || parseResult.data.role === 'manager') &&
      existingTarget.uses_default_password
    ) {
      res.status(400).json({
        error: 'Cannot promote a default-password user without setting a personal password'
      })
      return
    }

    const updated = await updateUser(targetId, parseResult.data)
    if (!updated) {
      res.status(404).json({ error: 'User not found' })
      return
    }
    if (parseResult.data.is_active === false) {
      await deleteUserScreenshots(targetId)
    }
    res.json({ user: updated })
  } catch (err) {
    console.error('[usersRoutes] Update user error:', err instanceof Error ? err.message : String(err))
    res.status(500).json({ error: 'Failed to update user' })
  }
})

usersRouter.post(
  '/users/:id/reset-password',
  async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    if (isUsingMemoryFallback()) {
      res.status(503).json({ error: 'User management requires PostgreSQL' })
      return
    }

    const idResult = UuidSchema.safeParse(req.params.id)
    if (!idResult.success) {
      res.status(400).json({ error: 'Invalid user ID' })
      return
    }

    const parseResult = ResetPasswordSchema.safeParse(req.body)
    if (!parseResult.success) {
      res.status(400).json({
        error: 'Invalid password reset payload',
        details: parseResult.error.format()
      })
      return
    }

    try {
      const existingTarget = await getUserById(idResult.data)
      if (!existingTarget) {
        res.status(404).json({ error: 'User not found' })
        return
      }
      if (existingTarget.role === 'super_admin') {
        res.status(403).json({ error: 'Cannot reset password for a super_admin account' })
        return
      }

      if (parseResult.data.use_default_password === true) {
        if (existingTarget.role !== 'user') {
          res.status(400).json({ error: 'Only user accounts can use the default password' })
          return
        }
        const defaultHash = await getDefaultPasswordHash()
        if (!defaultHash) {
          res.status(400).json({ error: "The default password isn't set. Ask the Super Admin to set it." })
          return
        }
        const ok = await resetUserPassword(idResult.data, null, true)
        if (!ok) {
          res.status(404).json({ error: 'User not found' })
          return
        }
        res.json({ success: true })
        return
      }

      const passwordHash = await hashPassword(parseResult.data.temporary_password!)
      const ok = await resetUserPassword(idResult.data, passwordHash, false)
      if (!ok) {
        res.status(404).json({ error: 'User not found' })
        return
      }
      res.json({ success: true })
    } catch (err) {
      console.error(
        '[usersRoutes] Reset password error:',
        err instanceof Error ? err.message : String(err)
      )
      res.status(500).json({ error: 'Failed to reset password' })
    }
  }
)

usersRouter.get(
  '/admin/default-password/status',
  requireExactRole('super_admin'),
  defaultPasswordLimiter,
  async (_req: AuthenticatedRequest, res: Response): Promise<void> => {
    if (isUsingMemoryFallback()) {
      res.status(503).json({ error: 'Default password requires PostgreSQL' })
      return
    }
    try {
      const status = await getDefaultPasswordStatus()
      res.json(status)
    } catch (err) {
      console.error(
        '[usersRoutes] Default password status error:',
        err instanceof Error ? err.message : String(err)
      )
      res.status(500).json({ error: 'Failed to load default password status' })
    }
  }
)

usersRouter.put(
  '/admin/default-password',
  requireExactRole('super_admin'),
  defaultPasswordLimiter,
  async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    if (isUsingMemoryFallback()) {
      res.status(503).json({ error: 'Default password requires PostgreSQL' })
      return
    }
    const parsed = SetDefaultPasswordSchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid default password payload', details: parsed.error.format() })
      return
    }

    try {
      const caller = await getUserById(req.user!.id)
      if (!caller || !caller.is_active) {
        res.status(401).json({ error: 'User authentication required' })
        return
      }

      const ok = await verifyUserOrDefaultPassword(
        caller,
        parsed.data.currentPassword,
        getDefaultPasswordHash
      )
      if (!ok) {
        res.status(401).json({ error: 'Current password is incorrect' })
        return
      }

      const passwordHash = await hashPassword(parsed.data.newPassword)
      const result = await setDefaultPasswordSetting({
        actorId: caller.id,
        passwordHash,
        signOutUsers: parsed.data.signOutUsers
      })
      res.json(result)
    } catch (err) {
      console.error(
        '[usersRoutes] Update default password error:',
        err instanceof Error ? err.message : String(err)
      )
      res.status(500).json({ error: 'Failed to update default password' })
    }
  }
)

usersRouter.post(
  '/devices/:id/revoke',
  async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    if (isUsingMemoryFallback()) {
      res.status(503).json({ error: 'Device revocation requires PostgreSQL' })
      return
    }

    const idResult = UuidSchema.safeParse(req.params.id)
    if (!idResult.success) {
      res.status(400).json({ error: 'Invalid device ID' })
      return
    }

    try {
      const ok = await revokeDevice(idResult.data)
      if (!ok) {
        res.status(404).json({ error: 'Device not found' })
        return
      }
      res.json({ success: true })
    } catch (err) {
      console.error(
        '[usersRoutes] Revoke device error:',
        err instanceof Error ? err.message : String(err)
      )
      res.status(500).json({ error: 'Failed to revoke device' })
    }
  }
)
