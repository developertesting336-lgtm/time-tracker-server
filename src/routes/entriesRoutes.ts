// server/src/routes/entriesRoutes.ts
// Verification and read endpoints for synced entries and projects.

import { Router, Request, Response } from 'express'
import { getAllEntries, getAllProjects } from '../db.js'

export const entriesRouter = Router()

/**
 * Verification endpoint: returns stored entries with their activity segments.
 * Can be queried directly with curl or a browser.
 */
entriesRouter.get('/entries', async (req: Request, res: Response): Promise<void> => {
  try {
    const limit = req.query.limit ? parseInt(req.query.limit as string, 10) : 100
    const entries = await getAllEntries(isNaN(limit) ? 100 : limit)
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
entriesRouter.get('/projects', async (_req: Request, res: Response): Promise<void> => {
  try {
    const projects = await getAllProjects()
    res.json({ projects })
  } catch (err) {
    console.error('[entriesRoutes] Error getting projects:', err)
    res.status(500).json({ error: 'Failed to retrieve projects' })
  }
})
