// server/src/config.ts
// Centralized auth and runtime configuration helpers.

const MIN_JWT_SECRET_LENGTH = 32

export function getJwtSecret(): string {
  const secret = process.env.JWT_SECRET || ''
  if (!secret || secret.length < MIN_JWT_SECRET_LENGTH) {
    throw new Error(
      `[server:config] JWT_SECRET is required and must be at least ${MIN_JWT_SECRET_LENGTH} characters.`
    )
  }
  return secret
}

export function getTrustProxySetting(): boolean | number {
  const raw = process.env.TRUST_PROXY?.trim()
  if (!raw) return false
  if (raw.toLowerCase() === 'false') return false
  if (raw.toLowerCase() === 'true') {
    throw new Error(
      '[server:config] Invalid TRUST_PROXY="true". Set TRUST_PROXY to "false" or a non-negative integer hop count (0, 1, 2...).'
    )
  }
  if (/^\d+$/.test(raw)) {
    const hops = parseInt(raw, 10)
    if (Number.isSafeInteger(hops) && hops >= 0 && hops <= 20) {
      return hops === 0 ? false : hops
    }
  }
  throw new Error(
    `[server:config] Invalid TRUST_PROXY="${raw}". Expected "false" or an integer hop count between 0 and 20.`
  )
}

export function validateAuthConfig(): void {
  getJwtSecret()
  getTrustProxySetting()
}

export function getAccessTokenTtl(): string {
  return process.env.ACCESS_TOKEN_TTL || '15m'
}

export function getAccessTokenTtlSeconds(): number {
  const raw = getAccessTokenTtl().trim()
  const match = /^(\d+)([smhd]?)$/i.exec(raw)
  if (!match) return 900
  const num = parseInt(match[1], 10)
  const unit = (match[2] || 's').toLowerCase()
  switch (unit) {
    case 'm':
      return num * 60
    case 'h':
      return num * 3600
    case 'd':
      return num * 86400
    default:
      return num
  }
}

export function getRefreshTokenTtlDays(): number {
  const raw = process.env.REFRESH_TOKEN_TTL_DAYS
  const parsed = raw ? parseInt(raw, 10) : 30
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 30
}

export function getWebOrigins(): string[] {
  const raw = process.env.WEB_ORIGINS
  if (!raw) return []
  return raw
    .split(',')
    .map((o) => o.trim())
    .filter((o) => o.length > 0 && o !== '*')
}
function parsePositiveIntEnv(key: string, defaultVal: number): number {
  const raw = process.env[key]
  const parsed = raw ? parseInt(raw, 10) : defaultVal
  return Number.isFinite(parsed) && parsed > 0 ? parsed : defaultVal
}

export function getSupabaseUrl(): string {
  return (process.env.SUPABASE_URL || '').trim().replace(/\/+$/, '')
}

export function getSupabaseServiceRoleKey(): string {
  return (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim()
}

export function getScreenshotBucket(): string {
  return (process.env.SCREENSHOT_BUCKET || '').trim()
}

export function getScreenshotRetentionDays(): number {
  return parsePositiveIntEnv('SCREENSHOT_RETENTION_DAYS', 30)
}
export function getScreenshotMaxBytes(): number {
  return parsePositiveIntEnv('SCREENSHOT_MAX_BYTES', 512_000)
}

export function getScreenshotSignedUrlTtlSeconds(): number {
  return parsePositiveIntEnv('SCREENSHOT_SIGNED_URL_TTL_SECONDS', 120)
}

export function getScreenshotConsentVersion(): number {
  return parsePositiveIntEnv('SCREENSHOT_CONSENT_VERSION', 1)
}

export function getScreenshotMaxPerUser(): number {
  return parsePositiveIntEnv('SCREENSHOT_MAX_PER_USER', 10)
}

export function getAnnouncementBucket(): string {
  return (process.env.ANNOUNCEMENT_BUCKET || '').trim()
}

export function getAnnouncementAttachmentMaxBytes(): number {
  return parsePositiveIntEnv('ANNOUNCEMENT_MAX_ATTACHMENT_BYTES', 5 * 1024 * 1024)
}

export function getAnnouncementAttachmentMaxCount(): number {
  return parsePositiveIntEnv('ANNOUNCEMENT_MAX_ATTACHMENTS', 3)
}

export function getAnnouncementSignedUrlTtlSeconds(): number {
  return parsePositiveIntEnv('ANNOUNCEMENT_SIGNED_URL_TTL_SECONDS', 120)
}

export function isSuperAdminEnabled(): boolean {
  return process.env.ENABLE_SUPER_ADMIN === 'true'
}
