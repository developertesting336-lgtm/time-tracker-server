// server/src/routes/entriesRoutes.ts
// Verification and read endpoints for synced entries and projects.

import { Router, Response } from 'express'
import { getAllEntries, getAllProjects } from '../db.js'
import { AuthenticatedRequest, requireAuth } from '../middleware/auth.js'

export const entriesRouter = Router()

/**
 * Verification endpoint: returns stored entries with their activity segments.
 * Scoped by user role (admin sees all; employee/manager see own; legacy device sees device entries).
 */
entriesRouter.get('/entries', requireAuth, async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const limit = req.query.limit ? parseInt(req.query.limit as string, 10) : 100
    const safeLimit = isNaN(limit) ? 100 : limit

    let scope: { userId?: string; deviceId?: string } | undefined
    if (req.user) {
      if (req.user.role !== 'admin') {
        scope = { userId: req.user.id }
      }
    } else if (req.device?.id) {
      scope = { deviceId: req.device.id }
    }

    const entries = await getAllEntries(safeLimit, scope)
    res.json({
      total: entries.length,
      entries
    })
  } catch (err) {
    console.error('[entriesRoutes] Error getting entries:', err)
    res.status(500).json({ error: 'Failed to retrieve entries' })
  }
})

/**
 * Returns list of projects available on the server.
 */
entriesRouter.get('/projects', requireAuth, async (_req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const projects = await getAllProjects()
    res.json({ projects })
  } catch (err) {
    console.error('[entriesRoutes] Error getting projects:', err)
    res.status(500).json({ error: 'Failed to retrieve projects' })
  }
})
