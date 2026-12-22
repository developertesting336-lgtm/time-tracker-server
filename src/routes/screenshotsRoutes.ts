// server/src/routes/screenshotsRoutes.ts
// Screenshot settings, consent, upload, viewing, signed URL, and delete endpoints.

import express, { NextFunction, Request, Response, Router } from 'express'
import { getUserById, isUsingMemoryFallback } from '../db.js'
import { getScreenshotMaxBytes, getScreenshotSignedUrlTtlSeconds } from '../config.js'
import { AuthenticatedRequest, isAdminLike, requireAuth, requireRole } from '../middleware/auth.js'
import {
  CreateScreenshotRequestSchema,
  FailScreenshotRequestSchema,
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
  failScreenshotRequestById,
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
      res.status(400).json({ error: 'Invalid screenshot request payload', details: parsed.error.format() })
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

      const { request, created } = await createOrReuseScreenshotRequest({
        userId: targetUserId,
        requestedBy: req.user.id
      })
      await logScreenshotAccess(null, req.user.id, 'request', request.id)

      res.status(created ? 201 : 200).json({
        request,
        ...(created ? {} : { deduplicated: true })
      })
    } catch (err) {
      console.error(
        '[screenshotsRoutes] POST /screenshots/requests error:',
        err instanceof Error ? err.message : String(err)
      )
      res.status(500).json({ error: 'Failed to create screenshot request' })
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
      res.json({ requests })
    } catch (err) {
      console.error(
        '[screenshotsRoutes] GET /screenshots/requests/pending error:',
        err instanceof Error ? err.message : String(err)
      )
      res.status(500).json({ error: 'Failed to retrieve pending screenshot requests' })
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
        res.status(404).json({ error: 'Screenshot request not found' })
        return
      }

      const isRequester = request.requested_by === req.user.id
      const isPrivilegedViewer =
        (req.user.role === 'admin' || req.user.role === 'manager') &&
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
      res.status(500).json({ error: 'Failed to retrieve screenshot request' })
    }
  }
)

screenshotsRouter.post(
  '/screenshots/requests/:id/expire',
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

    const idResult = UuidSchema.safeParse(req.params.id)
    if (!idResult.success) {
      res.status(400).json({ error: 'Invalid request ID' })
      return
    }

    try {
      const existing = await getScreenshotRequestById(idResult.data)
      if (!existing) {
        res.status(404).json({ error: 'Screenshot request not found' })
        return
      }

      const allowed = await canViewScreenshot(
        req.user.id,
        req.user.role,
        existing.user_id,
        req.user.scope_mode
      )
      if (!allowed) {
        res.status(403).json({ error: 'Forbidden' })
        return
      }

      const expired = await expireScreenshotRequestById(idResult.data)
      res.json({ request: expired })
    } catch (err) {
      console.error(
        '[screenshotsRoutes] POST /screenshots/requests/:id/expire error:',
        err instanceof Error ? err.message : String(err)
      )
      res.status(500).json({ error: 'Failed to expire screenshot request' })
    }
  }
)

screenshotsRouter.post(
  '/screenshots/requests/:id/fail',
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

    const parsed = FailScreenshotRequestSchema.safeParse(req.body ?? {})
    if (!parsed.success) {
      res.status(400).json({
        error: 'Invalid failure reason',
        details: parsed.error.flatten().fieldErrors
      })
      return
    }

    try {
      const updated = await failScreenshotRequestById(
        idResult.data,
        req.user.id,
        parsed.data.reason,
        parsed.data.detail
      )
      if (!updated) {
        res.status(404).json({ error: 'Screenshot request not found' })
        return
      }

      res.json({ request: updated })
    } catch (err) {
      console.error(
        '[screenshotsRoutes] POST /screenshots/requests/:id/fail error:',
        err instanceof Error ? err.message : String(err)
      )
      res.status(500).json({ error: 'Failed to update screenshot request' })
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
      // 1. Idempotency check before touching storage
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

      // 4. Validate metadata (entry_id, captured_at, width, height, request_id)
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

      const rawEntryId = readMetaParam(req, 'entry_id', 'x-entry-id')
      let entryId: string | null = null
      if (rawEntryId !== undefined) {
        const entryIdResult = UuidSchema.safeParse(rawEntryId)
        if (!entryIdResult.success) {
          res.status(400).json({ error: 'Valid entry_id is required' })
          return
        }
        entryId = entryIdResult.data
      } else if (!requestId) {
        res.status(400).json({ error: 'Valid entry_id is required' })
        return
      }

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

      // 5. Validate parent entry ownership, open status, and captured_at window
      const serverNow = Date.now()
      const capMs = capturedAt.getTime()
      const TEN_MIN_MS = 10 * 60_000
      let effectiveCapturedAt = capturedAt

      if (entryId !== null) {
        const entry = await getTimeEntryForScreenshot(entryId)
        if (!entry) {
          res.status(404).json({ error: 'Time entry not found' })
          return
        }
        if (entry.user_id !== req.user.id) {
          res.status(403).json({ error: 'Time entry belongs to another user' })
          return
        }
        const lower = new Date(entry.started_at).getTime()
        const isOpenEntry = entry.status === 'running' || entry.status === 'paused'
        const isExcludedStatus =
          entry.status === 'deleted' || entry.status === 'cancelled' || entry.status === 'canceled'

        let upperBound = serverNow
        if (!isOpenEntry) {
          const endedMs = entry.ended_at ? new Date(entry.ended_at).getTime() : Number.NaN
          if (
            isExcludedStatus ||
            !Number.isFinite(lower) ||
            !Number.isFinite(endedMs) ||
            endedMs < lower ||
            capMs < lower - TEN_MIN_MS ||
            capMs > endedMs + TEN_MIN_MS
          ) {
            res.status(409).json({
              error: 'entry_not_open',
              message: 'Screenshots can only be uploaded for open entries or within a finalized entry window'
            })
            return
          }
          upperBound = Math.min(endedMs, serverNow)
        }

        if (capMs > serverNow + TEN_MIN_MS || capMs < lower - TEN_MIN_MS) {
          res.status(400).json({
            error: 'invalid_captured_at',
            message: 'captured_at must be within the active entry window and not in the future'
          })
          return
        }

        const effectiveMs = Math.min(Math.max(capMs, lower), upperBound)
        effectiveCapturedAt = effectiveMs === capMs ? capturedAt : new Date(effectiveMs)
      } else {
        if (capMs > serverNow + TEN_MIN_MS) {
          res.status(400).json({
            error: 'invalid_captured_at',
            message: 'captured_at must not be in the future'
          })
          return
        }
        effectiveCapturedAt = capMs > serverNow ? new Date(serverNow) : capturedAt
      }

      if (effectiveCapturedAt.getTime() !== capMs) {
        console.log(
          `[screenshotsRoutes] Clamped captured_at: original=${capturedAt.toISOString()} clamped=${effectiveCapturedAt.toISOString()} skewMs=${capMs - serverNow}`
        )
      }

      // 6. Enforce per-user cap under advisory lock, upload to storage, and persist row
      const storagePath = buildScreenshotStoragePath(req.user.id, effectiveCapturedAt, screenshotId)
      const outcome = await insertScreenshotWithCapAndUpload({
        id: screenshotId,
        entryId,
        userId: req.user.id,
        capturedAt: effectiveCapturedAt,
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
      if (outcome.status === 'deduplicated') {
        res.status(200).json({ screenshot: outcome.row, deduplicated: true })
        return
      }
      if (outcome.status === 'limit_reached') {
        res.status(409).json({
          code: 'LIMIT_REACHED',
          count: outcome.count,
          max: outcome.max,
          message: `Screenshot limit reached (${outcome.count}/${outcome.max})`
        })
        return
      }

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
        viewerScopeMode: req.user.scope_mode,
        entryId: parsed.data.entry_id,
        userId: parsed.data.user_id,
        from: range.from,
        to: range.to,
        limit: parsed.data.limit,
        offset: parsed.data.offset
      })
      res.json(result)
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

    const rawAll = typeof req.query.all === 'string' ? req.query.all.trim() : undefined
    const rawIds = typeof req.query.ids === 'string' ? req.query.ids.trim() : undefined
    const rawOldest = typeof req.query.oldest === 'string' ? req.query.oldest.trim() : undefined

    if (rawAll === 'true') {
      if (rawIds || rawOldest) {
        res.status(400).json({ error: 'Provide only one of all=true, ids, or oldest' })
        return
      }
      try {
        const existingShots = await listAllScreenshotsForUser(targetUserId)
        for (const shot of existingShots) {
          await logScreenshotAccess(shot.id, req.user.id, 'delete')
        }
        const result = await deleteUserScreenshots(targetUserId)
        res.json({
          success: true,
          deleted_count: result.deletedCount,
          failed_count: (result as { deletedCount: number; failedCount?: number }).failedCount ?? 0
        })
        return
      } catch (err) {
        console.error(
          '[screenshotsRoutes] DELETE /screenshots?all=true error:',
          err instanceof Error ? err.message : String(err)
        )
        res.status(500).json({ error: 'Failed to delete all screenshots' })
        return
      }
    }

    if ((rawIds && rawOldest) || (!rawIds && !rawOldest)) {
      res.status(400).json({ error: 'Provide either ids, oldest, or all=true query parameter' })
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
