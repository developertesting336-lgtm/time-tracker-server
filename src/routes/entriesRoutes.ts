// server/src/routes/entriesRoutes.ts
// Verification and read endpoints for synced entries and projects.

import { Router, Response } from 'express'
import { getAllEntries } from '../db.js'
import { AuthenticatedRequest, isAdminLike, requireAuth } from '../middleware/auth.js'

export const entriesRouter = Router()

/**
 * Verification endpoint: returns stored entries with their activity segments.
 * Scoped by user role (admin sees all; employee/manager see own; legacy device sees device entries).
 */
entriesRouter.get('/entries', requireAuth, async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const limit = req.query.limit ? parseInt(req.query.limit as string, 10) : 100
    const safeLimit = isNaN(limit) ? 100 : limit

    let scope: { userId?: string; deviceId?: string; excludeSuperAdmin?: boolean } | undefined
    if (req.user) {
      if (!isAdminLike(req.user.role)) {
        scope = { userId: req.user.id }
      } else if (req.user.role !== 'super_admin') {
        scope = { excludeSuperAdmin: true }
      }
    } else if (req.device?.id) {
      scope = { deviceId: req.device.id }
    }

    const includeParam = typeof req.query.include === 'string' ? req.query.include : ''
    const includeInputBuckets = includeParam
      .split(',')
      .map((s) => s.trim())
      .includes('input_buckets')

    const entries = await getAllEntries(safeLimit, scope, { includeInputBuckets })
    res.json({
      total: entries.length,
      entries
    })
  } catch (err) {
    console.error('[entriesRoutes] Error getting entries:', err)
    res.status(500).json({ error: 'Failed to retrieve entries' })
  }
})
