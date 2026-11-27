// server/src/routes/screenshotsRoutes.ts
// Screenshot settings, consent, upload, viewing, signed URL, and delete endpoints.

import { Router, Response } from 'express'
import { getUserById, isUsingMemoryFallback } from '../db.js'
import { AuthenticatedRequest, requireAuth, requireRole } from '../middleware/auth.js'
import { UpdateScreenshotSettingsSchema, UuidSchema } from '../types.js'
import {
  getUserScreenshotSettings,
  recordUserScreenshotConsent,
  upsertAdminScreenshotSettings
} from '../services/screenshotsService.js'

export const screenshotsRouter = Router()

screenshotsRouter.get(
  '/screenshots/settings',
  requireAuth,
  async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    if (isUsingMemoryFallback()) {
      res.status(503).json({ error: 'Screenshots require PostgreSQL' })
      return
    }
    if (!req.user) {
      res.status(401).json({ error: 'User authentication required' })
      return
    }
    try {
      const settings = await getUserScreenshotSettings(req.user.id)
      res.json(settings)
    } catch (err) {
      console.error(
        '[screenshotsRoutes] GET /screenshots/settings error:',
        err instanceof Error ? err.message : String(err)
      )
      res.status(500).json({ error: 'Failed to retrieve screenshot settings' })
    }
  }
)

screenshotsRouter.post(
  '/screenshots/consent',
  requireAuth,
  async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    if (isUsingMemoryFallback()) {
      res.status(503).json({ error: 'Screenshots require PostgreSQL' })
      return
    }
    if (!req.user) {
      res.status(401).json({ error: 'User authentication required' })
      return
    }
    try {
      const result = await recordUserScreenshotConsent(req.user.id)
      res.json(result)
    } catch (err) {
      console.error(
        '[screenshotsRoutes] POST /screenshots/consent error:',
        err instanceof Error ? err.message : String(err)
      )
      res.status(500).json({ error: 'Failed to record consent' })
    }
  }
)

screenshotsRouter.put(
  '/admin/users/:id/screenshot-settings',
  requireAuth,
  requireRole('admin'),
  async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    if (isUsingMemoryFallback()) {
      res.status(503).json({ error: 'Screenshots require PostgreSQL' })
      return
    }

    const idResult = UuidSchema.safeParse(req.params.id)
    if (!idResult.success) {
      res.status(400).json({ error: 'Invalid user ID' })
      return
    }

    const parseResult = UpdateScreenshotSettingsSchema.safeParse(req.body)
    if (!parseResult.success) {
      res.status(400).json({
        error: 'Invalid screenshot settings payload',
        details: parseResult.error.format()
      })
      return
    }

    try {
      const targetUser = await getUserById(idResult.data)
      if (!targetUser) {
        res.status(404).json({ error: 'User not found' })
        return
      }

      const settings = await upsertAdminScreenshotSettings({
        targetUserId: idResult.data,
        enabled: parseResult.data.enabled,
        intervalMinutes: parseResult.data.interval_minutes,
        updatedBy: req.user!.id
      })

      console.log(
        `[screenshots] Admin ${req.user!.id} updated screenshot settings for user ${idResult.data}: enabled=${settings.enabled}, interval_minutes=${settings.interval_minutes}`
      )

      res.json({ settings })
    } catch (err) {
      console.error(
        '[screenshotsRoutes] PUT /admin/users/:id/screenshot-settings error:',
        err instanceof Error ? err.message : String(err)
      )
      res.status(500).json({ error: 'Failed to update screenshot settings' })
    }
  }
)
