// server/src/middleware/auth.ts
// JWT user authentication and role authorization middleware.

import { Request, Response, NextFunction } from 'express'
import { isSuperAdminEnabled } from '../config.js'
import { getDeviceById, getUserById, touchDevice } from '../db.js'
import { verifyAccessToken } from '../services/authService.js'
import type { AdminScopeMode, DeviceRecord, UserRole } from '../types.js'

export function isAdminLike(role?: string | null): boolean {
  return role === 'admin' || role === 'super_admin'
}

export interface AuthenticatedUser {
  id: string
  email: string
  name: string
  role: UserRole
  must_change_password: boolean
  scope_mode?: AdminScopeMode
}

export interface AuthenticatedRequest extends Request {
  user?: AuthenticatedUser
  device?: DeviceRecord
  authType?: 'jwt'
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

      if (user.role === 'super_admin' && !isSuperAdminEnabled()) {
        res.status(403).json({ error: 'Super admin feature is disabled' })
        return
      }

      if (user.status === 'blocked') {
        res.status(403).json({ code: 'ACCOUNT_BLOCKED', error: 'Account is blocked' })
        return
      }

      touchDevice(device.id).catch(() => {})
      req.user = {
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
        must_change_password: user.must_change_password,
        scope_mode: user.scope_mode ?? 'all'
      }
      req.device = device
      req.authType = 'jwt'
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
    const allowed =
      roles.includes(req.user.role) ||
      (req.user.role === 'super_admin' && roles.includes('admin'))
    if (!allowed) {
      res.status(403).json({ error: 'Forbidden: insufficient role' })
      return
    }
    next()
  }
}

export function requireExactRole(...roles: UserRole[]) {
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
