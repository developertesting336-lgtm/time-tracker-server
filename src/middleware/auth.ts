// server/src/middleware/auth.ts
// Bearer token authentication middleware for devices.

import { Request, Response, NextFunction } from 'express'
import crypto from 'crypto'
import { getDeviceByTokenHash, touchDevice } from '../db.js'
import { DeviceRecord } from '../types.js'

export interface AuthenticatedRequest extends Request {
  device?: DeviceRecord
}

export async function requireDeviceAuth(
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
    const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex')
    const device = await getDeviceByTokenHash(tokenHash)

    if (!device) {
      res.status(401).json({ error: 'Invalid or revoked device token' })
      return
    }

    // Update last seen asynchronously
    touchDevice(device.id).catch(() => {})

    req.device = device
    next()
  } catch (err) {
    res.status(500).json({ error: 'Authentication internal error' })
  }
}
