// server/src/middleware/errorHandlers.ts
// HTTP request logger, 404 JSON handler, and global Express error handler.

import { NextFunction, Request, Response } from 'express'
import { AuthenticatedRequest } from './auth.js'
import { logError, logInfo, logWarn } from '../utils/logger.js'

function getCleanPath(req: Request): string {
  const raw = req.originalUrl || req.url || '/'
  return raw.split('?')[0]
}

export function requestLogger(req: Request, res: Response, next: NextFunction): void {
  const startMs = Date.now()
  const method = req.method
  const path = getCleanPath(req)

  res.on('finish', () => {
    const durationMs = Date.now() - startMs
    const status = res.statusCode
    const user = (req as AuthenticatedRequest).user
    const userPart = user ? `user=${user.id} role=${user.role}` : 'user=anon role=none'
    const line = `${method} ${path} ${status} ${durationMs}ms ${userPart}`

    if (status >= 500) {
      logError('http', line)
    } else if (status >= 400) {
      logWarn('http', line)
    } else if (process.env.NODE_ENV !== 'production') {
      logInfo('http', line)
    }
  })

  next()
}

export function notFoundHandler(req: Request, res: Response): void {
  const path = getCleanPath(req)
  logWarn('http', `Route not found: ${req.method} ${path}`)
  res.status(404).json({ error: `Not found: ${req.method} ${path}` })
}

export function globalErrorHandler(
  err: unknown,
  req: Request,
  res: Response,
  _next: NextFunction
): void {
  const path = getCleanPath(req)
  const errObj = err instanceof Error ? err : new Error(String(err))
  const rawStatus =
    typeof (err as { status?: unknown })?.status === 'number'
      ? (err as { status: number }).status
      : typeof (err as { statusCode?: unknown })?.statusCode === 'number'
        ? (err as { statusCode: number }).statusCode
        : 500
  const status = rawStatus >= 400 && rawStatus < 600 ? rawStatus : 500

  logError('http', `Unhandled error on ${req.method} ${path} -> HTTP ${status}`, errObj)

  if (res.headersSent) {
    return
  }

  const clientMessage = status >= 500 ? 'Internal server error' : errObj.message || 'Request error'
  res.status(status).json({ error: clientMessage })
}
