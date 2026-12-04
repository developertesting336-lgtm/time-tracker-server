// server/src/routes/authRoutes.ts
// User login/refresh/logout/password routes and gated legacy device registration.

import { Router, Request, Response } from 'express'
import rateLimit, { ipKeyGenerator } from 'express-rate-limit'
import {
  ChangePasswordSchema,
  LoginSchema,
  LogoutSchema,
  RefreshSchema
} from '../types.js'
import {
  createRefreshToken,
  findOrCreateUserDevice,
  getDefaultPasswordHash,
  getDeviceById,
  getRefreshTokenByHash,
  getUserByEmail,
  getUserById,
  isUsingMemoryFallback,
  recordFailedLogin,
  resetLoginFailures,
  revokeAllDeviceRefreshTokens,
  revokeRefreshTokenByHash,
  rotateRefreshToken,
  updateUserPasswordAndRevokeOtherTokens
} from '../db.js'
import {
  getRefreshTokenTtlDays,
  isSuperAdminEnabled
} from '../config.js'
import {
  equalizeUnknownUserTiming,
  generateOpaqueToken,
  hashPassword,
  hashToken,
  signAccessToken,
  verifyUserOrDefaultPassword
} from '../services/authService.js'
import { AuthenticatedRequest, requireAuth } from '../middleware/auth.js'

export const authRouter = Router()

const authIpLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many authentication attempts, please try again later' }
})

const loginIpEmailLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 15,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req: Request): string => {
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : ''
    return `${ipKeyGenerator(req.ip || '127.0.0.1')}:${email}`
  },
  message: { error: 'Too many login attempts for this account, please try again later' }
})

const GENERIC_LOGIN_ERROR = 'Invalid email or password'

function computeRefreshExpiry(): Date {
  const ttlDays = getRefreshTokenTtlDays()
  return new Date(Date.now() + ttlDays * 24 * 60 * 60 * 1000)
}

/**
 * POST /api/auth/login
 */
authRouter.post('/login', authIpLimiter, loginIpEmailLimiter, async (req: Request, res: Response): Promise<void> => {
  if (isUsingMemoryFallback()) {
    res.status(503).json({ error: 'Authentication is unavailable in memory-fallback mode' })
    return
  }

  const parseResult = LoginSchema.safeParse(req.body)
  if (!parseResult.success) {
    res.status(400).json({
      error: 'Invalid login payload',
      details: parseResult.error.format()
    })
    return
  }

  const email = parseResult.data.email.trim().toLowerCase()
  const { password, device } = parseResult.data

  try {
    const user = await getUserByEmail(email)
    if (!user) {
      await equalizeUnknownUserTiming(password)
      res.status(401).json({ error: GENERIC_LOGIN_ERROR })
      return
    }

    if (user.locked_until && new Date(user.locked_until).getTime() > Date.now()) {
      await equalizeUnknownUserTiming(password)
      res.status(401).json({ error: GENERIC_LOGIN_ERROR })
      return
    }

    const passwordOk = await verifyUserOrDefaultPassword(user, password, getDefaultPasswordHash)
    if (!passwordOk) {
      await recordFailedLogin(user.id, 5, 15)
      res.status(401).json({ error: GENERIC_LOGIN_ERROR })
      return
    }

    if (!user.is_active) {
      res.status(401).json({ error: GENERIC_LOGIN_ERROR })
      return
    }

    if (user.role === 'super_admin' && !isSuperAdminEnabled()) {
      res.status(401).json({ error: GENERIC_LOGIN_ERROR })
      return
    }

    if (user.status === 'blocked') {
      res.status(403).json({ code: 'ACCOUNT_BLOCKED', error: 'Account is blocked' })
      return
    }

    await resetLoginFailures(user.id)

    const boundDevice = await findOrCreateUserDevice(user.id, device)
    const { token: accessToken, expiresIn } = signAccessToken({
      sub: user.id,
      role: user.role,
      did: boundDevice.id
    })

    const rawRefreshToken = generateOpaqueToken()
    await createRefreshToken({
      userId: user.id,
      deviceId: boundDevice.id,
      tokenHash: hashToken(rawRefreshToken),
      expiresAt: computeRefreshExpiry()
    })

    res.json({
      access_token: accessToken,
      refresh_token: rawRefreshToken,
      expires_in: expiresIn,
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role
      },
      device_id: boundDevice.id
    })
  } catch (err) {
    console.error('[authRoutes] Login error:', err instanceof Error ? err.message : String(err))
    res.status(500).json({ error: 'Authentication failed' })
  }
})

/**
 * POST /api/auth/refresh
 */
authRouter.post('/refresh', authIpLimiter, async (req: Request, res: Response): Promise<void> => {
  if (isUsingMemoryFallback()) {
    res.status(503).json({ error: 'Token refresh is unavailable in memory-fallback mode' })
    return
  }

  const parseResult = RefreshSchema.safeParse(req.body)
  if (!parseResult.success) {
    res.status(400).json({ error: 'Invalid refresh payload' })
    return
  }

  try {
    const tokenHash = hashToken(parseResult.data.refresh_token.trim())
    const existing = await getRefreshTokenByHash(tokenHash)

    if (!existing) {
      res.status(401).json({ error: 'Invalid refresh token' })
      return
    }

    // Reuse detection with 10-second grace window for concurrent refresh races
    if (existing.revoked_at !== null) {
      const revokedAgeMs =
        typeof existing.revoked_age_ms === 'number'
          ? existing.revoked_age_ms
          : Number(existing.revoked_age_ms ?? 0)
      if (revokedAgeMs >= 10_000) {
        await revokeAllDeviceRefreshTokens(existing.device_id)
      }
      res.status(401).json({ error: 'Refresh token revoked' })
      return
    }

    if (new Date(existing.expires_at).getTime() <= Date.now()) {
      res.status(401).json({ error: 'Refresh token expired' })
      return
    }

    const [user, device] = await Promise.all([
      getUserById(existing.user_id),
      getDeviceById(existing.device_id)
    ])

    if (!user || !user.is_active || !device || device.revoked_at !== null) {
      res.status(401).json({ error: 'Session is no longer active' })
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

    const nextRawRefresh = generateOpaqueToken()
    const rotated = await rotateRefreshToken(existing.id, {
      userId: user.id,
      deviceId: device.id,
      tokenHash: hashToken(nextRawRefresh),
      expiresAt: computeRefreshExpiry()
    })

    if (!rotated) {
      // Lost a concurrent race on the same token (within grace window); do not revoke device
      res.status(401).json({ error: 'Refresh token revoked' })
      return
    }

    const { token: accessToken, expiresIn } = signAccessToken({
      sub: user.id,
      role: user.role,
      did: device.id
    })

    res.json({
      access_token: accessToken,
      refresh_token: nextRawRefresh,
      expires_in: expiresIn,
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role
      },
      device_id: device.id
    })
  } catch (err) {
    console.error('[authRoutes] Refresh error:', err instanceof Error ? err.message : String(err))
    res.status(500).json({ error: 'Failed to refresh token' })
  }
})

/**
 * POST /api/auth/logout
 */
authRouter.post('/logout', async (req: Request, res: Response): Promise<void> => {
  if (isUsingMemoryFallback()) {
    res.status(503).json({ error: 'Logout is unavailable in memory-fallback mode' })
    return
  }

  const parseResult = LogoutSchema.safeParse(req.body ?? {})
  if (!parseResult.success) {
    res.status(400).json({ error: 'Invalid logout payload' })
    return
  }

  try {
    if (parseResult.data.refresh_token) {
      await revokeRefreshTokenByHash(hashToken(parseResult.data.refresh_token.trim()))
    }
    res.json({ success: true })
  } catch (err) {
    console.error('[authRoutes] Logout error:', err instanceof Error ? err.message : String(err))
    res.status(500).json({ error: 'Failed to log out' })
  }
})

/**
 * GET /api/auth/me
 */
authRouter.get('/me', requireAuth, (req: AuthenticatedRequest, res: Response): void => {
  if (isUsingMemoryFallback()) {
    res.status(503).json({ error: 'User profile is unavailable in memory-fallback mode' })
    return
  }
  if (!req.user) {
    res.status(401).json({ error: 'User authentication required' })
    return
  }

  res.json({
    user: req.user,
    device: {
      id: req.device?.id,
      name: req.device?.device_name,
      platform: req.device?.platform
    }
  })
})

/**
 * POST /api/auth/change-password
 */
authRouter.post(
  '/change-password',
  requireAuth,
  async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    if (isUsingMemoryFallback()) {
      res.status(503).json({ error: 'Password change is unavailable in memory-fallback mode' })
      return
    }
    if (!req.user) {
      res.status(401).json({ error: 'User authentication required' })
      return
    }

    const parseResult = ChangePasswordSchema.safeParse(req.body)
    if (!parseResult.success) {
      res.status(400).json({
        error: 'Invalid password change payload',
        details: parseResult.error.format()
      })
      return
    }

    try {
      const user = await getUserById(req.user.id)
      if (!user || !user.is_active) {
        res.status(401).json({ error: 'User not found or inactive' })
        return
      }

      const ok = await verifyUserOrDefaultPassword(
        user,
        parseResult.data.current_password,
        getDefaultPasswordHash
      )
      if (!ok) {
        res.status(401).json({ error: 'Current password is incorrect' })
        return
      }

      const nextHash = await hashPassword(parseResult.data.new_password)
      await updateUserPasswordAndRevokeOtherTokens(user.id, nextHash, req.device?.id)
      res.json({ success: true })
    } catch (err) {
      console.error(
        '[authRoutes] Change password error:',
        err instanceof Error ? err.message : String(err)
      )
      res.status(500).json({ error: 'Failed to change password' })
    }
  }
)

/**
 * Endpoint to verify whether a Bearer token is currently valid.
 */
authRouter.get('/verify', requireAuth, (req: AuthenticatedRequest, res: Response): void => {
  res.json({
    authenticated: true,
    device: {
      id: req.device?.id,
      name: req.device?.device_name,
      platform: req.device?.platform
    }
  })
})
