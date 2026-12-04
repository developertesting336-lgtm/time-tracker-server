import { describe, it, expect, afterEach } from 'vitest'
import {
  buildScreenshotStoragePath,
  InMemoryScreenshotStorage,
  validateScreenshotStorageConfig
} from '../src/services/screenshotStorage.js'

describe('screenshotStorage', () => {
  const prevNodeEnv = process.env.NODE_ENV
  const prevUrl = process.env.SUPABASE_URL
  const prevKey = process.env.SUPABASE_SERVICE_ROLE_KEY
  const prevBucket = process.env.SCREENSHOT_BUCKET

  afterEach(() => {
    process.env.NODE_ENV = prevNodeEnv
    if (prevUrl === undefined) delete process.env.SUPABASE_URL
    else process.env.SUPABASE_URL = prevUrl
    if (prevKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY
    else process.env.SUPABASE_SERVICE_ROLE_KEY = prevKey
    if (prevBucket === undefined) delete process.env.SCREENSHOT_BUCKET
    else process.env.SCREENSHOT_BUCKET = prevBucket
  })

  it('builds UTC {user_id}/{yyyy-mm-dd}/{screenshot_id}.jpg storage path', () => {
    const dt = new Date('2026-11-27T23:30:00.000Z')
    expect(buildScreenshotStoragePath('user-1', dt, 'ss-1')).toBe('user-1/2026-11-27/ss-1.jpg')
  })

  it('fails loud in production when SUPABASE_URL, service key, or bucket is missing', () => {
    process.env.NODE_ENV = 'production'
    delete process.env.SUPABASE_URL
    delete process.env.SUPABASE_SERVICE_ROLE_KEY
    delete process.env.SCREENSHOT_BUCKET

    expect(() => validateScreenshotStorageConfig()).toThrow(/SUPABASE_URL/)
  })

  it('supports upload, createSignedUrl, and idempotent delete in InMemoryScreenshotStorage', async () => {
    const storage = new InMemoryScreenshotStorage()
    await storage.upload('u/2026-11-27/a.jpg', Buffer.from([0xff, 0xd8, 0xff]), 'image/jpeg')
    const url = await storage.createSignedUrl('u/2026-11-27/a.jpg', 120)
    expect(url).toContain('ttl=120')
    await storage.delete('u/2026-11-27/a.jpg')
    await expect(storage.delete('u/2026-11-27/a.jpg')).resolves.toBeUndefined()
  })
})
