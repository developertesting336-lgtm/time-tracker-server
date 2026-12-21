// server/src/services/announcementStorage.ts
// Private object storage + server-side magic-byte validation for announcement attachments.

import path from 'node:path'
import {
  getAnnouncementAttachmentMaxBytes,
  getAnnouncementBucket,
  getSupabaseServiceRoleKey,
  getSupabaseUrl
} from '../config.js'

export type AllowedAnnouncementMime =
  | 'application/pdf'
  | 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  | 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  | 'image/png'
  | 'image/jpeg'

export interface ValidatedAttachmentFile {
  fileName: string
  contentType: AllowedAnnouncementMime
  ext: 'pdf' | 'docx' | 'xlsx' | 'png' | 'jpg'
  sizeBytes: number
  buffer: Buffer
}

export class AnnouncementAttachmentError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
    this.name = 'AnnouncementAttachmentError'
  }
}

export interface AnnouncementStorage {
  upload(storagePath: string, data: Buffer, contentType: string): Promise<void>
  delete(storagePath: string): Promise<void>
  createSignedUrl(
    storagePath: string,
    expiresInSeconds: number,
    downloadFilename?: string
  ): Promise<string>
}

export function sanitizeAttachmentFilename(rawName: string, fallbackExt: string): string {
  const base = path.basename(rawName || '').replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, '_')
  const trimmed = base.trim().slice(0, 200)
  return trimmed || `attachment.${fallbackExt}`
}

export function buildAnnouncementStoragePath(
  announcementId: string,
  attachmentId: string,
  ext: string
): string {
  return `announcements/${announcementId}/${attachmentId}.${ext}`
}

function listZipEntryNames(buf: Buffer): Set<string> {
  const names = new Set<string>()
  let offset = 0
  while (offset + 30 <= buf.length) {
    if (buf.readUInt32LE(offset) !== 0x04034b50) break
    const flags = buf.readUInt16LE(offset + 6)
    const compSize = buf.readUInt32LE(offset + 18)
    const nameLen = buf.readUInt16LE(offset + 26)
    const extraLen = buf.readUInt16LE(offset + 28)
    const nameStart = offset + 30
    const nameEnd = nameStart + nameLen
    if (nameEnd > buf.length) break
    names.add(buf.subarray(nameStart, nameEnd).toString('utf8'))
    // If data descriptor flag (bit 3) is set and compSize is 0, fall back to central directory scan
    if ((flags & 0x0008) !== 0 && compSize === 0) {
      break
    }
    offset = nameEnd + extraLen + compSize
  }

  // Also scan Central Directory headers (PK\x01\x02) so streamed/data-descriptor ZIPs work reliably
  let cdOffset = buf.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]))
  while (cdOffset !== -1 && cdOffset + 46 <= buf.length) {
    if (buf.readUInt32LE(cdOffset) !== 0x02014b50) break
    const nameLen = buf.readUInt16LE(cdOffset + 28)
    const extraLen = buf.readUInt16LE(cdOffset + 30)
    const commentLen = buf.readUInt16LE(cdOffset + 32)
    const nameStart = cdOffset + 46
    const nameEnd = nameStart + nameLen
    if (nameEnd > buf.length) break
    names.add(buf.subarray(nameStart, nameEnd).toString('utf8'))
    cdOffset = nameEnd + extraLen + commentLen
  }
  return names
}

/**
 * Validates file size and detects allowed types strictly by file content (magic bytes / OOXML structure).
 */
export function validateAnnouncementAttachment(
  buffer: Buffer,
  originalName: string
): ValidatedAttachmentFile {
  const maxBytes = getAnnouncementAttachmentMaxBytes()
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new AnnouncementAttachmentError(400, 'Attachment file cannot be empty')
  }
  if (buffer.length > maxBytes) {
    throw new AnnouncementAttachmentError(
      400,
      `Attachment exceeds maximum size of ${Math.round(maxBytes / (1024 * 1024))} MB`
    )
  }

  // PDF: %PDF-
  if (buffer.length >= 5 && buffer.subarray(0, 5).toString('ascii') === '%PDF-') {
    return {
      fileName: sanitizeAttachmentFilename(originalName, 'pdf'),
      contentType: 'application/pdf',
      ext: 'pdf',
      sizeBytes: buffer.length,
      buffer
    }
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return {
      fileName: sanitizeAttachmentFilename(originalName, 'png'),
      contentType: 'image/png',
      ext: 'png',
      sizeBytes: buffer.length,
      buffer
    }
  }

  // JPEG: FF D8 FF
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return {
      fileName: sanitizeAttachmentFilename(originalName, 'jpg'),
      contentType: 'image/jpeg',
      ext: 'jpg',
      sizeBytes: buffer.length,
      buffer
    }
  }

  // OOXML (DOCX / XLSX): ZIP PK\x03\x04 + required internal XML marker
  if (
    buffer.length >= 4 &&
    buffer[0] === 0x50 &&
    buffer[1] === 0x4b &&
    buffer[2] === 0x03 &&
    buffer[3] === 0x04
  ) {
    const entries = listZipEntryNames(buffer)
    if (entries.has('word/document.xml')) {
      return {
        fileName: sanitizeAttachmentFilename(originalName, 'docx'),
        contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        ext: 'docx',
        sizeBytes: buffer.length,
        buffer
      }
    }
    if (entries.has('xl/workbook.xml')) {
      return {
        fileName: sanitizeAttachmentFilename(originalName, 'xlsx'),
        contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        ext: 'xlsx',
        sizeBytes: buffer.length,
        buffer
      }
    }
  }

  throw new AnnouncementAttachmentError(
    400,
    'Unsupported file type. Allowed formats: PDF, DOCX, XLSX, PNG, JPG'
  )
}

export function validateAnnouncementStorageConfig(): void {
  if (process.env.NODE_ENV !== 'production') return
  const url = getSupabaseUrl()
  const key = getSupabaseServiceRoleKey()
  const bucket = getAnnouncementBucket()
  if (!url || !key || !bucket) {
    throw new Error(
      '[server:storage] SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, and ANNOUNCEMENT_BUCKET are required in production.'
    )
  }
}

export class SupabaseAnnouncementStorage implements AnnouncementStorage {
  private getConfig(): { url: string; key: string; bucket: string } {
    const url = getSupabaseUrl()
    const key = getSupabaseServiceRoleKey()
    const bucket = getAnnouncementBucket()
    if (!url || !key || !bucket) {
      throw new Error(
        'Announcement storage is not configured (SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, ANNOUNCEMENT_BUCKET required).'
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
      body: new Uint8Array(data)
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

export class InMemoryAnnouncementStorage implements AnnouncementStorage {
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

let activeStorage: AnnouncementStorage = new SupabaseAnnouncementStorage()

export function getAnnouncementStorage(): AnnouncementStorage {
  return activeStorage
}

export function setAnnouncementStorageForTest(storage: AnnouncementStorage | null): void {
  activeStorage = storage ?? new SupabaseAnnouncementStorage()
}
