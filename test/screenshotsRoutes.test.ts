import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import request from 'supertest'

process.env.JWT_SECRET = 'test-secret-key-with-at-least-32-characters-long'

const SUPER_ADMIN_ID = '00000000-0000-4000-8000-000000000001'
const ADMIN_ID = '11111111-1111-4111-8111-111111111111'
const EMP_ID = '22222222-2222-4222-8222-222222222222'
const OTHER_EMP_ID = '22222222-2222-4222-8222-222222222223'
const ENTRY_ID = '33333333-3333-4333-8333-333333333333'
const MISSING_ENTRY_ID = '44444444-4444-4444-8444-444444444444'
const REQ_ID = '55555555-5555-4555-8555-555555555555'
const NON_PENDING_REQ_ID = '66666666-6666-4666-8666-666666666666'
const SHOT_ID = '77777777-7777-4777-8777-777777777777'
const LIMIT_SHOT_ID = '99999999-9999-4999-8999-999999999999'
const MISSING_SHOT_ID = '88888888-8888-4888-8888-888888888888'

const storedShots = new Map<string, any>()
let customEntryStartedAt: Date | null = null
let customEntryOverride: {
  id: string
  user_id: string | null
  status: string
  started_at: Date
  ended_at: Date | null
} | null = null

vi.mock('../src/db.js', () => ({
  isUsingMemoryFallback: vi.fn(() => false),
  getPool: vi.fn(() => ({
    query: vi.fn(async () => ({ rows: [], rowCount: 0 }))
  })),
  getUserById: vi.fn(async (id: string) => {
    if (id === SUPER_ADMIN_ID) {
      return {
        id: SUPER_ADMIN_ID,
        email: 'sa@example.com',
        name: 'Super Admin',
        role: 'super_admin',
        is_active: true,
        must_change_password: false
      }
    }
    if (id === ADMIN_ID) {
      return {
        id: ADMIN_ID,
        email: 'admin@example.com',
        name: 'Admin',
        role: 'admin',
        is_active: true,
        must_change_password: false
      }
    }
    if (id === EMP_ID) {
      return {
        id: EMP_ID,
        email: 'emp@example.com',
        name: 'Employee',
        role: 'user',
        is_active: true,
        must_change_password: false
      }
    }
    if (id === OTHER_EMP_ID) {
      return {
        id: OTHER_EMP_ID,
        email: 'other@example.com',
        name: 'Other Employee',
        role: 'user',
        is_active: true,
        must_change_password: false
      }
    }
    return null
  }),
  getDeviceById: vi.fn(async (id: string) => ({
    id,
    user_id: id === 'dev-admin' ? ADMIN_ID : id === 'dev-other' ? OTHER_EMP_ID : EMP_ID,
    revoked_at: null
  })),
  touchDevice: vi.fn(async () => {})
}))

vi.mock('../src/services/screenshotStorage.js', () => ({
  buildScreenshotStoragePath: vi.fn((userId: string, _date: Date, shotId: string) => `${userId}/${shotId}.jpg`),
  getScreenshotStorage: vi.fn(() => ({
    createSignedUrl: vi.fn(async (path: string) => `https://storage.test/${path}?sig=ok`)
  }))
}))

vi.mock('../src/services/screenshotsService.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/services/screenshotsService.js')>()
  return {
    ...actual,
    canViewScreenshot: vi.fn(async (viewerId: string, viewerRole: string, targetUserId: string) => {
      if (viewerRole === 'super_admin') return true
      if (targetUserId === SUPER_ADMIN_ID) return false
      if (viewerRole === 'admin') return true
      return viewerId === targetUserId
    }),
    logScreenshotAccess: vi.fn(async () => {}),
    listAllScreenshotsForUser: vi.fn(async (userId: string) =>
      Array.from(storedShots.values()).filter((s) => s.user_id === userId)
    ),
    listScreenshots: vi.fn(async ({ userId }: { userId?: string }) => {
      const items = Array.from(storedShots.values()).filter(
        (s) => !userId || s.user_id === userId
      )
      return { total: items.length, limit: 50, offset: 0, items }
    }),
    upsertAdminScreenshotSettings: vi.fn(async ({ enabled, intervalMinutes }) => ({
      enabled,
      interval_minutes: intervalMinutes ?? 10,
      consent_version_required: 1,
      consent_accepted: true
    })),
    getUserScreenshotSettings: vi.fn(async (userId: string) => ({
      enabled: true,
      interval_minutes: 10,
      consent_version_required: 1,
      consent_accepted: true,
      stored_count: Array.from(storedShots.values()).filter((s) => s.user_id === userId).length,
      max_per_user: 10
    })),
    getScreenshotById: vi.fn(async (id: string) => storedShots.get(id) ?? null),
    createOrReuseScreenshotRequest: vi.fn(async ({ userId, requestedBy }) => ({
      created: true,
      request: {
        id: REQ_ID,
        user_id: userId,
        requested_by: requestedBy,
        status: 'pending',
        failure_reason: null,
        created_at: new Date(),
        expires_at: new Date(Date.now() + 60_000),
        completed_at: null,
        screenshot_id: null
      }
    })),
    getPendingScreenshotRequestsForUser: vi.fn(async (userId: string) => [
      {
        id: REQ_ID,
        user_id: userId,
        requested_by: ADMIN_ID,
        status: 'pending',
        failure_reason: null,
        created_at: new Date(),
        expires_at: new Date(Date.now() + 60_000),
        completed_at: null,
        screenshot_id: null
      }
    ]),
    getScreenshotRequestById: vi.fn(async (id: string) => {
      if (id === REQ_ID) {
        return {
          id: REQ_ID,
          user_id: EMP_ID,
          requested_by: ADMIN_ID,
          status: 'pending',
          failure_reason: null,
          created_at: new Date(),
          expires_at: new Date(Date.now() + 60_000),
          completed_at: null,
          screenshot_id: null
        }
      }
      return null
    }),
    expireScreenshotRequestById: vi.fn(async (id: string) => {
      if (id === REQ_ID) {
        return {
          id: REQ_ID,
          user_id: EMP_ID,
          requested_by: ADMIN_ID,
          status: 'expired',
          failure_reason: null,
          created_at: new Date(),
          expires_at: new Date(),
          completed_at: null,
          screenshot_id: null
        }
      }
      return null
    }),
    failScreenshotRequestById: vi.fn(async (id: string, userId: string, reason: 'locked_or_asleep' | 'capture_failed' | 'capture_timeout' | 'upload_timeout' | 'capture_empty' | 'upload_rejected' | 'entry_not_synced', detail?: { status: number; code: string }) => {
      if (id === REQ_ID && userId === EMP_ID) {
        const base = actual.SCREENSHOT_FAILURE_REASON_MESSAGES[reason]
        const failureReason = detail
          ? `${base} (HTTP ${detail.status} ${detail.code.trim().slice(0, 60)})`
          : base
        return {
          id: REQ_ID,
          user_id: EMP_ID,
          requested_by: ADMIN_ID,
          status: 'failed',
          failure_reason: failureReason,
          created_at: new Date(),
          expires_at: new Date(Date.now() + 60_000),
          completed_at: new Date(),
          screenshot_id: null
        }
      }
      if (id === NON_PENDING_REQ_ID && userId === EMP_ID) {
        return {
          id: NON_PENDING_REQ_ID,
          user_id: EMP_ID,
          requested_by: ADMIN_ID,
          status: 'completed',
          failure_reason: null,
          created_at: new Date(),
          expires_at: new Date(Date.now() + 60_000),
          completed_at: new Date(),
          screenshot_id: SHOT_ID
        }
      }
      return null
    }),
    getTimeEntryForScreenshot: vi.fn(async (id: string) => {
      if (customEntryOverride && id === customEntryOverride.id) {
        return customEntryOverride
      }
      if (id === ENTRY_ID) {
        return {
          id: ENTRY_ID,
          user_id: EMP_ID,
          status: 'running',
          started_at: customEntryStartedAt ?? new Date(Date.now() - 10_000),
          ended_at: null
        }
      }
      return null
    }),
    insertScreenshotWithCapAndUpload: vi.fn(async (params) => {
      if (params.id === LIMIT_SHOT_ID) {
        return { status: 'limit_reached', count: 50, max: 50 }
      }
      const row = {
        id: params.id,
        entry_id: params.entryId,
        user_id: params.userId,
        captured_at: params.capturedAt,
        storage_path: params.storagePath,
        size_bytes: params.sizeBytes,
        width: params.width,
        height: params.height,
        created_at: new Date()
      }
      storedShots.set(params.id, row)
      return { status: 'inserted', row }
    }),
    deleteUserScreenshots: vi.fn(async (userId: string) => {
      let deletedCount = 0
      for (const [id, row] of Array.from(storedShots.entries())) {
        if (row.user_id === userId) {
          storedShots.delete(id)
          deletedCount += 1
        }
      }
      return { deletedCount, failedCount: 0 }
    })
  }
})

import { createApp } from '../src/app.js'
import { signAccessToken } from '../src/services/authService.js'

const VALID_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46])

describe('automatic screenshot routes workflow', () => {
  const app = createApp()
  let adminToken: string
  let empToken: string

  beforeEach(() => {
    storedShots.clear()
    customEntryStartedAt = null
    customEntryOverride = null
    adminToken = signAccessToken({ sub: ADMIN_ID, role: 'admin', did: 'dev-admin' }).token
    empToken = signAccessToken({ sub: EMP_ID, role: 'user', did: 'dev-emp' }).token
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('triggers capture commands as admin (for self or employee) and forbids employees', async () => {
    const empRes = await request(app)
      .post('/api/screenshots/requests')
      .set('Authorization', `Bearer ${empToken}`)
      .send({ user_id: EMP_ID })
    expect(empRes.status).toBe(403)

    const adminForEmpRes = await request(app)
      .post('/api/screenshots/requests')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ user_id: EMP_ID })
    expect(adminForEmpRes.status).toBe(201)
    expect(adminForEmpRes.body.request.id).toBe(REQ_ID)

    const adminForSelfRes = await request(app)
      .post('/api/screenshots/requests')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ user_id: ADMIN_ID })
    expect(adminForSelfRes.status).toBe(201)

    const pendingRes = await request(app)
      .get('/api/screenshots/requests/pending')
      .set('Authorization', `Bearer ${empToken}`)
    expect(pendingRes.status).toBe(200)
    expect(pendingRes.body.requests).toHaveLength(1)
    expect(pendingRes.body.requests[0].user_id).toBe(EMP_ID)

    const expireRes = await request(app)
      .post(`/api/screenshots/requests/${REQ_ID}/expire`)
      .set('Authorization', `Bearer ${adminToken}`)
    expect(expireRes.status).toBe(200)
    expect(expireRes.body.request.status).toBe('expired')
  })

  it('uploads an automatic screenshot (201) without request_id, deduplicates (200), and lets admin view it', async () => {
    const capturedAt = new Date().toISOString()
    const query = `entry_id=${ENTRY_ID}&captured_at=${encodeURIComponent(capturedAt)}&width=1280&height=720`

    const uploadRes = await request(app)
      .post(`/api/screenshots/${SHOT_ID}?${query}`)
      .set('Authorization', `Bearer ${empToken}`)
      .set('Content-Type', 'image/jpeg')
      .send(VALID_JPEG)
    expect(uploadRes.status).toBe(201)
    expect(uploadRes.body.screenshot.id).toBe(SHOT_ID)

    const dedupeRes = await request(app)
      .post(`/api/screenshots/${SHOT_ID}?${query}`)
      .set('Authorization', `Bearer ${empToken}`)
      .set('Content-Type', 'image/jpeg')
      .send(VALID_JPEG)
    expect(dedupeRes.status).toBe(200)
    expect(dedupeRes.body.deduplicated).toBe(true)

    const adminSettingsForbidden = await request(app)
      .put(`/api/admin/users/${EMP_ID}/screenshot-settings`)
      .set('Authorization', `Bearer ${empToken}`)
      .send({ enabled: true, interval_minutes: 10 })
    expect(adminSettingsForbidden.status).toBe(403)

    const listRes = await request(app)
      .get(`/api/screenshots?user_id=${EMP_ID}`)
      .set('Authorization', `Bearer ${adminToken}`)
    expect(listRes.status).toBe(200)
    expect(listRes.body.items).toHaveLength(1)

    const urlRes = await request(app)
      .get(`/api/screenshots/${SHOT_ID}/url`)
      .set('Authorization', `Bearer ${adminToken}`)
    expect(urlRes.status).toBe(200)
    expect(urlRes.body.url).toContain(SHOT_ID)
  })

  it('handles 409 limit reached, 400 invalid ID, and 404 nonexistent entry or screenshot', async () => {
    const capturedAt = new Date().toISOString()

    const limitRes = await request(app)
      .post(`/api/screenshots/${LIMIT_SHOT_ID}?entry_id=${ENTRY_ID}&captured_at=${encodeURIComponent(capturedAt)}`)
      .set('Authorization', `Bearer ${empToken}`)
      .set('Content-Type', 'image/jpeg')
      .send(VALID_JPEG)
    expect(limitRes.status).toBe(409)
    expect(limitRes.body.code).toBe('LIMIT_REACHED')

    const invalidIdRes = await request(app)
      .post(`/api/screenshots/not-a-uuid?entry_id=${ENTRY_ID}&captured_at=${encodeURIComponent(capturedAt)}`)
      .set('Authorization', `Bearer ${empToken}`)
      .set('Content-Type', 'image/jpeg')
      .send(VALID_JPEG)
    expect(invalidIdRes.status).toBe(400)

    const missingEntryRes = await request(app)
      .post(`/api/screenshots/${SHOT_ID}?entry_id=${MISSING_ENTRY_ID}&captured_at=${encodeURIComponent(capturedAt)}`)
      .set('Authorization', `Bearer ${empToken}`)
      .set('Content-Type', 'image/jpeg')
      .send(VALID_JPEG)
    expect(missingEntryRes.status).toBe(404)
    expect(missingEntryRes.body.error).toBe('Time entry not found')

    const missingShotUrlRes = await request(app)
      .get(`/api/screenshots/${MISSING_SHOT_ID}/url`)
      .set('Authorization', `Bearer ${adminToken}`)
    expect(missingShotUrlRes.status).toBe(404)
  })

  it('returns max_per_user=10 in list/settings and deletes only the selected user screenshots on Delete All', async () => {
    const capturedAt = new Date().toISOString()
    const query = `entry_id=${ENTRY_ID}&captured_at=${encodeURIComponent(capturedAt)}`

    // Seed another user's screenshot to verify Delete All does not touch it
    storedShots.set('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', {
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      entry_id: ENTRY_ID,
      user_id: ADMIN_ID,
      captured_at: new Date(),
      storage_path: 'admin/shot.jpg',
      size_bytes: 10,
      width: 1280,
      height: 720,
      created_at: new Date()
    })

    await request(app)
      .post(`/api/screenshots/${SHOT_ID}?${query}`)
      .set('Authorization', `Bearer ${empToken}`)
      .set('Content-Type', 'image/jpeg')
      .send(VALID_JPEG)

    const settingsRes = await request(app)
      .get('/api/screenshots/settings')
      .set('Authorization', `Bearer ${empToken}`)
    expect(settingsRes.status).toBe(200)
    expect(settingsRes.body.stored_count).toBe(1)
    expect(settingsRes.body.max_per_user).toBe(10)

    const listBefore = await request(app)
      .get(`/api/screenshots?user_id=${EMP_ID}`)
      .set('Authorization', `Bearer ${adminToken}`)
    expect(listBefore.status).toBe(200)
    expect(listBefore.body.total).toBe(1)

    const adminSettingsSuperForbidden = await request(app)
      .put(`/api/admin/users/${SUPER_ADMIN_ID}/screenshot-settings`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ enabled: true, interval_minutes: 10 })
    expect(adminSettingsSuperForbidden.status).toBe(403)

    const delRes = await request(app)
      .delete(`/api/screenshots?user_id=${EMP_ID}&all=true`)
      .set('Authorization', `Bearer ${adminToken}`)
    expect(delRes.status).toBe(200)
    expect(delRes.body).toEqual({ success: true, deleted_count: 1, failed_count: 0 })

    // Admin's own screenshot is untouched
    expect(storedShots.has('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')).toBe(true)
    expect(storedShots.has(SHOT_ID)).toBe(false)

    // Admin cannot delete-all for a super_admin user
    const saDelRes = await request(app)
      .delete(`/api/screenshots?user_id=${SUPER_ADMIN_ID}&all=true`)
      .set('Authorization', `Bearer ${adminToken}`)
    expect(saDelRes.status).toBe(403)
  })

  it('allows target user to fail own pending request, rejects invalid reason, blocks admin/other user with 404, and is idempotent on non-pending', async () => {
    const otherEmpToken = signAccessToken({ sub: OTHER_EMP_ID, role: 'user', did: 'dev-other' }).token

    const okLocked = await request(app)
      .post(`/api/screenshots/requests/${REQ_ID}/fail`)
      .set('Authorization', `Bearer ${empToken}`)
      .send({ reason: 'locked_or_asleep' })
    expect(okLocked.status).toBe(200)
    expect(okLocked.body.request.status).toBe('failed')
    expect(okLocked.body.request.failure_reason).toBe("User's PC is locked or asleep")

    const okCaptureFailed = await request(app)
      .post(`/api/screenshots/requests/${REQ_ID}/fail`)
      .set('Authorization', `Bearer ${empToken}`)
      .send({ reason: 'capture_failed' })
    expect(okCaptureFailed.status).toBe(200)
    expect(okCaptureFailed.body.request.status).toBe('failed')
    expect(okCaptureFailed.body.request.failure_reason).toBe(
      "Screenshot could not be captured on the user's device"
    )

    const okCaptureTimeout = await request(app)
      .post(`/api/screenshots/requests/${REQ_ID}/fail`)
      .set('Authorization', `Bearer ${empToken}`)
      .send({ reason: 'capture_timeout' })
    expect(okCaptureTimeout.status).toBe(200)
    expect(okCaptureTimeout.body.request.status).toBe('failed')
    expect(okCaptureTimeout.body.request.failure_reason).toBe(
      "The user's device took too long to capture the screenshot"
    )

    const okUploadTimeout = await request(app)
      .post(`/api/screenshots/requests/${REQ_ID}/fail`)
      .set('Authorization', `Bearer ${empToken}`)
      .send({ reason: 'upload_timeout' })
    expect(okUploadTimeout.status).toBe(200)
    expect(okUploadTimeout.body.request.status).toBe('failed')
    expect(okUploadTimeout.body.request.failure_reason).toBe(
      "The user's device took too long to upload the screenshot"
    )

    for (const [code, expectedMsg] of [
      ['capture_empty', "The user's device returned an empty screen capture"],
      ['upload_rejected', 'The server rejected the screenshot upload'],
      ['entry_not_synced', 'The active time entry has not synced to the server yet']
    ] as const) {
      const res = await request(app)
        .post(`/api/screenshots/requests/${REQ_ID}/fail`)
        .set('Authorization', `Bearer ${empToken}`)
        .send({ reason: code })
      expect(res.status).toBe(200)
      expect(res.body.request.status).toBe('failed')
      expect(res.body.request.failure_reason).toBe(expectedMsg)
    }

    const withDetailRes = await request(app)
      .post(`/api/screenshots/requests/${REQ_ID}/fail`)
      .set('Authorization', `Bearer ${empToken}`)
      .send({ reason: 'upload_rejected', detail: { status: 409, code: 'entry_not_open' } })
    expect(withDetailRes.status).toBe(200)
    expect(withDetailRes.body.request.failure_reason).toBe(
      'The server rejected the screenshot upload (HTTP 409 entry_not_open)'
    )

    const otherUserRes = await request(app)
      .post(`/api/screenshots/requests/${REQ_ID}/fail`)
      .set('Authorization', `Bearer ${otherEmpToken}`)
      .send({ reason: 'locked_or_asleep' })
    expect(otherUserRes.status).toBe(404)

    const adminRes = await request(app)
      .post(`/api/screenshots/requests/${REQ_ID}/fail`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ reason: 'locked_or_asleep' })
    expect(adminRes.status).toBe(404)

    const nonPendingRes = await request(app)
      .post(`/api/screenshots/requests/${NON_PENDING_REQ_ID}/fail`)
      .set('Authorization', `Bearer ${empToken}`)
      .send({ reason: 'locked_or_asleep' })
    expect(nonPendingRes.status).toBe(200)
    expect(nonPendingRes.body.request.status).toBe('completed')
    expect(nonPendingRes.body.request.failure_reason).toBeNull()

    const invalidReasonRes = await request(app)
      .post(`/api/screenshots/requests/${REQ_ID}/fail`)
      .set('Authorization', `Bearer ${empToken}`)
      .send({ reason: 'custom_free_text' })
    expect(invalidReasonRes.status).toBe(400)

    const missingReasonRes = await request(app)
      .post(`/api/screenshots/requests/${REQ_ID}/fail`)
      .set('Authorization', `Bearer ${empToken}`)
      .send({})
    expect(missingReasonRes.status).toBe(400)
  })

  it('clamps captured_at within +-10m for +80s/-80s clock skew and rejects >10m skew or invalid ISO with 400', async () => {
    // 1. Device clock +80s ahead (entry.started_at is 80s in server future)
    const serverBase = Date.now()
    customEntryStartedAt = new Date(serverBase + 80_000)

    // Capture at 5s after device start (serverBase + 85s) -> accepted & clamped to serverNow
    const shot5s = '11111111-1111-4111-8111-000000000005'
    const before5 = Date.now()
    const res5 = await request(app)
      .post(
        `/api/screenshots/${shot5s}?entry_id=${ENTRY_ID}&captured_at=${encodeURIComponent(new Date(serverBase + 85_000).toISOString())}`
      )
      .set('Authorization', `Bearer ${empToken}`)
      .set('Content-Type', 'image/jpeg')
      .send(VALID_JPEG)
    const after5 = Date.now()
    expect(res5.status).toBe(201)
    const stored5Ms = new Date(storedShots.get(shot5s).captured_at).getTime()
    expect(stored5Ms).toBeGreaterThanOrEqual(before5)
    expect(stored5Ms).toBeLessThanOrEqual(after5)

    // Capture at 20s after device start (serverBase + 100s) -> accepted & clamped to serverNow
    const shot20s = '11111111-1111-4111-8111-000000000020'
    const before20 = Date.now()
    const res20 = await request(app)
      .post(
        `/api/screenshots/${shot20s}?entry_id=${ENTRY_ID}&captured_at=${encodeURIComponent(new Date(serverBase + 100_000).toISOString())}`
      )
      .set('Authorization', `Bearer ${empToken}`)
      .set('Content-Type', 'image/jpeg')
      .send(VALID_JPEG)
    const after20 = Date.now()
    expect(res20.status).toBe(201)
    const stored20Ms = new Date(storedShots.get(shot20s).captured_at).getTime()
    expect(stored20Ms).toBeGreaterThanOrEqual(before20)
    expect(stored20Ms).toBeLessThanOrEqual(after20)

    // 2. Device clock -80s behind: accepted (both within window and 80s before lower bound clamped to lower)
    customEntryStartedAt = new Date(serverBase - 100_000)
    const shotMinus80 = '11111111-1111-4111-8111-000000000080'
    const resMinus80 = await request(app)
      .post(
        `/api/screenshots/${shotMinus80}?entry_id=${ENTRY_ID}&captured_at=${encodeURIComponent(new Date(serverBase - 180_000).toISOString())}`
      )
      .set('Authorization', `Bearer ${empToken}`)
      .set('Content-Type', 'image/jpeg')
      .send(VALID_JPEG)
    expect(resMinus80.status).toBe(201)
    expect(new Date(storedShots.get(shotMinus80).captured_at).getTime()).toBe(
      customEntryStartedAt.getTime()
    )

    // 3. More than 10 minutes off -> 400 invalid_captured_at
    const shotTooFuture = '11111111-1111-4111-8111-000000000601'
    const resTooFuture = await request(app)
      .post(
        `/api/screenshots/${shotTooFuture}?entry_id=${ENTRY_ID}&captured_at=${encodeURIComponent(new Date(Date.now() + 11 * 60_000).toISOString())}`
      )
      .set('Authorization', `Bearer ${empToken}`)
      .set('Content-Type', 'image/jpeg')
      .send(VALID_JPEG)
    expect(resTooFuture.status).toBe(400)
    expect(resTooFuture.body.error).toBe('invalid_captured_at')

    // 4. Invalid ISO -> 400
    const shotBadIso = '11111111-1111-4111-8111-000000000999'
    const resBadIso = await request(app)
      .post(`/api/screenshots/${shotBadIso}?entry_id=${ENTRY_ID}&captured_at=not-a-date`)
      .set('Authorization', `Bearer ${empToken}`)
      .set('Content-Type', 'image/jpeg')
      .send(VALID_JPEG)
    expect(resBadIso.status).toBe(400)
  })

  it('accepts finalized (stopped) entry within [started_at, ended_at], rejects outside window or deleted, and deduplicates same id', async () => {
    const now = Date.now()
    const startedAt = new Date(now - 30 * 60_000)
    const endedAt = new Date(now - 5 * 60_000)

    customEntryOverride = {
      id: ENTRY_ID,
      user_id: EMP_ID,
      status: 'stopped',
      started_at: startedAt,
      ended_at: endedAt
    }

    const insideShot = '22222222-2222-4222-8222-000000000001'
    const insideAt = new Date(now - 15 * 60_000).toISOString()
    const okRes = await request(app)
      .post(`/api/screenshots/${insideShot}?entry_id=${ENTRY_ID}&captured_at=${encodeURIComponent(insideAt)}`)
      .set('Authorization', `Bearer ${empToken}`)
      .set('Content-Type', 'image/jpeg')
      .send(VALID_JPEG)
    expect(okRes.status).toBe(201)

    // Same screenshot id uploaded twice -> 200 deduplicated, only 1 stored
    const dupRes = await request(app)
      .post(`/api/screenshots/${insideShot}?entry_id=${ENTRY_ID}&captured_at=${encodeURIComponent(insideAt)}`)
      .set('Authorization', `Bearer ${empToken}`)
      .set('Content-Type', 'image/jpeg')
      .send(VALID_JPEG)
    expect(dupRes.status).toBe(200)
    expect(dupRes.body.deduplicated).toBe(true)

    // Outside finalized window (> ended_at + 10m) -> 409 entry_not_open
    const outsideShot = '22222222-2222-4222-8222-000000000002'
    const outsideAt = new Date(endedAt.getTime() + 11 * 60_000).toISOString()
    const outsideRes = await request(app)
      .post(`/api/screenshots/${outsideShot}?entry_id=${ENTRY_ID}&captured_at=${encodeURIComponent(outsideAt)}`)
      .set('Authorization', `Bearer ${empToken}`)
      .set('Content-Type', 'image/jpeg')
      .send(VALID_JPEG)
    expect(outsideRes.status).toBe(409)
    expect(outsideRes.body.error).toBe('entry_not_open')

    // Deleted entry -> 409 entry_not_open
    customEntryOverride = {
      id: ENTRY_ID,
      user_id: EMP_ID,
      status: 'deleted',
      started_at: startedAt,
      ended_at: endedAt
    }
    const deletedShot = '22222222-2222-4222-8222-000000000003'
    const deletedRes = await request(app)
      .post(`/api/screenshots/${deletedShot}?entry_id=${ENTRY_ID}&captured_at=${encodeURIComponent(insideAt)}`)
      .set('Authorization', `Bearer ${empToken}`)
      .set('Content-Type', 'image/jpeg')
      .send(VALID_JPEG)
    expect(deletedRes.status).toBe(409)
    expect(deletedRes.body.error).toBe('entry_not_open')
  })

  it('allows manual screenshot upload with request_id and no entry_id, while still requiring entry_id for automatic uploads', async () => {
    const reqRes = await request(app)
      .post('/api/screenshots/requests')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ user_id: EMP_ID })
    expect(reqRes.status).toBe(201)
    const reqId = reqRes.body.request.id

    const nowIso = new Date().toISOString()

    // Automatic upload without entry_id or request_id -> 400
    const autoNoEntry = await request(app)
      .post(`/api/screenshots/33333333-3333-4333-8333-000000000001?captured_at=${encodeURIComponent(nowIso)}`)
      .set('Authorization', `Bearer ${empToken}`)
      .set('Content-Type', 'image/jpeg')
      .send(VALID_JPEG)
    expect(autoNoEntry.status).toBe(400)
    expect(autoNoEntry.body.error).toBe('Valid entry_id is required')

    // Manual upload with request_id and future captured_at (>10m) -> 400
    const futureIso = new Date(Date.now() + 11 * 60_000).toISOString()
    const manualFuture = await request(app)
      .post(`/api/screenshots/33333333-3333-4333-8333-000000000002?request_id=${reqId}&captured_at=${encodeURIComponent(futureIso)}`)
      .set('Authorization', `Bearer ${empToken}`)
      .set('Content-Type', 'image/jpeg')
      .send(VALID_JPEG)
    expect(manualFuture.status).toBe(400)
    expect(manualFuture.body.error).toBe('invalid_captured_at')

    // Manual upload with request_id and no entry_id -> 201 with entry_id: null
    const manualOk = await request(app)
      .post(`/api/screenshots/33333333-3333-4333-8333-000000000003?request_id=${reqId}&captured_at=${encodeURIComponent(nowIso)}`)
      .set('Authorization', `Bearer ${empToken}`)
      .set('Content-Type', 'image/jpeg')
      .send(VALID_JPEG)
    expect(manualOk.status).toBe(201)
    expect(manualOk.body.screenshot.entry_id).toBeNull()
  })
})
