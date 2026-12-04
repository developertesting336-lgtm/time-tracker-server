// server/src/routes/screenshotsRoutes.ts
// Screenshot settings, consent, upload, viewing, signed URL, and delete endpoints.

import express, { NextFunction, Request, Response, Router } from 'express'
import { getUserById, isUsingMemoryFallback } from '../db.js'
import { getScreenshotMaxBytes, getScreenshotMaxPerUser, getScreenshotSignedUrlTtlSeconds } from '../config.js'
import { AuthenticatedRequest, isAdminLike, requireAuth, requireRole } from '../middleware/auth.js'
import {
  CreateScreenshotRequestSchema,
  ListScreenshotsQuerySchema,
  UpdateScreenshotSettingsSchema,
  UuidSchema
} from '../types.js'
import { parseUtcDateRange } from '../services/reportsService.js'
import {
  buildScreenshotDownloadFilename,
  bulkDeleteScreenshots,
  canViewScreenshot,
  createOrReuseScreenshotRequest,
  deleteScreenshotRow,
  deleteUserScreenshots,
  expireScreenshotRequestById,
  getPendingScreenshotRequestsForUser,
  getScreenshotById,
  getScreenshotRequestById,
  getTimeEntryForScreenshot,
  getUserScreenshotSettings,
  insertScreenshotWithCapAndUpload,
  listAllScreenshotsForUser,
  listScreenshots,
  logScreenshotAccess,
  recordUserScreenshotConsent,
  upsertAdminScreenshotSettings
} from '../services/screenshotsService.js'
import {
  buildScreenshotStoragePath,
  getScreenshotStorage
} from '../services/screenshotStorage.js'

export const screenshotsRouter = Router()

screenshotsRouter.get(
  '/screenshots/settings',
  requireAuth,
  async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    if (isUsingMemoryFallback()) {
      res.status(503).json({ error: 'Screenshots require PostgreSQL' })
      return
    }
    if (!req.user) {
      res.status(401).json({ error: 'User authentication required' })
      return
    }
    try {
      const settings = await getUserScreenshotSettings(req.user.id)
      res.json(settings)
    } catch (err) {
      console.error(
        '[screenshotsRoutes] GET /screenshots/settings error:',
        err instanceof Error ? err.message : String(err)
      )
      res.status(500).json({ error: 'Failed to retrieve screenshot settings' })
    }
  }
)

screenshotsRouter.post(
  '/screenshots/consent',
  requireAuth,
  async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    if (isUsingMemoryFallback()) {
      res.status(503).json({ error: 'Screenshots require PostgreSQL' })
      return
    }
    if (!req.user) {
      res.status(401).json({ error: 'User authentication required' })
      return
    }
    try {
      const result = await recordUserScreenshotConsent(req.user.id)
      res.json(result)
    } catch (err) {
      console.error(
        '[screenshotsRoutes] POST /screenshots/consent error:',
        err instanceof Error ? err.message : String(err)
      )
      res.status(500).json({ error: 'Failed to record consent' })
    }
  }
)

screenshotsRouter.put(
  '/admin/users/:id/screenshot-settings',
  requireAuth,
  requireRole('admin'),
  async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    if (isUsingMemoryFallback()) {
      res.status(503).json({ error: 'Screenshots require PostgreSQL' })
      return
    }

    const idResult = UuidSchema.safeParse(req.params.id)
    if (!idResult.success) {
      res.status(400).json({ error: 'Invalid user ID' })
      return
    }

    const parseResult = UpdateScreenshotSettingsSchema.safeParse(req.body)
    if (!parseResult.success) {
      res.status(400).json({
        error: 'Invalid screenshot settings payload',
        details: parseResult.error.format()
      })
      return
    }

    try {
      const targetUser = await getUserById(idResult.data)
      if (!targetUser) {
        res.status(404).json({ error: 'User not found' })
        return
      }
      if (req.user!.role !== 'super_admin' && targetUser.role === 'super_admin') {
        res.status(403).json({ error: 'Forbidden' })
        return
      }

      const settings = await upsertAdminScreenshotSettings({
        targetUserId: idResult.data,
        enabled: parseResult.data.enabled,
        intervalMinutes: parseResult.data.interval_minutes,
        updatedBy: req.user!.id
      })

      console.log(
        `[screenshots] Admin ${req.user!.id} updated screenshot settings for user ${idResult.data}: enabled=${settings.enabled}, interval_minutes=${settings.interval_minutes}`
      )

      res.json({ settings })
    } catch (err) {
      console.error(
        '[screenshotsRoutes] PUT /admin/users/:id/screenshot-settings error:',
        err instanceof Error ? err.message : String(err)
      )
      res.status(500).json({ error: 'Failed to update screenshot settings' })
    }
  }
)

screenshotsRouter.post(
  '/screenshots/requests',
  requireAuth,
  requireRole('admin', 'manager'),
  async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    if (isUsingMemoryFallback()) {
      res.status(503).json({ error: 'Screenshots require PostgreSQL' })
      return
    }
    if (!req.user) {
      res.status(401).json({ error: 'User authentication required' })
      return
    }

    const parsed = CreateScreenshotRequestSchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid screenshot payload', details: parsed.error.format() })
      return
    }

    const targetUserId = parsed.data.user_id
    try {
      const targetUser = await getUserById(targetUserId)
      if (!targetUser) {
        res.status(404).json({ error: 'User not found' })
        return
      }

      const allowed = await canViewScreenshot(req.user.id, req.user.role, targetUserId)
      if (!allowed) {
        res.status(403).json({ error: 'Forbidden' })
        return
      }

      const settings = await getUserScreenshotSettings(targetUserId)
      if (!settings.enabled) {
        res.status(403).json({ error: 'disabled', message: 'Screenshots are disabled for this user' })
        return
      }
      if (!settings.consent_accepted) {
        res.status(403).json({
          error: 'consent_required',
          message: 'Screenshot consent is required for the current version'
        })
        return
      }
      if (settings.stored_count >= settings.max_per_user) {
        res.status(409).json({
          code: 'LIMIT_REACHED',
          count: settings.stored_count,
          max: settings.max_per_user,
          message: `Screenshot limit reached (${settings.stored_count}/${settings.max_per_user})`
        })
        return
      }

      const { request, created } = await createOrReuseScreenshotRequest({
        userId: targetUserId,
        requestedBy: req.user.id
      })
      await logScreenshotAccess(null, req.user.id, 'request', request.id)

      console.log(
        `[screenshots] Capture command ${created ? 'created' : 'reused'}: requestId=${request.id} targetUserId=${targetUserId} requestedBy=${req.user.id} status=${request.status}`
      )

      res.status(created ? 201 : 200).json({
        request,
        ...(created ? {} : { deduplicated: true })
      })
    } catch (err) {
      console.error(
        '[screenshotsRoutes] POST /screenshots/requests error:',
        err instanceof Error ? err.message : String(err)
      )
      res.status(500).json({ error: 'Failed to trigger screenshot capture' })
    }
  }
)

screenshotsRouter.get(
  '/screenshots/requests/pending',
  requireAuth,
  async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    if (isUsingMemoryFallback()) {
      res.status(503).json({ error: 'Screenshots require PostgreSQL' })
      return
    }
    if (!req.user) {
      res.status(401).json({ error: 'User authentication required' })
      return
    }

    try {
      const requests = await getPendingScreenshotRequestsForUser(req.user.id)
      if (requests.length > 0) {
        console.log(
          `[screenshots] Delivering ${requests.length} pending command(s) to desktopUserId=${req.user.id} requestIds=${requests.map((r) => r.id).join(',')}`
        )
      }
      res.json({ requests })
    } catch (err) {
      console.error(
        '[screenshotsRoutes] GET /screenshots/requests/pending error:',
        err instanceof Error ? err.message : String(err)
      )
      res.status(500).json({ error: 'Failed to retrieve pending screenshot commands' })
    }
  }
)

screenshotsRouter.get(
  '/screenshots/requests/:id',
  requireAuth,
  async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    if (isUsingMemoryFallback()) {
      res.status(503).json({ error: 'Screenshots require PostgreSQL' })
      return
    }
    if (!req.user) {
      res.status(401).json({ error: 'User authentication required' })
      return
    }

    const idResult = UuidSchema.safeParse(req.params.id)
    if (!idResult.success) {
      res.status(400).json({ error: 'Invalid request ID' })
      return
    }

    try {
      const request = await getScreenshotRequestById(idResult.data)
      if (!request) {
        res.status(404).json({ error: 'Screenshot command not found' })
        return
      }

      const isRequester = request.requested_by === req.user.id
      const isPrivilegedViewer =
        (isAdminLike(req.user.role) || req.user.role === 'manager') &&
        (await canViewScreenshot(req.user.id, req.user.role, request.user_id))

      if (!isRequester && !isPrivilegedViewer) {
        res.status(403).json({ error: 'Forbidden' })
        return
      }

      res.json({ request })
    } catch (err) {
      console.error(
        '[screenshotsRoutes] GET /screenshots/requests/:id error:',
        err instanceof Error ? err.message : String(err)
      )
      res.status(500).json({ error: 'Failed to retrieve screenshot status' })
    }
  }
)

screenshotsRouter.post(
  '/screenshots/requests/:id/expire',
  requireAuth,
  async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    if (isUsingMemoryFallback()) {
      res.status(503).json({ error: 'Screenshots require PostgreSQL' })
      return
    }
    if (!req.user) {
      res.status(401).json({ error: 'User authentication required' })
      return
    }

    const idResult = UuidSchema.safeParse(req.params.id)
    if (!idResult.success) {
      res.status(400).json({ error: 'Invalid request ID' })
      return
    }

    try {
      const existing = await getScreenshotRequestById(idResult.data)
      if (!existing) {
        res.status(404).json({ error: 'Screenshot command not found' })
        return
      }

      const isRequester = existing.requested_by === req.user.id
      const isPrivilegedViewer =
        (isAdminLike(req.user.role) || req.user.role === 'manager') &&
        (await canViewScreenshot(req.user.id, req.user.role, existing.user_id))

      if (!isRequester && !isPrivilegedViewer) {
        res.status(403).json({ error: 'Forbidden' })
        return
      }

      const updated = await expireScreenshotRequestById(idResult.data)
      console.log(
        `[screenshots] Capture command expired by client timeout: requestId=${idResult.data} targetUserId=${existing.user_id} requestedBy=${req.user.id} finalStatus=${updated?.status ?? 'unknown'}`
      )
      res.json({ request: updated })
    } catch (err) {
      console.error(
        '[screenshotsRoutes] POST /screenshots/requests/:id/expire error:',
        err instanceof Error ? err.message : String(err)
      )
      res.status(500).json({ error: 'Failed to expire screenshot command' })
    }
  }
)

function readMetaParam(req: Request, queryKey: string, headerKey: string): string | undefined {
  const q = req.query[queryKey]
  if (typeof q === 'string' && q.trim().length > 0) return q.trim()
  const h = req.headers[headerKey]
  if (typeof h === 'string' && h.trim().length > 0) return h.trim()
  return undefined
}

function isJpegBuffer(buf: Buffer): boolean {
  return buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff
}

screenshotsRouter.post(
  '/screenshots/:id',
  requireAuth,
  (req: Request, res: Response, next: NextFunction) => {
    const parser = express.raw({ type: 'image/jpeg', limit: getScreenshotMaxBytes() })
    parser(req, res, (err: any) => {
      if (err) {
        if (err.type === 'entity.too.large' || err.status === 413) {
          res.status(413).json({
            error: 'too_large',
            message: `Screenshot exceeds maximum allowed size of ${getScreenshotMaxBytes()} bytes`
          })
          return
        }
        res.status(400).json({ error: 'invalid_image', message: 'Invalid image request body' })
        return
      }
      next()
    })
  },
  async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    if (isUsingMemoryFallback()) {
      res.status(503).json({ error: 'Screenshots require PostgreSQL' })
      return
    }
    if (!req.user) {
      res.status(401).json({ error: 'User authentication required' })
      return
    }

    const idResult = UuidSchema.safeParse(req.params.id)
    if (!idResult.success) {
      res.status(400).json({ error: 'Invalid screenshot ID' })
      return
    }
    const screenshotId = idResult.data

    try {
      // 1. Settings & consent check
      const settings = await getUserScreenshotSettings(req.user.id)
      if (!settings.enabled) {
        res.status(403).json({ error: 'disabled', message: 'Screenshots are disabled for this user' })
        return
      }
      if (!settings.consent_accepted) {
        res.status(403).json({
          error: 'consent_required',
          message: 'Screenshot consent is required for the current version'
        })
        return
      }

      // 2. Idempotency check before touching storage
      const existing = await getScreenshotById(screenshotId)
      if (existing) {
        if (existing.user_id !== req.user.id) {
          res.status(403).json({ error: 'Screenshot ID belongs to another user' })
          return
        }
        res.status(200).json({ screenshot: existing, deduplicated: true })
        return
      }

      // 3. Validate JPEG body & size
      if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
        res.status(400).json({
          error: 'invalid_image',
          message: 'Request body must be image/jpeg'
        })
        return
      }
      const maxBytes = getScreenshotMaxBytes()
      if (req.body.length > maxBytes) {
        res.status(413).json({
          error: 'too_large',
          message: `Screenshot exceeds maximum allowed size of ${maxBytes} bytes`
        })
        return
      }
      if (!isJpegBuffer(req.body)) {
        res.status(400).json({
          error: 'invalid_image',
          message: 'Invalid JPEG signature'
        })
        return
      }

      // 4. Validate metadata (entry_id, captured_at, width, height)
      const rawEntryId = readMetaParam(req, 'entry_id', 'x-entry-id')
      const entryIdResult = UuidSchema.safeParse(rawEntryId)
      if (!entryIdResult.success) {
        res.status(400).json({ error: 'Valid entry_id is required' })
        return
      }
      const entryId = entryIdResult.data

      const rawCapturedAt = readMetaParam(req, 'captured_at', 'x-captured-at')
      const capturedAt = rawCapturedAt ? new Date(rawCapturedAt) : new Date(NaN)
      if (Number.isNaN(capturedAt.getTime())) {
        res.status(400).json({ error: 'Valid ISO captured_at is required' })
        return
      }

      const rawWidth = readMetaParam(req, 'width', 'x-width')
      const rawHeight = readMetaParam(req, 'height', 'x-height')
      const width = rawWidth !== undefined ? parseInt(rawWidth, 10) : null
      const height = rawHeight !== undefined ? parseInt(rawHeight, 10) : null
      if (
        (width !== null && (!Number.isInteger(width) || width <= 0)) ||
        (height !== null && (!Number.isInteger(height) || height <= 0))
      ) {
        res.status(400).json({ error: 'width and height must be positive integers' })
        return
      }

      const rawRequestId = readMetaParam(req, 'request_id', 'x-request-id')
      let requestId: string | null = null
      if (rawRequestId !== undefined) {
        const reqIdResult = UuidSchema.safeParse(rawRequestId)
        if (!reqIdResult.success) {
          res.status(400).json({ error: 'Invalid request_id' })
          return
        }
        const shotRequest = await getScreenshotRequestById(reqIdResult.data)
        if (!shotRequest) {
          res.status(404).json({ error: 'Screenshot request not found' })
          return
        }
        if (shotRequest.user_id !== req.user.id) {
          res.status(403).json({ error: 'Screenshot request belongs to another user' })
          return
        }
        requestId = reqIdResult.data
      }

      // 5. Validate parent entry ownership, open status, and captured_at window
      const entry = await getTimeEntryForScreenshot(entryId)
      if (!entry) {
        res.status(404).json({ error: 'Time entry not found' })
        return
      }
      if (entry.user_id !== req.user.id) {
        res.status(403).json({ error: 'Time entry belongs to another user' })
        return
      }
      if (entry.status !== 'running' && entry.status !== 'paused') {
        res.status(409).json({
          error: 'entry_not_open',
          message: 'Screenshots can only be uploaded for running or paused entries'
        })
        return
      }

      const nowMs = Date.now()
      const capMs = capturedAt.getTime()
      const startMs = new Date(entry.started_at).getTime()
      if (capMs > nowMs + 60_000 || capMs < startMs - 60_000) {
        res.status(400).json({
          error: 'invalid_captured_at',
          message: 'captured_at must be within the active entry window and not in the future'
        })
        return
      }

      // 6. Enforce per-user cap under advisory lock, upload to storage, and persist row
      const storagePath = buildScreenshotStoragePath(req.user.id, capturedAt, screenshotId)
      const outcome = await insertScreenshotWithCapAndUpload({
        id: screenshotId,
        entryId,
        userId: req.user.id,
        capturedAt,
        storagePath,
        sizeBytes: req.body.length,
        width,
        height,
        imageBuffer: req.body,
        requestId
      })

      if (outcome.status === 'forbidden_existing') {
        res.status(403).json({ error: 'Screenshot ID belongs to another user' })
        return
      }
      if (outcome.status === 'request_expired') {
        res.status(409).json({
          error: 'request_expired',
          message: 'Screenshot command has expired and can no longer be fulfilled'
        })
        return
      }
      if (outcome.status === 'deduplicated') {
        console.log(
          `[screenshots] Upload deduplicated: screenshotId=${outcome.row.id} userId=${req.user.id} requestId=${requestId ?? 'none'} finalStatus=deduplicated`
        )
        res.status(200).json({ screenshot: outcome.row, deduplicated: true })
        return
      }
      if (outcome.status === 'limit_reached') {
        console.warn(
          `[screenshots] Upload rejected (limit reached): userId=${req.user.id} requestId=${requestId ?? 'none'} count=${outcome.count}/${outcome.max} finalStatus=limit_reached`
        )
        res.status(409).json({
          code: 'LIMIT_REACHED',
          count: outcome.count,
          max: outcome.max,
          message: `Screenshot limit reached (${outcome.count}/${outcome.max})`
        })
        return
      }

      console.log(
        `[screenshots] Upload completed: screenshotId=${outcome.row.id} userId=${req.user.id} entryId=${entryId} requestId=${requestId ?? 'none'} finalStatus=completed`
      )
      res.status(201).json({ screenshot: outcome.row })
    } catch (err) {
      console.error(
        '[screenshotsRoutes] POST /screenshots/:id error:',
        err instanceof Error ? err.message : String(err)
      )
      res.status(500).json({ error: 'Failed to upload screenshot' })
    }
  }
)

screenshotsRouter.get(
  '/screenshots',
  requireAuth,
  async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    if (isUsingMemoryFallback()) {
      res.status(503).json({ error: 'Screenshots require PostgreSQL' })
      return
    }
    if (!req.user) {
      res.status(401).json({ error: 'User authentication required' })
      return
    }

    const parsed = ListScreenshotsQuerySchema.safeParse(req.query)
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid query parameters', details: parsed.error.format() })
      return
    }

    const range = parseUtcDateRange(parsed.data.from, parsed.data.to)
    if (!range.ok) {
      res.status(400).json({ error: range.error })
      return
    }

    try {
      const result = await listScreenshots({
        viewerId: req.user.id,
        viewerRole: req.user.role,
        entryId: parsed.data.entry_id,
        userId: parsed.data.user_id,
        from: range.from,
        to: range.to,
        limit: parsed.data.limit,
        offset: parsed.data.offset
      })
      res.json({
        ...result,
        max_per_user: getScreenshotMaxPerUser()
      })
    } catch (err) {
      console.error(
        '[screenshotsRoutes] GET /screenshots error:',
        err instanceof Error ? err.message : String(err)
      )
      res.status(500).json({ error: 'Failed to list screenshots' })
    }
  }
)

screenshotsRouter.get(
  '/screenshots/download-all',
  requireAuth,
  async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    if (isUsingMemoryFallback()) {
      res.status(503).json({ error: 'Screenshots require PostgreSQL' })
      return
    }
    if (!req.user) {
      res.status(401).json({ error: 'User authentication required' })
      return
    }

    const userIdResult = UuidSchema.safeParse(req.query.user_id)
    if (!userIdResult.success) {
      res.status(400).json({ error: 'Valid user_id query parameter is required' })
      return
    }
    const targetUserId = userIdResult.data

    try {
      const allowed = await canViewScreenshot(req.user.id, req.user.role, targetUserId)
      if (!allowed) {
        res.status(403).json({ error: 'Forbidden' })
        return
      }

      const targetUser = await getUserById(targetUserId)
      if (!targetUser) {
        res.status(404).json({ error: 'User not found' })
        return
      }

      const rows = await listAllScreenshotsForUser(targetUserId)
      const ttl = getScreenshotSignedUrlTtlSeconds()
      const storage = getScreenshotStorage()
      const seenNames = new Map<string, number>()

      const items = await Promise.all(
        rows.map(async (shot) => {
          const capturedAt = new Date(shot.captured_at)
          const baseName = buildScreenshotDownloadFilename(
            targetUser.email || targetUser.name,
            capturedAt
          )
          const seenCount = (seenNames.get(baseName) ?? 0) + 1
          seenNames.set(baseName, seenCount)
          const filename =
            seenCount > 1
              ? buildScreenshotDownloadFilename(
                  targetUser.email || targetUser.name,
                  capturedAt,
                  String(seenCount)
                )
              : baseName

          const signedUrl = await storage.createSignedUrl(shot.storage_path, ttl, filename)
          return {
            id: shot.id,
            captured_at: shot.captured_at,
            filename,
            signed_url: signedUrl
          }
        })
      )

      await logScreenshotAccess(null, req.user.id, 'download_all')
      res.json({ user_id: targetUserId, expires_in_seconds: ttl, items })
    } catch (err) {
      console.error(
        '[screenshotsRoutes] GET /screenshots/download-all error:',
        err instanceof Error ? err.message : String(err)
      )
      res.status(500).json({ error: 'Failed to prepare screenshot downloads' })
    }
  }
)

screenshotsRouter.get(
  '/screenshots/:id/download',
  requireAuth,
  async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    if (isUsingMemoryFallback()) {
      res.status(503).json({ error: 'Screenshots require PostgreSQL' })
      return
    }
    if (!req.user) {
      res.status(401).json({ error: 'User authentication required' })
      return
    }

    const idResult = UuidSchema.safeParse(req.params.id)
    if (!idResult.success) {
      res.status(400).json({ error: 'Invalid screenshot ID' })
      return
    }

    try {
      const screenshot = await getScreenshotById(idResult.data)
      if (!screenshot) {
        res.status(404).json({ error: 'Screenshot not found' })
        return
      }

      const allowed = await canViewScreenshot(req.user.id, req.user.role, screenshot.user_id)
      if (!allowed) {
        res.status(403).json({ error: 'Forbidden' })
        return
      }

      const owner = await getUserById(screenshot.user_id)
      const filename = buildScreenshotDownloadFilename(
        owner?.email || owner?.name,
        new Date(screenshot.captured_at)
      )
      const ttl = getScreenshotSignedUrlTtlSeconds()
      const url = await getScreenshotStorage().createSignedUrl(screenshot.storage_path, ttl, filename)
      await logScreenshotAccess(screenshot.id, req.user.id, 'download')

      res.json({ url, filename, expires_in_seconds: ttl })
    } catch (err) {
      console.error(
        '[screenshotsRoutes] GET /screenshots/:id/download error:',
        err instanceof Error ? err.message : String(err)
      )
      res.status(500).json({ error: 'Failed to generate download URL' })
    }
  }
)

screenshotsRouter.get(
  '/screenshots/:id/url',
  requireAuth,
  async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    if (isUsingMemoryFallback()) {
      res.status(503).json({ error: 'Screenshots require PostgreSQL' })
      return
    }
    if (!req.user) {
      res.status(401).json({ error: 'User authentication required' })
      return
    }

    const idResult = UuidSchema.safeParse(req.params.id)
    if (!idResult.success) {
      res.status(400).json({ error: 'Invalid screenshot ID' })
      return
    }

    try {
      const screenshot = await getScreenshotById(idResult.data)
      if (!screenshot) {
        res.status(404).json({ error: 'Screenshot not found' })
        return
      }

      const allowed = await canViewScreenshot(req.user.id, req.user.role, screenshot.user_id)
      if (!allowed) {
        res.status(403).json({ error: 'Forbidden' })
        return
      }

      const ttl = getScreenshotSignedUrlTtlSeconds()
      const url = await getScreenshotStorage().createSignedUrl(screenshot.storage_path, ttl)
      await logScreenshotAccess(screenshot.id, req.user.id, 'url')

      res.json({ url, expires_in_seconds: ttl })
    } catch (err) {
      console.error(
        '[screenshotsRoutes] GET /screenshots/:id/url error:',
        err instanceof Error ? err.message : String(err)
      )
      res.status(500).json({ error: 'Failed to generate signed URL' })
    }
  }
)

screenshotsRouter.delete(
  '/screenshots',
  requireAuth,
  async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    if (isUsingMemoryFallback()) {
      res.status(503).json({ error: 'Screenshots require PostgreSQL' })
      return
    }
    if (!req.user) {
      res.status(401).json({ error: 'User authentication required' })
      return
    }

    const userIdResult = UuidSchema.safeParse(req.query.user_id)
    if (!userIdResult.success) {
      res.status(400).json({ error: 'Valid user_id query parameter is required' })
      return
    }
    const targetUserId = userIdResult.data

    const isOwner = targetUserId === req.user.id
    const isAdmin = isAdminLike(req.user.role)
    if (!isOwner && !isAdmin) {
      res.status(403).json({ error: 'Forbidden' })
      return
    }
    if (!isOwner && req.user.role !== 'super_admin') {
      const targetUser = await getUserById(targetUserId)
      if (targetUser?.role === 'super_admin') {
        res.status(403).json({ error: 'Forbidden' })
        return
      }
    }

    const rawIds = typeof req.query.ids === 'string' ? req.query.ids.trim() : undefined
    const rawOldest = typeof req.query.oldest === 'string' ? req.query.oldest.trim() : undefined
    const deleteAll = req.query.all === 'true'

    const modeCount = (rawIds ? 1 : 0) + (rawOldest ? 1 : 0) + (deleteAll ? 1 : 0)
    if (modeCount !== 1) {
      res.status(400).json({ error: 'Provide exactly one of ids, oldest, or all=true' })
      return
    }

    if (deleteAll) {
      try {
        const { deletedCount, failedCount } = await deleteUserScreenshots(targetUserId)
        if (deletedCount > 0) {
          await logScreenshotAccess(null, req.user.id, 'delete')
        }
        if (failedCount > 0) {
          res.status(500).json({
            error: `Deleted ${deletedCount} screenshots, but failed to delete ${failedCount} screenshot(s).`,
            deleted_count: deletedCount,
            failed_count: failedCount
          })
          return
        }
        res.json({ success: true, deleted_count: deletedCount, failed_count: 0 })
      } catch (err) {
        console.error(
          '[screenshotsRoutes] DELETE /screenshots?all=true error:',
          err instanceof Error ? err.message : String(err)
        )
        res.status(500).json({ error: 'Failed to delete user screenshots' })
      }
      return
    }

    let ids: string[] | undefined
    let oldest: number | undefined

    if (rawIds) {
      const parts = rawIds
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
      if (parts.length === 0 || parts.length > 200) {
        res.status(400).json({ error: 'ids must contain between 1 and 200 UUIDs' })
        return
      }
      for (const id of parts) {
        if (!UuidSchema.safeParse(id).success) {
          res.status(400).json({ error: `Invalid screenshot ID in ids: ${id}` })
          return
        }
      }
      ids = parts
    } else if (rawOldest) {
      const n = Number(rawOldest)
      if (!Number.isInteger(n) || n < 1 || n > 200) {
        res.status(400).json({ error: 'oldest must be an integer between 1 and 200' })
        return
      }
      oldest = n
    }

    try {
      const deletedIds = await bulkDeleteScreenshots({
        userId: targetUserId,
        actorUserId: req.user.id,
        ids,
        oldest
      })
      res.json({ success: true, deleted_count: deletedIds.length, deleted_ids: deletedIds })
    } catch (err) {
      console.error(
        '[screenshotsRoutes] DELETE /screenshots error:',
        err instanceof Error ? err.message : String(err)
      )
      res.status(500).json({ error: 'Failed to bulk delete screenshots' })
    }
  }
)

screenshotsRouter.delete(
  '/screenshots/:id',
  requireAuth,
  async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    if (isUsingMemoryFallback()) {
      res.status(503).json({ error: 'Screenshots require PostgreSQL' })
      return
    }
    if (!req.user) {
      res.status(401).json({ error: 'User authentication required' })
      return
    }

    const idResult = UuidSchema.safeParse(req.params.id)
    if (!idResult.success) {
      res.status(400).json({ error: 'Invalid screenshot ID' })
      return
    }

    try {
      const screenshot = await getScreenshotById(idResult.data)
      if (!screenshot) {
        res.status(404).json({ error: 'Screenshot not found' })
        return
      }

      const isOwner = screenshot.user_id === req.user.id
      const isAdmin = isAdminLike(req.user.role)
      if (!isOwner && !isAdmin) {
        res.status(403).json({ error: 'Forbidden' })
        return
      }
      if (!isOwner && req.user.role !== 'super_admin') {
        const owner = await getUserById(screenshot.user_id)
        if (owner?.role === 'super_admin') {
          res.status(403).json({ error: 'Forbidden' })
          return
        }
      }

      await logScreenshotAccess(screenshot.id, req.user.id, 'delete')
      await getScreenshotStorage().delete(screenshot.storage_path)
      await deleteScreenshotRow(screenshot.id)

      res.json({ success: true })
    } catch (err) {
      console.error(
        '[screenshotsRoutes] DELETE /screenshots/:id error:',
        err instanceof Error ? err.message : String(err)
      )
      res.status(500).json({ error: 'Failed to delete screenshot' })
    }
  }
)
