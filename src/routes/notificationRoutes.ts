// server/src/routes/notificationRoutes.ts
// Notification inbox, read/read-all, recipients picker, and admin broadcast endpoints.

import { Request, Response, Router } from 'express'
import rateLimit, { ipKeyGenerator } from 'express-rate-limit'
import { z } from 'zod'
import { isUsingMemoryFallback } from '../db.js'
import { AuthenticatedRequest, requireAuth, requireRole } from '../middleware/auth.js'
import {
  NotificationServiceError,
  type NotificationUserRole,
  getUnreadCount,
  listNotificationRecipients,
  listNotifications,
  markAllNotificationsRead,
  markNotificationRead,
  previewSendNotification,
  sendNotification
} from '../services/notificationService.js'
import {
  NotificationListQuerySchema,
  NotificationRecipientsQuerySchema,
  SendNotificationSchema
} from '../types.js'

export const notificationRouter = Router()
const UuidSchema = z.string().uuid('Invalid notification ID')

export const sendNotificationLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hour
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req: Request): string => {
    const authReq = req as AuthenticatedRequest
    return authReq.user?.id ?? ipKeyGenerator(req.ip ?? '')
  },
  message: { error: 'Notification send rate limit exceeded (max 10 per hour)' }
})

function guardPostgres(res: Response): boolean {
  if (isUsingMemoryFallback()) {
    res.status(503).json({ error: 'Notifications require PostgreSQL' })
    return false
  }
  return true
}

function handleNotificationError(res: Response, label: string, err: unknown): void {
  if (err instanceof NotificationServiceError) {
    res.status(err.status).json({ error: err.message })
    return
  }
  console.error(`[notificationRoutes] ${label} error:`, err instanceof Error ? err.message : String(err))
  res.status(500).json({ error: 'Notification request failed' })
}

notificationRouter.get(
  '/notifications',
  requireAuth,
  async (req: AuthenticatedRequest, res: Response) => {
    if (!guardPostgres(res)) return
    const parsed = NotificationListQuerySchema.safeParse(req.query)
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid query' })
      return
    }
    try {
      res.json(
        await listNotifications({
          userId: req.user!.id,
          limit: parsed.data.limit,
          cursor: parsed.data.cursor,
          unreadOnly: parsed.data.unread_only,
          search: parsed.data.search
        })
      )
    } catch (err) {
      handleNotificationError(res, 'GET /notifications', err)
    }
  }
)

notificationRouter.get(
  '/notifications/unread-count',
  requireAuth,
  async (req: AuthenticatedRequest, res: Response) => {
    if (!guardPostgres(res)) return
    try {
      res.json(await getUnreadCount(req.user!.id))
    } catch (err) {
      handleNotificationError(res, 'GET /notifications/unread-count', err)
    }
  }
)

notificationRouter.post(
  '/notifications/read-all',
  requireAuth,
  async (req: AuthenticatedRequest, res: Response) => {
    if (!guardPostgres(res)) return
    try {
      res.json(await markAllNotificationsRead(req.user!.id))
    } catch (err) {
      handleNotificationError(res, 'POST /notifications/read-all', err)
    }
  }
)

notificationRouter.post(
  '/notifications/:id/read',
  requireAuth,
  async (req: AuthenticatedRequest, res: Response) => {
    if (!guardPostgres(res)) return
    const idCheck = UuidSchema.safeParse(req.params.id)
    if (!idCheck.success) {
      res.status(400).json({ error: 'Invalid notification ID' })
      return
    }
    try {
      res.json(
        await markNotificationRead({
          userId: req.user!.id,
          notificationId: idCheck.data
        })
      )
    } catch (err) {
      handleNotificationError(res, 'POST /notifications/:id/read', err)
    }
  }
)

notificationRouter.get(
  '/notifications/recipients',
  requireAuth,
  requireRole('super_admin', 'admin'),
  async (req: AuthenticatedRequest, res: Response) => {
    if (!guardPostgres(res)) return
    const parsed = NotificationRecipientsQuerySchema.safeParse(req.query)
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid query' })
      return
    }
    try {
      res.json(
        await listNotificationRecipients({
          search: parsed.data.search,
          limit: parsed.data.limit,
          cursor: parsed.data.cursor
        })
      )
    } catch (err) {
      handleNotificationError(res, 'GET /notifications/recipients', err)
    }
  }
)

notificationRouter.post(
  '/notifications/send/preview',
  requireAuth,
  requireRole('super_admin', 'admin'),
  async (req: AuthenticatedRequest, res: Response) => {
    if (!guardPostgres(res)) return
    const parsed = SendNotificationSchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid notification payload' })
      return
    }
    try {
      res.json(
        await previewSendNotification({
          senderId: req.user!.id,
          senderRole: req.user!.role as NotificationUserRole,
          audience: parsed.data.audience,
          userIds: parsed.data.user_ids
        })
      )
    } catch (err) {
      handleNotificationError(res, 'POST /notifications/send/preview', err)
    }
  }
)

notificationRouter.post(
  '/notifications/send',
  requireAuth,
  requireRole('super_admin', 'admin'),
  sendNotificationLimiter,
  async (req: AuthenticatedRequest, res: Response) => {
    if (!guardPostgres(res)) return
    const parsed = SendNotificationSchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid notification payload' })
      return
    }
    try {
      res.status(201).json(
        await sendNotification({
          senderId: req.user!.id,
          senderName: req.user!.name,
          senderRole: req.user!.role as NotificationUserRole,
          title: parsed.data.title,
          message: parsed.data.message,
          link: parsed.data.link ?? null,
          audience: parsed.data.audience,
          type: parsed.data.type,
          userIds: parsed.data.user_ids
        })
      )
    } catch (err) {
      handleNotificationError(res, 'POST /notifications/send', err)
    }
  }
)
