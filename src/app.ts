// server/src/app.ts
// Express application configuration and route wiring.

import express, { Express } from 'express'
import cors from 'cors'
import { getWebOrigins } from './config.js'
import { authRouter } from './routes/authRoutes.js'
import { webAuthRouter } from './routes/webAuthRoutes.js'
import { reportsRouter } from './routes/reportsRoutes.js'
import { syncRouter } from './routes/syncRoutes.js'
import { entriesRouter } from './routes/entriesRoutes.js'
import { projectsRouter } from './routes/projectsRoutes.js'
import { usersRouter } from './routes/usersRoutes.js'
import { screenshotsRouter } from './routes/screenshotsRoutes.js'
import { isUsingMemoryFallback } from './db.js'

export function createApp(): Express {
  const app = express()

  app.use(
    cors({
      origin: (origin, callback) => {
        // Desktop / non-browser requests omit Origin
        if (!origin) {
          callback(null, true)
          return
        }
        const allowedOrigins = getWebOrigins()
        callback(null, allowedOrigins.includes(origin))
      },
      credentials: true
    })
  )
  app.use(express.json({ limit: '10mb' }))

  // Health check endpoint
  app.get('/api/health', (_req, res) => {
    res.json({
      status: 'ok',
      service: 'time-tracker-server',
      db: isUsingMemoryFallback() ? 'memory' : 'postgres',
      timestamp: new Date().toISOString()
    })
  })

  // Mount API routers
  app.use('/api/auth', authRouter)
  app.use('/api/web-auth', webAuthRouter)
  app.use('/api/reports', reportsRouter)
  app.use('/api/sync', syncRouter)
  app.use('/api', entriesRouter)
  app.use('/api', projectsRouter)
  app.use('/api', usersRouter)
  app.use('/api', screenshotsRouter)

  return app
}
