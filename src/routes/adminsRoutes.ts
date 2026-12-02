// server/src/routes/adminsRoutes.ts
// Super-admin-only routes for administrator account management, permissions, and user assignment.

import { Router, Response } from 'express'
import { z } from 'zod'
import { isUsingMemoryFallback, getPool } from '../db.js'
import { AuthenticatedRequest, requireAuth, requireExactRole } from '../middleware/auth.js'
import {
  assignUsersToAdmin,
  createAdminAccount,
  deactivateAdminAccount,
  listAdmins,
  SuperAdminServiceError,
  updateAdminAccount,
  updateAdminPermissions
} from '../services/superAdminService.js'
import { UuidSchema } from '../types.js'

export const adminsRouter = Router()

adminsRouter.use(requireAuth, requireExactRole('super_admin'))

const CreateAdminSchema = z.object({
  email: z.string().email('Valid email is required'),
  name: z.string().trim().min(1, 'Name is required').max(120),
  password: z.string().min(12, 'Password must be at least 12 characters').max(128).optional()
})

const UpdateAdminSchema = z
  .object({
    name: z.string().trim().min(1, 'Name cannot be empty').max(120).optional(),
    is_active: z.boolean().optional(),
    scope_mode: z.enum(['all', 'assigned']).optional()
  })
  .refine((data) => Object.keys(data).length > 0, {
    message: 'At least one field must be provided'
  })

const UpdateAdminPermissionsSchema = z
  .object({
    view_screenshots: z.boolean().optional(),
    create_users: z.boolean().optional(),
    export_reports: z.boolean().optional(),
    edit_projects: z.boolean().optional()
  })
  .refine((data) => Object.keys(data).length > 0, {
    message: 'At least one permission field must be provided'
  })

const AssignUsersSchema = z.object({
  user_ids: z.array(UuidSchema).max(100, 'Cannot assign more than 100 users at once')
})

function handleServiceError(res: Response, err: unknown, fallbackMessage: string): void {
  if (err instanceof SuperAdminServiceError) {
    res.status(err.status).json({
      error: err.message,
      ...(err.code ? { code: err.code } : {})
    })
    return
  }
  console.error('[adminsRoutes] error:', err instanceof Error ? err.message : String(err))
  res.status(500).json({ error: fallbackMessage })
}

function requirePostgres(_req: AuthenticatedRequest, res: Response): boolean {
  if (isUsingMemoryFallback() || !getPool()) {
    res.status(503).json({ error: 'Super admin endpoints require PostgreSQL' })
    return false
  }
  return true
}

adminsRouter.get('/', async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  if (!requirePostgres(req, res)) return
  try {
    const admins = await listAdmins()
    res.json({ admins })
  } catch (err) {
    handleServiceError(res, err, 'Failed to list admins')
  }
})

adminsRouter.post('/', async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  if (!requirePostgres(req, res)) return
  const parsed = CreateAdminSchema.safeParse(req.body)
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid admin payload', details: parsed.error.format() })
    return
  }
  try {
    const admin = await createAdminAccount(req.user!.id, parsed.data)
    res.status(201).json({ admin })
  } catch (err) {
    handleServiceError(res, err, 'Failed to create admin')
  }
})

adminsRouter.patch('/:id', async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  if (!requirePostgres(req, res)) return
  const idCheck = UuidSchema.safeParse(req.params.id)
  if (!idCheck.success) {
    res.status(400).json({ error: 'Invalid admin ID' })
    return
  }
  const parsed = UpdateAdminSchema.safeParse(req.body)
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid update payload', details: parsed.error.format() })
    return
  }
  try {
    const admin = await updateAdminAccount(req.user!.id, idCheck.data, parsed.data)
    res.json({ admin })
  } catch (err) {
    handleServiceError(res, err, 'Failed to update admin')
  }
})

adminsRouter.post('/:id/deactivate', async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  if (!requirePostgres(req, res)) return
  const idCheck = UuidSchema.safeParse(req.params.id)
  if (!idCheck.success) {
    res.status(400).json({ error: 'Invalid admin ID' })
    return
  }
  try {
    const result = await deactivateAdminAccount(req.user!.id, idCheck.data)
    res.json(result)
  } catch (err) {
    handleServiceError(res, err, 'Failed to deactivate admin')
  }
})

adminsRouter.put('/:id/permissions', async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  if (!requirePostgres(req, res)) return
  const idCheck = UuidSchema.safeParse(req.params.id)
  if (!idCheck.success) {
    res.status(400).json({ error: 'Invalid admin ID' })
    return
  }
  const parsed = UpdateAdminPermissionsSchema.safeParse(req.body)
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid permissions payload', details: parsed.error.format() })
    return
  }
  try {
    const permissions = await updateAdminPermissions(req.user!.id, idCheck.data, parsed.data)
    res.json({ permissions })
  } catch (err) {
    handleServiceError(res, err, 'Failed to update admin permissions')
  }
})

adminsRouter.post('/:id/assign-users', async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  if (!requirePostgres(req, res)) return
  const idCheck = UuidSchema.safeParse(req.params.id)
  if (!idCheck.success) {
    res.status(400).json({ error: 'Invalid admin ID' })
    return
  }
  const parsed = AssignUsersSchema.safeParse(req.body)
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid assign-users payload', details: parsed.error.format() })
    return
  }
  try {
    const result = await assignUsersToAdmin(req.user!.id, idCheck.data, parsed.data.user_ids)
    res.json(result)
  } catch (err) {
    handleServiceError(res, err, 'Failed to assign users')
  }
})
