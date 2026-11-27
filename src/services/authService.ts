// server/src/services/authService.ts
// Password hashing (Argon2id), JWT signing/verification, and token hashing helpers.

import argon2 from 'argon2'
import crypto from 'crypto'
import jwt from 'jsonwebtoken'
import { getAccessTokenTtlSeconds, getJwtSecret, getRefreshTokenTtlDays } from '../config.js'
import {
  getDeviceById,
  getRefreshTokenByHash,
  getUserByEmail,
  getUserById,
  recordFailedLogin,
  resetLoginFailures,
  revokeAllDeviceRefreshTokens,
  rotateRefreshToken
} from '../db.js'
import type { DeviceRecord, UserRecord, UserRole } from '../types.js'

export interface AccessTokenClaims {
  sub: string
  role: UserRole
  did: string
}

let dummyHashPromise: Promise<string> | null = null

function getDummyHash(): Promise<string> {
  if (!dummyHashPromise) {
    dummyHashPromise = argon2.hash('dummy-timing-equalization-password-value')
  }
  return dummyHashPromise
}

export async function hashPassword(plain: string): Promise<string> {
  return argon2.hash(plain)
}

export async function verifyPassword(hash: string, plain: string): Promise<boolean> {
  try {
    return await argon2.verify(hash, plain)
  } catch {
    return false
  }
}

export async function equalizeUnknownUserTiming(plain: string): Promise<void> {
  const dummy = await getDummyHash()
  await verifyPassword(dummy, plain)
}

export function hashToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken).digest('hex')
}

export function generateOpaqueToken(): string {
  return crypto.randomBytes(32).toString('hex')
}

export function signAccessToken(claims: AccessTokenClaims): { token: string; expiresIn: number } {
  const expiresIn = getAccessTokenTtlSeconds()
  const token = jwt.sign(claims, getJwtSecret(), {
    algorithm: 'HS256',
    expiresIn
  })
  return { token, expiresIn }
}

export function verifyAccessToken(token: string): AccessTokenClaims | null {
  try {
    const decoded = jwt.verify(token, getJwtSecret(), {
      algorithms: ['HS256']
    }) as jwt.JwtPayload
    if (
      !decoded ||
      typeof decoded.sub !== 'string' ||
      typeof decoded.role !== 'string' ||
      typeof decoded.did !== 'string'
    ) {
      return null
    }
    if (!['admin', 'manager', 'employee'].includes(decoded.role)) {
      return null
    }
    return {
      sub: decoded.sub,
      role: decoded.role as UserRole,
      did: decoded.did
    }
  } catch {
    return null
  }
}

export const GENERIC_LOGIN_ERROR = 'Invalid email or password'

export function computeRefreshExpiry(): Date {
  const ttlDays = getRefreshTokenTtlDays()
  return new Date(Date.now() + ttlDays * 24 * 60 * 60 * 1000)
}

export async function authenticateUserCredentials(
  rawEmail: string,
  password: string
): Promise<{ ok: true; user: UserRecord } | { ok: false; status: 401; error: string }> {
  const email = rawEmail.trim().toLowerCase()
  const user = await getUserByEmail(email)
  if (!user) {
    await equalizeUnknownUserTiming(password)
    return { ok: false, status: 401, error: GENERIC_LOGIN_ERROR }
  }

  if (user.locked_until && new Date(user.locked_until).getTime() > Date.now()) {
    await equalizeUnknownUserTiming(password)
    return { ok: false, status: 401, error: GENERIC_LOGIN_ERROR }
  }

  const passwordOk = await verifyPassword(user.password_hash, password)
  if (!passwordOk) {
    await recordFailedLogin(user.id, 5, 15)
    return { ok: false, status: 401, error: GENERIC_LOGIN_ERROR }
  }

  if (!user.is_active) {
    return { ok: false, status: 401, error: GENERIC_LOGIN_ERROR }
  }

  await resetLoginFailures(user.id)
  return { ok: true, user }
}

export async function rotateUserRefreshToken(rawRefreshToken: string): Promise<
  | {
      ok: true
      accessToken: string
      expiresIn: number
      nextRawRefresh: string
      user: UserRecord
      device: DeviceRecord
    }
  | { ok: false; status: 401; error: string }
> {
  const tokenHash = hashToken(rawRefreshToken.trim())
  const existing = await getRefreshTokenByHash(tokenHash)

  if (!existing) {
    return { ok: false, status: 401, error: 'Invalid refresh token' }
  }

  if (existing.revoked_at !== null) {
    const revokedAgeMs =
      typeof existing.revoked_age_ms === 'number'
        ? existing.revoked_age_ms
        : Number(existing.revoked_age_ms ?? 0)
    if (revokedAgeMs >= 10_000) {
      await revokeAllDeviceRefreshTokens(existing.device_id)
    }
    return { ok: false, status: 401, error: 'Refresh token revoked' }
  }

  if (new Date(existing.expires_at).getTime() <= Date.now()) {
    return { ok: false, status: 401, error: 'Refresh token expired' }
  }

  const [user, device] = await Promise.all([
    getUserById(existing.user_id),
    getDeviceById(existing.device_id)
  ])

  if (!user || !user.is_active || !device || device.revoked_at !== null) {
    return { ok: false, status: 401, error: 'Session is no longer active' }
  }

  const nextRawRefresh = generateOpaqueToken()
  const rotated = await rotateRefreshToken(existing.id, {
    userId: user.id,
    deviceId: device.id,
    tokenHash: hashToken(nextRawRefresh),
    expiresAt: computeRefreshExpiry()
  })

  if (!rotated) {
    return { ok: false, status: 401, error: 'Refresh token revoked' }
  }

  const { token: accessToken, expiresIn } = signAccessToken({
    sub: user.id,
    role: user.role,
    did: device.id
  })

  return {
    ok: true,
    accessToken,
    expiresIn,
    nextRawRefresh,
    user,
    device
  }
}
