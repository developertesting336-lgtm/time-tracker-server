// server/src/middleware/auth.ts
// JWT + legacy device Bearer token authentication and role authorization middleware.

import { Request, Response, NextFunction } from 'express'
import {
  getDeviceById,
  getDeviceByTokenHash,
  getUserById,
  isUsingMemoryFallback,
  touchDevice
} from '../db.js'
import { isLegacyDeviceAuthEnabled } from '../config.js'
import { hashToken, verifyAccessToken } from '../services/authService.js'
import type { DeviceRecord, UserRole } from '../types.js'

export interface AuthenticatedUser {
  id: string
  email: string
  name: string
  role: UserRole
  must_change_password: boolean
}

export interface AuthenticatedRequest extends Request {
  user?: AuthenticatedUser
  device?: DeviceRecord
  authType?: 'jwt' | 'legacy_device'
}

export async function requireAuth(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  const authHeader = req.headers.authorization
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    res.status(401).json({ error: 'Missing or malformed Authorization header (expected Bearer token)' })
    return
  }

  const rawToken = authHeader.slice(7).trim()
  if (!rawToken) {
    res.status(401).json({ error: 'Empty Bearer token provided' })
    return
  }

  try {
    // 1. Try user JWT authentication (Postgres-backed)
    if (!isUsingMemoryFallback()) {
      const claims = verifyAccessToken(rawToken)
      if (claims) {
        const [user, device] = await Promise.all([
          getUserById(claims.sub),
          getDeviceById(claims.did)
        ])

        if (!user || !user.is_active || !device || device.revoked_at !== null || device.user_id !== user.id) {
          res.status(401).json({ error: 'Invalid or revoked session' })
          return
        }

        touchDevice(device.id).catch(() => {})
        req.user = {
          id: user.id,
          email: user.email,
          name: user.name,
          role: user.role,
          must_change_password: user.must_change_password
        }
        req.device = device
        req.authType = 'jwt'
        next()
        return
      }
    }

    // 2. Fallback to legacy device Bearer token only when enabled
    if (isLegacyDeviceAuthEnabled()) {
      const tokenHash = hashToken(rawToken)
      const device = await getDeviceByTokenHash(tokenHash)

      if (!device || device.revoked_at !== null) {
        res.status(401).json({ error: 'Invalid or revoked device token' })
        return
      }

      if (device.user_id && !isUsingMemoryFallback()) {
        const user = await getUserById(device.user_id)
        if (!user || !user.is_active) {
          res.status(401).json({ error: 'Invalid or revoked device token' })
          return
        }
        req.user = {
          id: user.id,
          email: user.email,
          name: user.name,
          role: user.role,
          must_change_password: user.must_change_password
        }
      }

      touchDevice(device.id).catch(() => {})
      req.device = device
      req.authType = 'legacy_device'
      next()
      return
    }

    res.status(401).json({ error: 'Invalid or expired token' })
  } catch {
    res.status(500).json({ error: 'Authentication internal error' })
  }
}

export function requireRole(...roles: UserRole[]) {
  return (req: AuthenticatedRequest, res: Response, next: NextFunction): void => {
    if (!req.user) {
      res.status(401).json({ error: 'User authentication required' })
      return
    }
    if (!roles.includes(req.user.role)) {
      res.status(403).json({ error: 'Forbidden: insufficient role' })
      return
    }
    next()
  }
}

export const requireDeviceAuth = requireAuth
