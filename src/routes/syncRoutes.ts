// server/src/routes/syncRoutes.ts
// Sync endpoints for uploading closed time entries and activity segments.

import { Router, Response } from 'express'
import { SyncPushSchema } from '../types.js'
import { upsertTaskSessions, upsertTimeEntries } from '../db.js'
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

  const { entries, input_buckets, task_sessions } = parseResult.data
  const deviceId = req.device!.id
  const userId = req.user?.id ?? req.device?.user_id ?? null

  try {
    const result = await upsertTimeEntries(deviceId, entries, userId, input_buckets)
    const responseBody: Record<string, unknown> = {
      success: true,
      accepted_ids: result.accepted_ids,
      rejected: result.rejected,
      flagged: result.flagged
    }
    if (input_buckets !== undefined) {
      responseBody.accepted_input_bucket_ids = result.accepted_input_bucket_ids ?? []
      responseBody.rejected_input_buckets = result.rejected_input_buckets ?? []
    }

    if (task_sessions !== undefined) {
      try {
        const sessionRes = await upsertTaskSessions(task_sessions, userId)
        responseBody.accepted_session_ids = sessionRes.accepted_session_ids
        responseBody.rejected_session_ids = sessionRes.rejected_session_ids
      } catch (sessionErr) {
        console.error('[syncRoutes] Task sessions sync error (entries already committed):', sessionErr)
        responseBody.accepted_session_ids = []
        responseBody.rejected_session_ids = []
      }
    }

    res.json(responseBody)
  } catch (err) {
    console.error('[syncRoutes] Batch sync error:', err)
    res.status(500).json({ error: 'Failed to process sync batch' })
  }
})
