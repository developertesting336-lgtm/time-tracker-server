// server/src/routes/webAuthRoutes.ts
// Additive cookie-based web dashboard authentication routes (/api/web-auth/*).

import { Router, Request, Response, CookieOptions } from 'express'
import rateLimit from 'express-rate-limit'
import { WebLoginSchema } from '../types.js'
import {
  createRefreshToken,
  findOrCreateUserDevice,
  isUsingMemoryFallback,
  revokeRefreshTokenByHash
} from '../db.js'
import {
  authenticateUserCredentials,
  computeRefreshExpiry,
  generateOpaqueToken,
  hashToken,
  rotateUserRefreshToken,
  signAccessToken
} from '../services/authService.js'
import { AuthenticatedRequest, requireAuth, requireRole } from '../middleware/auth.js'

export const webAuthRouter = Router()

const WEB_REFRESH_COOKIE = 'tt_web_refresh'

const webAuthLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many authentication attempts, please try again later' }
})

function getCookieOptions(): CookieOptions {
  return {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    path: '/api/web-auth'
  }
}

function parseCookie(cookieHeader: string | undefined, name: string): string | null {
  if (!cookieHeader) return null
  const parts = cookieHeader.split(';')
  for (const part of parts) {
    const eqIdx = part.indexOf('=')
    if (eqIdx === -1) continue
    const key = part.slice(0, eqIdx).trim()
    if (key === name) {
      const rawVal = part.slice(eqIdx + 1).trim()
      try {
        return decodeURIComponent(rawVal)
      } catch {
        return rawVal
      }
    }
  }
  return null
}

function hasCsrfHeader(req: Request): boolean {
  const val = req.headers['x-requested-with']
  return typeof val === 'string' && val.trim().length > 0
}

/**
 * POST /api/web-auth/login
 * Issues short-lived access_token in JSON and httpOnly refresh cookie scoped to /api/web-auth.
 * Restricted to admin and manager roles.
 */
webAuthRouter.post('/login', webAuthLimiter, async (req: Request, res: Response): Promise<void> => {
  if (isUsingMemoryFallback()) {
    res.status(503).json({ error: 'Authentication is unavailable in memory-fallback mode' })
    return
  }

  const parseResult = WebLoginSchema.safeParse(req.body)
  if (!parseResult.success) {
    res.status(400).json({ error: 'Invalid login payload', details: parseResult.error.format() })
    return
  }

  try {
    const authResult = await authenticateUserCredentials(
      parseResult.data.email,
      parseResult.data.password
    )
    if (!authResult.ok) {
      res.status(authResult.status).json({ error: authResult.error })
      return
    }

    const { user } = authResult
    if (user.role !== 'admin' && user.role !== 'manager') {
      res.status(403).json({
        error: 'Web dashboard access is restricted to admin and manager accounts'
      })
      return
    }

    const boundDevice = await findOrCreateUserDevice(user.id, {
      name: 'Web Dashboard',
      platform: 'web',
      hostname: 'browser'
    })

    const { token: accessToken, expiresIn } = signAccessToken({
      sub: user.id,
      role: user.role,
      did: boundDevice.id
    })

    const rawRefreshToken = generateOpaqueToken()
    const expiresAt = computeRefreshExpiry()
    await createRefreshToken({
      userId: user.id,
      deviceId: boundDevice.id,
      tokenHash: hashToken(rawRefreshToken),
      expiresAt
    })

    res.cookie(WEB_REFRESH_COOKIE, rawRefreshToken, {
      ...getCookieOptions(),
      expires: expiresAt
    })

    res.json({
      access_token: accessToken,
      expires_in: expiresIn,
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
        must_change_password: user.must_change_password
      }
    })
  } catch (err) {
    console.error('[webAuthRoutes] Login error:', err instanceof Error ? err.message : String(err))
    res.status(500).json({ error: 'Authentication failed' })
  }
})

/**
 * POST /api/web-auth/refresh
 * Requires X-Requested-With CSRF header and httpOnly refresh cookie.
 */
webAuthRouter.post('/refresh', webAuthLimiter, async (req: Request, res: Response): Promise<void> => {
  if (!hasCsrfHeader(req)) {
    res.status(403).json({ error: 'Missing required X-Requested-With header' })
    return
  }

  if (isUsingMemoryFallback()) {
    res.status(503).json({ error: 'Token refresh is unavailable in memory-fallback mode' })
    return
  }

  const rawCookie = parseCookie(req.headers.cookie, WEB_REFRESH_COOKIE)
  if (!rawCookie) {
    res.status(401).json({ error: 'Missing refresh cookie' })
    return
  }

  try {
    const rotated = await rotateUserRefreshToken(rawCookie)
    if (!rotated.ok) {
      res.status(rotated.status).json({ error: rotated.error })
      return
    }

    if (rotated.user.role !== 'admin' && rotated.user.role !== 'manager') {
      res.clearCookie(WEB_REFRESH_COOKIE, getCookieOptions())
      res.status(403).json({
        error: 'Web dashboard access is restricted to admin and manager accounts'
      })
      return
    }

    res.cookie(WEB_REFRESH_COOKIE, rotated.nextRawRefresh, {
      ...getCookieOptions(),
      expires: computeRefreshExpiry()
    })

    res.json({
      access_token: rotated.accessToken,
      expires_in: rotated.expiresIn,
      user: {
        id: rotated.user.id,
        email: rotated.user.email,
        name: rotated.user.name,
        role: rotated.user.role,
        must_change_password: rotated.user.must_change_password
      }
    })
  } catch (err) {
    console.error('[webAuthRoutes] Refresh error:', err instanceof Error ? err.message : String(err))
    res.status(500).json({ error: 'Failed to refresh token' })
  }
})

/**
 * POST /api/web-auth/logout
 * Requires X-Requested-With CSRF header. Revokes refresh cookie token and clears cookie.
 */
webAuthRouter.post('/logout', async (req: Request, res: Response): Promise<void> => {
  if (!hasCsrfHeader(req)) {
    res.status(403).json({ error: 'Missing required X-Requested-With header' })
    return
  }

  if (isUsingMemoryFallback()) {
    res.status(503).json({ error: 'Logout is unavailable in memory-fallback mode' })
    return
  }

  try {
    const rawCookie = parseCookie(req.headers.cookie, WEB_REFRESH_COOKIE)
    if (rawCookie) {
      await revokeRefreshTokenByHash(hashToken(rawCookie.trim()))
    }
    res.clearCookie(WEB_REFRESH_COOKIE, getCookieOptions())
    res.json({ success: true })
  } catch (err) {
    console.error('[webAuthRoutes] Logout error:', err instanceof Error ? err.message : String(err))
    res.status(500).json({ error: 'Failed to log out' })
  }
})

/**
 * GET /api/web-auth/me
 */
webAuthRouter.get(
  '/me',
  requireAuth,
  requireRole('admin', 'manager'),
  (req: AuthenticatedRequest, res: Response): void => {
    if (isUsingMemoryFallback()) {
      res.status(503).json({ error: 'User profile is unavailable in memory-fallback mode' })
      return
    }
    res.json({ user: req.user })
  }
)
