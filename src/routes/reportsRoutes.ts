// server/src/routes/reportsRoutes.ts
// Read-only reporting endpoints for admin and manager roles (/api/reports/*).

import { Router, Response } from 'express'
import { isUsingMemoryFallback } from '../db.js'
import { AuthenticatedRequest, requireAuth, requireRole } from '../middleware/auth.js'
import { ReportsQuerySchema } from '../types.js'
import {
  getReportByDay,
  getReportByProject,
  getReportByUser,
  getReportSummary,
  parseUtcDateRange,
  ReportFilter
} from '../services/reportsService.js'

export const reportsRouter = Router()

function parseReportFilter(
  req: AuthenticatedRequest,
  res: Response
): ReportFilter | null {
  if (isUsingMemoryFallback()) {
    res.status(503).json({ error: 'Reports require PostgreSQL' })
    return null
  }
  if (!req.user) {
    res.status(401).json({ error: 'User authentication required' })
    return null
  }

  const parsed = ReportsQuerySchema.safeParse(req.query)
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid report query parameters', details: parsed.error.format() })
    return null
  }

  const range = parseUtcDateRange(parsed.data.from, parsed.data.to, parsed.data.tz)
  if (!range.ok) {
    res.status(400).json({ error: range.error })
    return null
  }

  return {
    from: range.from,
    to: range.to,
    tz: parsed.data.tz ?? 'UTC',
    projectId: parsed.data.project_id,
    userId: parsed.data.user_id,
    viewerId: req.user.id,
    viewerRole: req.user.role,
    limit: parsed.data.limit,
    offset: parsed.data.offset
  }
}

reportsRouter.use(requireAuth, requireRole('admin', 'manager'))

reportsRouter.get('/summary', async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  const filter = parseReportFilter(req, res)
  if (!filter) return
  try {
    res.json(await getReportSummary(filter))
  } catch (err) {
    console.error('[reportsRoutes] /summary error:', err instanceof Error ? err.message : String(err))
    res.status(500).json({ error: 'Failed to generate summary report' })
  }
})

reportsRouter.get('/by-user', async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  const filter = parseReportFilter(req, res)
  if (!filter) return
  try {
    res.json(await getReportByUser(filter))
  } catch (err) {
    console.error('[reportsRoutes] /by-user error:', err instanceof Error ? err.message : String(err))
    res.status(500).json({ error: 'Failed to generate user report' })
  }
})

reportsRouter.get('/by-project', async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  const filter = parseReportFilter(req, res)
  if (!filter) return
  try {
    res.json(await getReportByProject(filter))
  } catch (err) {
    console.error('[reportsRoutes] /by-project error:', err instanceof Error ? err.message : String(err))
    res.status(500).json({ error: 'Failed to generate project report' })
  }
})

reportsRouter.get('/by-day', async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  const filter = parseReportFilter(req, res)
  if (!filter) return
  try {
    res.json(await getReportByDay(filter))
  } catch (err) {
    console.error('[reportsRoutes] /by-day error:', err instanceof Error ? err.message : String(err))
    res.status(500).json({ error: 'Failed to generate daily report' })
  }
})
