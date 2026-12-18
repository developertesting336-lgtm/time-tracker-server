// server/src/socket.ts
// Single-instance Socket.IO server mounted alongside Express on /socket.io.
// Note: Scaling to multiple server instances would require a shared adapter (e.g. @socket.io/redis-adapter).

import type { Server as HttpServer } from 'node:http'
import { Server as SocketIOServer, type Socket } from 'socket.io'
import { getWebOrigins } from './config.js'
import { getUserById } from './db.js'
import { verifyAccessToken } from './services/authService.js'
import { logError, logInfo, logWarn } from './utils/logger.js'

const MAX_SOCKETS_PER_USER = 5

let ioInstance: SocketIOServer | null = null

export function getUserRoom(userId: string): string {
  return `user:${userId}`
}

export function initSocketServer(httpServer: HttpServer): SocketIOServer {
  if (ioInstance) {
    return ioInstance
  }

  const io = new SocketIOServer(httpServer, {
    path: '/socket.io',
    cors: {
      origin: (origin, callback) => {
        if (!origin) {
          callback(null, true)
          return
        }
        const allowedOrigins = getWebOrigins()
        callback(null, allowedOrigins.includes(origin))
      },
      credentials: true
    }
  })

  io.use(async (socket: Socket, next) => {
    try {
      const authObj = socket.handshake.auth as { token?: unknown } | undefined
      const rawToken = typeof authObj?.token === 'string' ? authObj.token.trim() : ''
      if (!rawToken) {
        next(new Error('Unauthorized: missing token'))
        return
      }

      const payload = verifyAccessToken(rawToken)
      if (!payload || !payload.sub) {
        next(new Error('Unauthorized: invalid or expired token'))
        return
      }

      const user = await getUserById(payload.sub)
      if (!user || !user.is_active) {
        next(new Error('Unauthorized: account inactive'))
        return
      }

      const existing = await io.in(getUserRoom(user.id)).fetchSockets()
      if (existing.length >= MAX_SOCKETS_PER_USER) {
        next(new Error('Too many active socket connections'))
        return
      }

      socket.data.userId = user.id
      const claims = payload as { exp?: unknown }
      socket.data.tokenExp = typeof claims.exp === 'number' ? claims.exp : undefined
      next()
    } catch {
      next(new Error('Unauthorized: authentication failed'))
    }
  })

  io.on('connection', (socket: Socket) => {
    const userId = String(socket.data.userId ?? '')
    if (!userId) {
      socket.disconnect(true)
      return
    }

    void socket.join(getUserRoom(userId))
    logInfo('socket', `User ${userId} connected (${socket.id})`)

    let expiryTimer: ReturnType<typeof setTimeout> | null = null
    const tokenExp = socket.data.tokenExp as number | undefined
    if (typeof tokenExp === 'number' && Number.isFinite(tokenExp)) {
      const msUntilExpiry = Math.max(0, tokenExp * 1000 - Date.now())
      // Clamp to 32-bit signed int max (~24.8 days) for Node setTimeout
      const clampedMs = Math.min(msUntilExpiry, 2_147_483_647)
      expiryTimer = setTimeout(() => {
        logWarn('socket', `Disconnecting socket ${socket.id} for user ${userId}: JWT expired`)
        socket.disconnect(true)
      }, clampedMs)
      expiryTimer.unref?.()
    }

    socket.on('disconnect', () => {
      if (expiryTimer) {
        clearTimeout(expiryTimer)
        expiryTimer = null
      }
    })
  })

  ioInstance = io
  return io
}

export function emitToUserRoom(userId: string, event: string, payload: unknown): void {
  if (!ioInstance) return
  try {
    ioInstance.to(getUserRoom(userId)).emit(event, payload)
  } catch (err) {
    logError('socket', `Failed to emit ${event} to user ${userId}`, err)
  }
}

export async function disconnectUserSockets(userId: string): Promise<void> {
  if (!ioInstance) return
  try {
    const sockets = await ioInstance.in(getUserRoom(userId)).fetchSockets()
    for (const s of sockets) {
      s.disconnect(true)
    }
  } catch (err) {
    logError('socket', `Failed to disconnect sockets for user ${userId}`, err)
  }
}

export async function closeSocketServer(): Promise<void> {
  if (!ioInstance) return
  const current = ioInstance
  ioInstance = null
  await new Promise<void>((resolve) => {
    current.close(() => resolve())
  })
}
