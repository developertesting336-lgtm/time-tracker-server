// server/src/routes/syncRoutes.ts
// Sync endpoints for uploading closed time entries and activity segments.

import { Router, Response } from 'express'
import { SyncPushSchema } from '../types.js'
import { upsertTimeEntries } from '../db.js'
import { requireAuth, AuthenticatedRequest } from '../middleware/auth.js'

export const syncRouter = Router()

/**
 * Accepts a batch of closed time entries with nested activity segments from an authenticated device.
 */
syncRouter.post('/push', requireAuth, async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  const parseResult = SyncPushSchema.safeParse(req.body)
  if (!parseResult.success) {
    res.status(400).json({
      error: 'Invalid sync payload',
      details: parseResult.error.format()
    })
    return
  }

  const { entries } = parseResult.data
  const deviceId = req.device!.id
  const userId = req.user?.id ?? req.device?.user_id ?? null

  try {
    const result = await upsertTimeEntries(deviceId, entries, userId)
    res.json({
      success: true,
      accepted_ids: result.accepted_ids,
      rejected: result.rejected,
      flagged: result.flagged
    })
  } catch (err) {
    console.error('[syncRoutes] Batch sync error:', err)
    res.status(500).json({ error: 'Failed to process sync batch' })
  }
})
