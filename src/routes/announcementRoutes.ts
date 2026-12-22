// server/src/routes/announcementRoutes.ts
// Slimmed Company Announcements reader and management endpoints (with multer memory attachments).

import { NextFunction, Request, Response, Router } from 'express'
import rateLimit, { ipKeyGenerator } from 'express-rate-limit'
import multer from 'multer'
import { z } from 'zod'
import {
  getAnnouncementAttachmentMaxBytes,
  getAnnouncementAttachmentMaxCount
} from '../config.js'
import { isUsingMemoryFallback } from '../db.js'
import { AuthenticatedRequest, requireAuth, requireRole } from '../middleware/auth.js'
import {
  AnnouncementServiceError,
  type AttachmentUploadInput,
  createAnnouncement,
  deleteAnnouncement,
  getAnnouncementAttachmentSignedUrl,
  getAnnouncementDashboard,
  getAnnouncementUnreadCount,
  getManagedAnnouncementById,
  getVisibleAnnouncementById,
  listManagedAnnouncements,
  listVisibleAnnouncements,
  markAllAnnouncementsRead,
  markAnnouncementRead,
  updateAnnouncement
} from '../services/announcementService.js'
import {
  AnnouncementListQuerySchema,
  AnnouncementManageQuerySchema,
  CreateAnnouncementSchema,
  UpdateAnnouncementSchema
} from '../types.js'

export const announcementRouter = Router()
const UuidSchema = z.string().uuid('Invalid announcement ID')
const AttachmentUuidSchema = z.string().uuid('Invalid attachment ID')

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

function uploadAttachmentsMiddleware(
  req: Request,
  res: Response,
  next: NextFunction
): void {
  if (!req.is('multipart/form-data')) {
    next()
    return
  }
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: {
      fileSize: getAnnouncementAttachmentMaxBytes(),
      files: getAnnouncementAttachmentMaxCount()
    }
  }).array('attachments', getAnnouncementAttachmentMaxCount())

  upload(req, res, (err: unknown) => {
    if (!err) {
      next()
      return
    }
    if (err instanceof multer.MulterError) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        res.status(400).json({ error: 'Attachment exceeds maximum size of 5 MB' })
        return
      }
      if (err.code === 'LIMIT_FILE_COUNT' || err.code === 'LIMIT_UNEXPECTED_FILE') {
        res.status(400).json({ error: 'Maximum 3 attachments allowed per announcement' })
        return
      }
      res.status(400).json({ error: err.message })
      return
    }
    res.status(400).json({ error: 'Invalid file upload payload' })
  })
}

function normalizeMultipartBody(body: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...body }
  for (const key of ['keep_attachment_ids', 'selected_user_ids'] as const) {
    if (typeof out[key] === 'string') {
      const raw = (out[key] as string).trim()
      if (raw.startsWith('[')) {
        try {
          out[key] = JSON.parse(raw) as unknown
        } catch {
          // leave as-is so Zod rejects cleanly
        }
      } else if (raw === '') {
        out[key] = []
      } else {
        out[key] = [raw]
      }
    }
  }
  return out
}

function extractUploadedFiles(req: Request): AttachmentUploadInput[] {
  const files = (req as Request & { files?: Express.Multer.File[] }).files
  if (!Array.isArray(files)) return []
  return files.map((f) => ({
    buffer: f.buffer,
    originalname: f.originalname
  }))
}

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
          unreadOnly: parsed.data.unreadOnly,
          search: parsed.data.search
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
  '/announcements',
  requireAuth,
  requireRole('super_admin', 'admin'),
  announcementMutateLimiter,
  uploadAttachmentsMiddleware,
  async (req: AuthenticatedRequest, res: Response) => {
    if (!guardPostgres(res)) return
    const rawBody = normalizeMultipartBody((req.body ?? {}) as Record<string, unknown>)
    const parsed = CreateAnnouncementSchema.safeParse(rawBody)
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
        audience_type: parsed.data.audience_type,
        selected_user_ids: parsed.data.selected_user_ids,
        files: extractUploadedFiles(req)
      })
      res.status(201).json(result)
    } catch (err) {
      handleAnnouncementError(res, 'POST /announcements', err)
    }
  }
)

// Parameterized routes AFTER static paths
announcementRouter.get(
  '/announcements/:id/attachments/:attachmentId/url',
  requireAuth,
  async (req: AuthenticatedRequest, res: Response) => {
    if (!guardPostgres(res)) return
    const idCheck = UuidSchema.safeParse(req.params.id)
    const attCheck = AttachmentUuidSchema.safeParse(req.params.attachmentId)
    if (!idCheck.success || !attCheck.success) {
      res.status(400).json({ error: 'Invalid announcement or attachment ID' })
      return
    }
    try {
      res.json(
        await getAnnouncementAttachmentSignedUrl({
          viewerId: req.user!.id,
          announcementId: idCheck.data,
          attachmentId: attCheck.data
        })
      )
    } catch (err) {
      handleAnnouncementError(res, 'GET /announcements/:id/attachments/:attachmentId/url', err)
    }
  }
)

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
        announcement: await getVisibleAnnouncementById({
          viewerId: req.user!.id,
          announcementId: idCheck.data
        })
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
      res.json(
        await markAnnouncementRead({
          viewerId: req.user!.id,
          announcementId: idCheck.data
        })
      )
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
  uploadAttachmentsMiddleware,
  async (req: AuthenticatedRequest, res: Response) => {
    if (!guardPostgres(res)) return
    const idCheck = UuidSchema.safeParse(req.params.id)
    if (!idCheck.success) {
      res.status(400).json({ error: 'Invalid announcement ID' })
      return
    }
    const rawBody = normalizeMultipartBody((req.body ?? {}) as Record<string, unknown>)
    const parsed = UpdateAnnouncementSchema.safeParse(rawBody)
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid announcement update' })
      return
    }
    try {
      const result = await updateAnnouncement({
        announcementId: idCheck.data,
        actorId: req.user!.id,
        actorRole: req.user!.role,
        title: parsed.data.title,
        body: parsed.data.body,
        keep_attachment_ids: parsed.data.keep_attachment_ids,
        files: extractUploadedFiles(req)
      })
      res.json(result)
    } catch (err) {
      handleAnnouncementError(res, 'PATCH /announcements/:id', err)
    }
  }
)

announcementRouter.delete(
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
    try {
      res.json(
        await deleteAnnouncement({
          announcementId: idCheck.data,
          actorId: req.user!.id,
          actorRole: req.user!.role
        })
      )
    } catch (err) {
      handleAnnouncementError(res, 'DELETE /announcements/:id', err)
    }
  }
)
