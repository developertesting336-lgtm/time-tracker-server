// server/src/routes/announcementRoutes.ts
// Company Announcements reader and management endpoints.

import { Request, Response, Router } from 'express'
import rateLimit, { ipKeyGenerator } from 'express-rate-limit'
import { z } from 'zod'
import { isUsingMemoryFallback } from '../db.js'
import { AuthenticatedRequest, requireAuth, requireRole } from '../middleware/auth.js'
import {
  AnnouncementServiceError,
  createAnnouncement,
  deleteAnnouncement,
  getAnnouncementDashboard,
  getAnnouncementUnreadCount,
  getManagedAnnouncementById,
  getVisibleAnnouncementById,
  listManagedAnnouncements,
  listVisibleAnnouncements,
  markAllAnnouncementsRead,
  markAnnouncementRead,
  previewAnnouncementAudience,
  updateAnnouncement
} from '../services/announcementService.js'
import {
  AnnouncementListQuerySchema,
  AnnouncementManageQuerySchema,
  CreateAnnouncementSchema,
  PreviewAnnouncementSchema,
  UpdateAnnouncementSchema
} from '../types.js'

export const announcementRouter = Router()
const UuidSchema = z.string().uuid('Invalid announcement ID')

export const announcementMutateLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hour
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req: Request): string => {
    const authReq = req as AuthenticatedRequest
    return authReq.user?.id ?? ipKeyGenerator(req.ip ?? '')
  },
  message: { error: 'Announcement rate limit exceeded (max 30 per hour)' }
})

function guardPostgres(res: Response): boolean {
  if (isUsingMemoryFallback()) {
    res.status(503).json({ error: 'Announcements require PostgreSQL' })
    return false
  }
  return true
}

function handleAnnouncementError(res: Response, label: string, err: unknown): void {
  if (err instanceof AnnouncementServiceError) {
    res.status(err.status).json({ error: err.message })
    return
  }
  console.error(
    `[announcementRoutes] ${label} error:`,
    err instanceof Error ? err.message : String(err)
  )
  res.status(500).json({ error: 'Announcement request failed' })
}

// Static reader paths BEFORE /:id
announcementRouter.get(
  '/announcements',
  requireAuth,
  async (req: AuthenticatedRequest, res: Response) => {
    if (!guardPostgres(res)) return
    const parsed = AnnouncementListQuerySchema.safeParse(req.query)
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid query' })
      return
    }
    try {
      res.json(
        await listVisibleAnnouncements({
          viewerId: req.user!.id,
          page: parsed.data.page,
          pageSize: parsed.data.pageSize,
          category: parsed.data.category,
          unreadOnly: parsed.data.unreadOnly
        })
      )
    } catch (err) {
      handleAnnouncementError(res, 'GET /announcements', err)
    }
  }
)

announcementRouter.get(
  '/announcements/unread-count',
  requireAuth,
  async (req: AuthenticatedRequest, res: Response) => {
    if (!guardPostgres(res)) return
    try {
      res.json(await getAnnouncementUnreadCount(req.user!.id))
    } catch (err) {
      handleAnnouncementError(res, 'GET /announcements/unread-count', err)
    }
  }
)

announcementRouter.get(
  '/announcements/dashboard',
  requireAuth,
  async (req: AuthenticatedRequest, res: Response) => {
    if (!guardPostgres(res)) return
    try {
      res.json(await getAnnouncementDashboard(req.user!.id))
    } catch (err) {
      handleAnnouncementError(res, 'GET /announcements/dashboard', err)
    }
  }
)

announcementRouter.post(
  '/announcements/read-all',
  requireAuth,
  async (req: AuthenticatedRequest, res: Response) => {
    if (!guardPostgres(res)) return
    try {
      res.json(await markAllAnnouncementsRead(req.user!.id))
    } catch (err) {
      handleAnnouncementError(res, 'POST /announcements/read-all', err)
    }
  }
)

// Management static paths BEFORE /:id
announcementRouter.get(
  '/announcements/manage',
  requireAuth,
  requireRole('super_admin', 'admin'),
  async (req: AuthenticatedRequest, res: Response) => {
    if (!guardPostgres(res)) return
    const parsed = AnnouncementManageQuerySchema.safeParse(req.query)
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid query' })
      return
    }
    try {
      res.json(
        await listManagedAnnouncements({
          actorId: req.user!.id,
          actorRole: req.user!.role,
          page: parsed.data.page,
          pageSize: parsed.data.pageSize,
          scope: parsed.data.scope
        })
      )
    } catch (err) {
      handleAnnouncementError(res, 'GET /announcements/manage', err)
    }
  }
)

announcementRouter.get(
  '/announcements/manage/:id',
  requireAuth,
  requireRole('super_admin', 'admin'),
  async (req: AuthenticatedRequest, res: Response) => {
    if (!guardPostgres(res)) return
    const idCheck = UuidSchema.safeParse(req.params.id)
    if (!idCheck.success) {
      res.status(400).json({ error: 'Invalid announcement ID' })
      return
    }
    try {
      res.json({
        announcement: await getManagedAnnouncementById({
          actorId: req.user!.id,
          actorRole: req.user!.role,
          announcementId: idCheck.data
        })
      })
    } catch (err) {
      handleAnnouncementError(res, 'GET /announcements/manage/:id', err)
    }
  }
)

announcementRouter.post(
  '/announcements/preview',
  requireAuth,
  requireRole('super_admin', 'admin'),
  async (req: AuthenticatedRequest, res: Response) => {
    if (!guardPostgres(res)) return
    const parsed = PreviewAnnouncementSchema.safeParse(req.body ?? {})
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid preview payload' })
      return
    }
    try {
      res.json(
        await previewAnnouncementAudience({
          actorId: req.user!.id,
          actorRole: req.user!.role,
          audienceType: parsed.data.audience_type,
          selectedUserIds: parsed.data.selected_user_ids
        })
      )
    } catch (err) {
      handleAnnouncementError(res, 'POST /announcements/preview', err)
    }
  }
)

announcementRouter.post(
  '/announcements',
  requireAuth,
  requireRole('super_admin', 'admin'),
  announcementMutateLimiter,
  async (req: AuthenticatedRequest, res: Response) => {
    if (!guardPostgres(res)) return
    const parsed = CreateAnnouncementSchema.safeParse(req.body ?? {})
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid announcement payload' })
      return
    }
    try {
      const result = await createAnnouncement({
        actorId: req.user!.id,
        actorRole: req.user!.role,
        title: parsed.data.title,
        body: parsed.data.body,
        category: parsed.data.category,
        is_pinned: parsed.data.is_pinned,
        is_important: parsed.data.is_important,
        audience_type: parsed.data.audience_type,
        selected_user_ids: parsed.data.selected_user_ids,
        publish_at: parsed.data.publish_at
      })
      res.status(201).json(result)
    } catch (err) {
      handleAnnouncementError(res, 'POST /announcements', err)
    }
  }
)

// Parameterized routes AFTER static paths
announcementRouter.get(
  '/announcements/:id',
  requireAuth,
  async (req: AuthenticatedRequest, res: Response) => {
    if (!guardPostgres(res)) return
    const idCheck = UuidSchema.safeParse(req.params.id)
    if (!idCheck.success) {
      res.status(400).json({ error: 'Invalid announcement ID' })
      return
    }
    try {
      res.json({
        announcement: await getVisibleAnnouncementById(req.user!.id, idCheck.data)
      })
    } catch (err) {
      handleAnnouncementError(res, 'GET /announcements/:id', err)
    }
  }
)

announcementRouter.post(
  '/announcements/:id/read',
  requireAuth,
  async (req: AuthenticatedRequest, res: Response) => {
    if (!guardPostgres(res)) return
    const idCheck = UuidSchema.safeParse(req.params.id)
    if (!idCheck.success) {
      res.status(400).json({ error: 'Invalid announcement ID' })
      return
    }
    try {
      res.json(await markAnnouncementRead(req.user!.id, idCheck.data))
    } catch (err) {
      handleAnnouncementError(res, 'POST /announcements/:id/read', err)
    }
  }
)

announcementRouter.patch(
  '/announcements/:id',
  requireAuth,
  requireRole('super_admin', 'admin'),
  announcementMutateLimiter,
  async (req: AuthenticatedRequest, res: Response) => {
    if (!guardPostgres(res)) return
    const idCheck = UuidSchema.safeParse(req.params.id)
    if (!idCheck.success) {
      res.status(400).json({ error: 'Invalid announcement ID' })
      return
    }
    const parsed = UpdateAnnouncementSchema.safeParse(req.body ?? {})
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid update payload' })
      return
    }
    try {
      res.json(
        await updateAnnouncement({
          actorId: req.user!.id,
          actorRole: req.user!.role,
          announcementId: idCheck.data,
          ...parsed.data
        })
      )
    } catch (err) {
      handleAnnouncementError(res, 'PATCH /announcements/:id', err)
    }
  }
)

announcementRouter.delete(
  '/announcements/:id',
  requireAuth,
  requireRole('super_admin', 'admin'),
  async (req: AuthenticatedRequest, res: Response) => {
    if (!guardPostgres(res)) return
    const idCheck = UuidSchema.safeParse(req.params.id)
    if (!idCheck.success) {
      res.status(400).json({ error: 'Invalid announcement ID' })
      return
    }
    try {
      res.json(
        await deleteAnnouncement({
          actorId: req.user!.id,
          actorRole: req.user!.role,
          announcementId: idCheck.data
        })
      )
    } catch (err) {
      handleAnnouncementError(res, 'DELETE /announcements/:id', err)
    }
  }
)
