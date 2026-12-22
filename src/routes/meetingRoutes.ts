// server/src/routes/meetingRoutes.ts
// Scheduled Meetings endpoints. Static routes (manage, :id/join, :id/cancel) registered cleanly.

import { Request, Response, Router } from 'express'
import rateLimit, { ipKeyGenerator } from 'express-rate-limit'
import { z } from 'zod'
import { isUsingMemoryFallback } from '../db.js'
import { AuthenticatedRequest, requireAuth, requireRole } from '../middleware/auth.js'
import {
  MeetingServiceError,
  cancelMeeting,
  createMeeting,
  deleteMeeting,
  getManagedMeetingById,
  getMeetingById,
  joinMeeting,
  listMeetings,
  updateMeeting
} from '../services/meetingService.js'
import {
  CreateMeetingSchema,
  MeetingListQuerySchema,
  UpdateMeetingSchema
} from '../types.js'

export const meetingRouter = Router()
const UuidSchema = z.string().uuid('Invalid meeting ID')

export const meetingJoinLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req: Request): string => {
    const authReq = req as AuthenticatedRequest
    return authReq.user?.id ?? ipKeyGenerator(req.ip ?? '')
  },
  message: { error: 'Too many join attempts, please try again shortly' }
})

function guardPostgres(res: Response): boolean {
  if (isUsingMemoryFallback()) {
    res.status(503).json({ error: 'Meetings require PostgreSQL' })
    return false
  }
  return true
}

function handleMeetingError(res: Response, label: string, err: unknown): void {
  if (err instanceof MeetingServiceError) {
    if (err.code === 'not_open_yet') {
      res.status(403).json({
        error: 'not_open_yet',
        opens_at: err.opens_at,
        server_now: err.server_now
      })
      return
    }
    if (err.code === 'meeting_ended' || err.code === 'cancelled') {
      res.status(403).json({ error: err.code })
      return
    }
    res.status(err.status).json({ error: err.message })
    return
  }
  console.error(
    `[meetingRoutes] ${label} error:`,
    err instanceof Error ? err.message : String(err)
  )
  res.status(500).json({ error: 'Meeting request failed' })
}

// Static & list routes BEFORE /:id
meetingRouter.get(
  '/meetings',
  requireAuth,
  async (req: AuthenticatedRequest, res: Response) => {
    if (!guardPostgres(res)) return
    const parsed = MeetingListQuerySchema.safeParse(req.query)
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid query' })
      return
    }
    try {
      res.json(
        await listMeetings({
          viewerId: req.user!.id,
          viewerRole: req.user!.role,
          tab: parsed.data.tab,
          page: parsed.data.page,
          pageSize: parsed.data.pageSize,
          search: parsed.data.search
        })
      )
    } catch (err) {
      handleMeetingError(res, 'GET /meetings', err)
    }
  }
)

meetingRouter.get(
  '/meetings/manage/:id',
  requireAuth,
  requireRole('super_admin', 'admin'),
  async (req: AuthenticatedRequest, res: Response) => {
    if (!guardPostgres(res)) return
    const idCheck = UuidSchema.safeParse(req.params.id)
    if (!idCheck.success) {
      res.status(400).json({ error: 'Invalid meeting ID' })
      return
    }
    try {
      res.json(
        await getManagedMeetingById({
          actorId: req.user!.id,
          actorRole: req.user!.role,
          meetingId: idCheck.data
        })
      )
    } catch (err) {
      handleMeetingError(res, 'GET /meetings/manage/:id', err)
    }
  }
)

meetingRouter.post(
  '/meetings',
  requireAuth,
  requireRole('super_admin', 'admin'),
  async (req: AuthenticatedRequest, res: Response) => {
    if (!guardPostgres(res)) return
    const parsed = CreateMeetingSchema.safeParse(req.body ?? {})
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid meeting payload' })
      return
    }
    try {
      const result = await createMeeting({
        actorId: req.user!.id,
        actorRole: req.user!.role,
        title: parsed.data.title,
        description: parsed.data.description,
        meet_link_mode: parsed.data.meet_link_mode,
        meet_url: parsed.data.meet_url,
        start_at: parsed.data.start_at,
        end_at: parsed.data.end_at,
        audience_type: parsed.data.audience_type,
        selected_user_ids: parsed.data.selected_user_ids
      })
      res.status(201).json(result)
    } catch (err) {
      handleMeetingError(res, 'POST /meetings', err)
    }
  }
)

meetingRouter.post(
  '/meetings/:id/join',
  requireAuth,
  meetingJoinLimiter,
  async (req: AuthenticatedRequest, res: Response) => {
    if (!guardPostgres(res)) return
    const idCheck = UuidSchema.safeParse(req.params.id)
    if (!idCheck.success) {
      res.status(400).json({ error: 'Invalid meeting ID' })
      return
    }
    try {
      res.json(
        await joinMeeting({
          viewerId: req.user!.id,
          viewerRole: req.user!.role,
          meetingId: idCheck.data
        })
      )
    } catch (err) {
      handleMeetingError(res, 'POST /meetings/:id/join', err)
    }
  }
)

meetingRouter.post(
  '/meetings/:id/cancel',
  requireAuth,
  requireRole('super_admin', 'admin'),
  async (req: AuthenticatedRequest, res: Response) => {
    if (!guardPostgres(res)) return
    const idCheck = UuidSchema.safeParse(req.params.id)
    if (!idCheck.success) {
      res.status(400).json({ error: 'Invalid meeting ID' })
      return
    }
    try {
      res.json(
        await cancelMeeting({
          meetingId: idCheck.data,
          actorId: req.user!.id,
          actorRole: req.user!.role
        })
      )
    } catch (err) {
      handleMeetingError(res, 'POST /meetings/:id/cancel', err)
    }
  }
)

meetingRouter.get(
  '/meetings/:id',
  requireAuth,
  async (req: AuthenticatedRequest, res: Response) => {
    if (!guardPostgres(res)) return
    const idCheck = UuidSchema.safeParse(req.params.id)
    if (!idCheck.success) {
      res.status(400).json({ error: 'Invalid meeting ID' })
      return
    }
    try {
      res.json(
        await getMeetingById({
          viewerId: req.user!.id,
          viewerRole: req.user!.role,
          meetingId: idCheck.data
        })
      )
    } catch (err) {
      handleMeetingError(res, 'GET /meetings/:id', err)
    }
  }
)

meetingRouter.patch(
  '/meetings/:id',
  requireAuth,
  requireRole('super_admin', 'admin'),
  async (req: AuthenticatedRequest, res: Response) => {
    if (!guardPostgres(res)) return
    const idCheck = UuidSchema.safeParse(req.params.id)
    if (!idCheck.success) {
      res.status(400).json({ error: 'Invalid meeting ID' })
      return
    }
    const parsed = UpdateMeetingSchema.safeParse(req.body ?? {})
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid meeting update' })
      return
    }
    try {
      res.json(
        await updateMeeting({
          meetingId: idCheck.data,
          actorId: req.user!.id,
          actorRole: req.user!.role,
          title: parsed.data.title,
          description: parsed.data.description,
          meet_link_mode: parsed.data.meet_link_mode,
          meet_url: parsed.data.meet_url,
          start_at: parsed.data.start_at,
          end_at: parsed.data.end_at
        })
      )
    } catch (err) {
      handleMeetingError(res, 'PATCH /meetings/:id', err)
    }
  }
)

meetingRouter.delete(
  '/meetings/:id',
  requireAuth,
  requireRole('super_admin', 'admin'),
  async (req: AuthenticatedRequest, res: Response) => {
    if (!guardPostgres(res)) return
    const idCheck = UuidSchema.safeParse(req.params.id)
    if (!idCheck.success) {
      res.status(400).json({ error: 'Invalid meeting ID' })
      return
    }
    try {
      res.json(
        await deleteMeeting({
          meetingId: idCheck.data,
          actorId: req.user!.id,
          actorRole: req.user!.role
        })
      )
    } catch (err) {
      handleMeetingError(res, 'DELETE /meetings/:id', err)
    }
  }
)
