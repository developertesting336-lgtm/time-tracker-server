// server/src/routes/attendanceRoutes.ts
// Attendance schedule and reporting routes.

import { Router, Response } from 'express'
import { isUsingMemoryFallback } from '../db.js'
import { AuthenticatedRequest, requireAuth, requireRole } from '../middleware/auth.js'
import { getSchedule, updateSchedule } from '../services/attendanceScheduleService.js'
import { UpdateAttendanceScheduleSchema } from '../types.js'

export const attendanceRouter = Router()

attendanceRouter.get(
  '/attendance/schedule',
  requireAuth,
  requireRole('super_admin', 'admin'),
  async (_req: AuthenticatedRequest, res: Response): Promise<void> => {
    if (isUsingMemoryFallback()) {
      res.status(503).json({ error: 'Attendance requires PostgreSQL' })
      return
    }
    try {
      const schedule = await getSchedule()
      res.json({ schedule })
    } catch (err) {
      console.error(
        '[attendanceRoutes] GET /attendance/schedule error:',
        err instanceof Error ? err.message : String(err)
      )
      res.status(500).json({ error: 'Failed to load attendance schedule' })
    }
  }
)

attendanceRouter.put(
  '/attendance/schedule',
  requireAuth,
  requireRole('super_admin', 'admin'),
  async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    if (isUsingMemoryFallback()) {
      res.status(503).json({ error: 'Attendance requires PostgreSQL' })
      return
    }
    const parsed = UpdateAttendanceScheduleSchema.safeParse(req.body)
    if (!parsed.success) {
      const message = parsed.error.issues[0]?.message ?? 'Invalid attendance schedule'
      res.status(400).json({ error: message, details: parsed.error.format() })
      return
    }
    try {
      const schedule = await updateSchedule(parsed.data, req.user!.id)
      res.json({ schedule })
    } catch (err) {
      console.error(
        '[attendanceRoutes] PUT /attendance/schedule error:',
        err instanceof Error ? err.message : String(err)
      )
      res.status(500).json({ error: 'Failed to update attendance schedule' })
    }
  }
)
