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

export function validateAuthConfig(): void {
  getJwtSecret()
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

export function isLegacyDeviceAuthEnabled(): boolean {
  const raw = process.env.ALLOW_LEGACY_DEVICE_AUTH
  if (raw === 'true') return true
  if (raw === 'false') return false
  return process.env.NODE_ENV !== 'production'
}
