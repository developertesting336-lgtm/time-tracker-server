// server/src/routes/attendanceRoutes.ts
// Attendance schedule and reporting routes.

import { Router, Response } from 'express'
import { z } from 'zod'
import { isUsingMemoryFallback } from '../db.js'
import { AuthenticatedRequest, requireAuth, requireRole } from '../middleware/auth.js'
import { getSchedule, updateSchedule } from '../services/attendanceScheduleService.js'
import {
  AttendanceServiceError,
  getAttendanceAlerts,
  getAttendanceAlertsSummary,
  getDailyAttendance,
  getMonthlyAttendance
} from '../services/attendanceService.js'
import { UpdateAttendanceScheduleSchema } from '../types.js'

export const attendanceRouter = Router()

const DailyAttendanceQuerySchema = z.object({
  date: z
    .string()
    .trim()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'Invalid date (expected YYYY-MM-DD)')
    .optional(),
  status: z
    .enum([
      'off_day',
      'holiday',
      'on_leave',
      'half_day_leave',
      'future',
      'absent',
      'not_checked_in',
      'in_progress',
      'incomplete',
      'present',
      'late',
      'early_departure',
      'late_early'
    ])
    .optional(),
  q: z.string().trim().max(120).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(10),
  offset: z.coerce.number().int().min(0).default(0)
})

const MonthlyAttendanceQuerySchema = z.object({
  month: z
    .string()
    .trim()
    .regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Invalid month (expected YYYY-MM)')
    .optional(),
  q: z.string().trim().max(120).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(10),
  offset: z.coerce.number().int().min(0).default(0)
})

const AttendanceAlertsQuerySchema = z.object({
  date: z
    .string()
    .trim()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'Invalid date (expected YYYY-MM-DD)')
    .optional(),
  limit: z.coerce.number().int().min(1).max(100).default(10),
  offset: z.coerce.number().int().min(0).default(0)
})

const AttendanceAlertsSummaryQuerySchema = z.object({
  date: z
    .string()
    .trim()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'Invalid date (expected YYYY-MM-DD)')
    .optional()
})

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

attendanceRouter.get(
  '/attendance/daily',
  requireAuth,
  requireRole('super_admin', 'admin'),
  async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    if (isUsingMemoryFallback()) {
      res.status(503).json({ error: 'Attendance requires PostgreSQL' })
      return
    }
    const parsed = DailyAttendanceQuerySchema.safeParse(req.query)
    if (!parsed.success) {
      const message = parsed.error.issues[0]?.message ?? 'Invalid query parameters'
      res.status(400).json({ error: message, details: parsed.error.format() })
      return
    }
    try {
      const result = await getDailyAttendance({
        viewerId: req.user!.id,
        viewerRole: req.user!.role,
        viewerScopeMode: req.user!.scope_mode ?? 'all',
        date: parsed.data.date,
        status: parsed.data.status,
        q: parsed.data.q,
        limit: parsed.data.limit,
        offset: parsed.data.offset
      })
      res.json(result)
    } catch (err) {
      if (err instanceof AttendanceServiceError) {
        res.status(err.status).json({ error: err.message })
        return
      }
      console.error(
        '[attendanceRoutes] GET /attendance/daily error:',
        err instanceof Error ? err.message : String(err)
      )
      res.status(500).json({ error: 'Failed to load daily attendance' })
    }
  }
)

attendanceRouter.get(
  '/attendance/monthly',
  requireAuth,
  requireRole('super_admin', 'admin'),
  async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    if (isUsingMemoryFallback()) {
      res.status(503).json({ error: 'Attendance requires PostgreSQL' })
      return
    }
    const parsed = MonthlyAttendanceQuerySchema.safeParse(req.query)
    if (!parsed.success) {
      const message = parsed.error.issues[0]?.message ?? 'Invalid query parameters'
      res.status(400).json({ error: message, details: parsed.error.format() })
      return
    }
    try {
      const result = await getMonthlyAttendance({
        viewerId: req.user!.id,
        viewerRole: req.user!.role,
        viewerScopeMode: req.user!.scope_mode ?? 'all',
        month: parsed.data.month,
        q: parsed.data.q,
        limit: parsed.data.limit,
        offset: parsed.data.offset
      })
      res.json(result)
    } catch (err) {
      if (err instanceof AttendanceServiceError) {
        res.status(err.status).json({ error: err.message })
        return
      }
      console.error(
        '[attendanceRoutes] GET /attendance/monthly error:',
        err instanceof Error ? err.message : String(err)
      )
      res.status(500).json({ error: 'Failed to load monthly attendance' })
    }
  }
)

attendanceRouter.get(
  '/attendance/alerts/summary',
  requireAuth,
  requireRole('super_admin', 'admin'),
  async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    if (isUsingMemoryFallback()) {
      res.status(503).json({ error: 'Attendance requires PostgreSQL' })
      return
    }
    const parsed = AttendanceAlertsSummaryQuerySchema.safeParse(req.query)
    if (!parsed.success) {
      const message = parsed.error.issues[0]?.message ?? 'Invalid query parameters'
      res.status(400).json({ error: message, details: parsed.error.format() })
      return
    }
    try {
      const result = await getAttendanceAlertsSummary({
        viewerId: req.user!.id,
        viewerRole: req.user!.role,
        viewerScopeMode: req.user!.scope_mode ?? 'all',
        date: parsed.data.date
      })
      res.json(result)
    } catch (err) {
      if (err instanceof AttendanceServiceError) {
        res.status(err.status).json({ error: err.message })
        return
      }
      console.error(
        '[attendanceRoutes] GET /attendance/alerts/summary error:',
        err instanceof Error ? err.message : String(err)
      )
      res.status(500).json({ error: 'Failed to load attendance alerts summary' })
    }
  }
)

attendanceRouter.get(
  '/attendance/alerts',
  requireAuth,
  requireRole('super_admin', 'admin'),
  async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    if (isUsingMemoryFallback()) {
      res.status(503).json({ error: 'Attendance requires PostgreSQL' })
      return
    }
    const parsed = AttendanceAlertsQuerySchema.safeParse(req.query)
    if (!parsed.success) {
      const message = parsed.error.issues[0]?.message ?? 'Invalid query parameters'
      res.status(400).json({ error: message, details: parsed.error.format() })
      return
    }
    try {
      const result = await getAttendanceAlerts({
        viewerId: req.user!.id,
        viewerRole: req.user!.role,
        viewerScopeMode: req.user!.scope_mode ?? 'all',
        date: parsed.data.date,
        limit: parsed.data.limit,
        offset: parsed.data.offset
      })
      res.json(result)
    } catch (err) {
      if (err instanceof AttendanceServiceError) {
        res.status(err.status).json({ error: err.message })
        return
      }
      console.error(
        '[attendanceRoutes] GET /attendance/alerts error:',
        err instanceof Error ? err.message : String(err)
      )
      res.status(500).json({ error: 'Failed to load attendance alerts' })
    }
  }
)
