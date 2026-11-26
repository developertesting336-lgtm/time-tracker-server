// server/src/routes/authRoutes.ts
// Device registration and authentication endpoints.

import { Router, Request, Response } from 'express'
import crypto from 'crypto'
import { RegisterDeviceSchema } from '../types.js'
import { createDevice } from '../db.js'
import { requireDeviceAuth, AuthenticatedRequest } from '../middleware/auth.js'

export const authRouter = Router()

/**
 * Registers a new device, generates a cryptographically secure token,
 * stores the token's SHA-256 hash in the database, and returns the raw token to the client.
 */
authRouter.post('/register-device', async (req: Request, res: Response): Promise<void> => {
  const parseResult = RegisterDeviceSchema.safeParse(req.body)
  if (!parseResult.success) {
    res.status(400).json({
      error: 'Invalid device registration data',
      details: parseResult.error.format()
    })
    return
  }

  const { device_name, platform, hostname } = parseResult.data

  try {
    const rawToken = crypto.randomBytes(32).toString('hex')
    const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex')

    const device = await createDevice({
      device_name,
      platform,
      hostname,
      token_hash: tokenHash
    })

    res.status(201).json({
      success: true,
      token: rawToken,
      device_id: device.id,
      device_name: device.device_name
    })
  } catch (err) {
    console.error('[authRoutes] Error registering device:', err)
    res.status(500).json({ error: 'Failed to register device' })
  }
})

/**
 * Endpoint to verify whether a Bearer token is currently valid.
 */
authRouter.get('/verify', requireDeviceAuth, (req: AuthenticatedRequest, res: Response): void => {
  res.json({
    authenticated: true,
    device: {
      id: req.device?.id,
      name: req.device?.device_name,
      platform: req.device?.platform
    }
  })
})
