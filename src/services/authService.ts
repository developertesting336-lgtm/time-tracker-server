// server/src/services/authService.ts
// Password hashing (Argon2id), JWT signing/verification, and token hashing helpers.

import argon2 from 'argon2'
import crypto from 'crypto'
import jwt from 'jsonwebtoken'
import { getAccessTokenTtlSeconds, getJwtSecret } from '../config.js'
import type { UserRole } from '../types.js'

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

export async function verifyPassword(
  hash: string | null | undefined,
  plain: string
): Promise<boolean> {
  if (!hash || typeof hash !== 'string' || !plain) {
    return false
  }
  try {
    return await argon2.verify(hash, plain)
  } catch {
    return false
  }
}

export async function verifyUserOrDefaultPassword(
  user: { password_hash: string | null; uses_default_password?: boolean },
  plain: string,
  getDefaultHash: () => Promise<string | null>
): Promise<boolean> {
  if (user.uses_default_password) {
    const defaultHash = await getDefaultHash()
    return verifyPassword(defaultHash, plain)
  }
  return verifyPassword(user.password_hash, plain)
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
    // TODO(remove-after-release): remove 'employee' -> 'user' compatibility alias
    if (!['super_admin', 'admin', 'manager', 'user', 'employee'].includes(decoded.role)) {
      return null
    }
    const normalizedRole: UserRole =
      decoded.role === 'employee' ? 'user' : (decoded.role as UserRole)
    return {
      sub: decoded.sub,
      role: normalizedRole,
      did: decoded.did
    }
  } catch {
    return null
  }
}
