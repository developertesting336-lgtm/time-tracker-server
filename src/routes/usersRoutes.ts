// server/src/routes/usersRoutes.ts
// Admin-only user management and device revocation routes.

import { Router, Response } from 'express'
import {
  CreateUserSchema,
  ResetPasswordSchema,
  UpdateUserSchema,
  UuidSchema
} from '../types.js'
import {
  createUser,
  getUserById,
  isUsingMemoryFallback,
  listUsers,
  resetUserPassword,
  revokeDevice,
  updateUser
} from '../db.js'
import { hashPassword } from '../services/authService.js'
import { AuthenticatedRequest, requireAuth, requireRole } from '../middleware/auth.js'

export const usersRouter = Router()

usersRouter.use(requireAuth, requireRole('admin'))

usersRouter.post('/users', async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  if (isUsingMemoryFallback()) {
    res.status(503).json({ error: 'User management requires PostgreSQL' })
    return
  }

  const parseResult = CreateUserSchema.safeParse(req.body)
  if (!parseResult.success) {
    res.status(400).json({ error: 'Invalid user payload', details: parseResult.error.format() })
    return
  }

  try {
    const passwordHash = await hashPassword(parseResult.data.temporary_password)
    const user = await createUser({
      email: parseResult.data.email,
      name: parseResult.data.name,
      passwordHash,
      role: parseResult.data.role,
      mustChangePassword: true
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

usersRouter.get('/users', async (_req: AuthenticatedRequest, res: Response): Promise<void> => {
  if (isUsingMemoryFallback()) {
    res.status(503).json({ error: 'User management requires PostgreSQL' })
    return
  }

  try {
    const users = await listUsers()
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

    const updated = await updateUser(targetId, parseResult.data)
    if (!updated) {
      res.status(404).json({ error: 'User not found' })
      return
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

      const passwordHash = await hashPassword(parseResult.data.temporary_password)
      const ok = await resetUserPassword(idResult.data, passwordHash)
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
