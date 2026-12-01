// server/src/services/screenshotStorage.ts
// Private object storage abstraction for screenshots with Supabase Storage REST adapter and in-memory fake.

import {
  getScreenshotBucket,
  getSupabaseServiceRoleKey,
  getSupabaseUrl
} from '../config.js'

export interface ScreenshotStorage {
  upload(storagePath: string, data: Buffer, contentType: string): Promise<void>
  delete(storagePath: string): Promise<void>
  createSignedUrl(
    storagePath: string,
    expiresInSeconds: number,
    downloadFilename?: string
  ): Promise<string>
}

export function buildScreenshotStoragePath(
  userId: string,
  capturedAt: Date,
  screenshotId: string
): string {
  const yyyy = capturedAt.getUTCFullYear()
  const mm = String(capturedAt.getUTCMonth() + 1).padStart(2, '0')
  const dd = String(capturedAt.getUTCDate()).padStart(2, '0')
  return `${userId}/${yyyy}-${mm}-${dd}/${screenshotId}.jpg`
}

export function validateScreenshotStorageConfig(): void {
  if (process.env.NODE_ENV !== 'production') return
  const url = getSupabaseUrl()
  const key = getSupabaseServiceRoleKey()
  const bucket = getScreenshotBucket()
  if (!url || !key || !bucket) {
    throw new Error(
      '[server:storage] SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, and SCREENSHOT_BUCKET are required in production.'
    )
  }
}

export class SupabaseScreenshotStorage implements ScreenshotStorage {
  private getConfig(): { url: string; key: string; bucket: string } {
    const url = getSupabaseUrl()
    const key = getSupabaseServiceRoleKey()
    const bucket = getScreenshotBucket()
    if (!url || !key || !bucket) {
      throw new Error(
        'Screenshot storage is not configured (SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SCREENSHOT_BUCKET required).'
      )
    }
    return { url, key, bucket }
  }

  async upload(storagePath: string, data: Buffer, contentType: string): Promise<void> {
    const { url, key, bucket } = this.getConfig()
    const res = await fetch(`${url}/storage/v1/object/${encodeURIComponent(bucket)}/${storagePath}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        apikey: key,
        'Content-Type': contentType,
        'x-upsert': 'false'
      },
      body: data
    })
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      throw new Error(`Storage upload failed (HTTP ${res.status}): ${text || res.statusText}`)
    }
  }

  async delete(storagePath: string): Promise<void> {
    const { url, key, bucket } = this.getConfig()
    const res = await fetch(`${url}/storage/v1/object/${encodeURIComponent(bucket)}/${storagePath}`, {
      method: 'DELETE',
      headers: {
        Authorization: `Bearer ${key}`,
        apikey: key
      }
    })
    if (!res.ok && res.status !== 404) {
      const text = await res.text().catch(() => '')
      throw new Error(`Storage delete failed (HTTP ${res.status}): ${text || res.statusText}`)
    }
  }

  async createSignedUrl(
    storagePath: string,
    expiresInSeconds: number,
    downloadFilename?: string
  ): Promise<string> {
    const { url, key, bucket } = this.getConfig()
    const res = await fetch(
      `${url}/storage/v1/object/sign/${encodeURIComponent(bucket)}/${storagePath}`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${key}`,
          apikey: key,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ expiresIn: expiresInSeconds })
      }
    )
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      throw new Error(`Storage sign failed (HTTP ${res.status}): ${text || res.statusText}`)
    }
    const payload = (await res.json()) as { signedURL?: string; signedUrl?: string }
    const signed = payload.signedURL || payload.signedUrl
    if (!signed) {
      throw new Error('Storage sign response missing signedURL')
    }
    const fullUrl = signed.startsWith('http')
      ? signed
      : `${url}/storage/v1${signed.startsWith('/') ? '' : '/'}${signed}`
    if (!downloadFilename) return fullUrl
    const sep = fullUrl.includes('?') ? '&' : '?'
    return `${fullUrl}${sep}download=${encodeURIComponent(downloadFilename)}`
  }
}

export class InMemoryScreenshotStorage implements ScreenshotStorage {
  public readonly objects = new Map<string, { data: Buffer; contentType: string }>()
  public signedCounter = 0

  async upload(storagePath: string, data: Buffer, contentType: string): Promise<void> {
    this.objects.set(storagePath, { data: Buffer.from(data), contentType })
  }

  async delete(storagePath: string): Promise<void> {
    this.objects.delete(storagePath)
  }

  async createSignedUrl(
    storagePath: string,
    expiresInSeconds: number,
    downloadFilename?: string
  ): Promise<string> {
    if (!this.objects.has(storagePath)) {
      throw new Error(`Object not found in fake storage: ${storagePath}`)
    }
    this.signedCounter += 1
    const base = `https://fake-storage.local/sign/${storagePath}?ttl=${expiresInSeconds}&n=${this.signedCounter}`
    return downloadFilename ? `${base}&download=${encodeURIComponent(downloadFilename)}` : base
  }
}

let activeStorage: ScreenshotStorage = new SupabaseScreenshotStorage()

export function getScreenshotStorage(): ScreenshotStorage {
  return activeStorage
}

export function setScreenshotStorageForTest(storage: ScreenshotStorage | null): void {
  activeStorage = storage ?? new SupabaseScreenshotStorage()
}
