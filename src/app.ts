// server/src/app.ts
// Express application configuration and route wiring.

import express, { Express } from 'express'
import cors from 'cors'
import { authRouter } from './routes/authRoutes.js'
import { syncRouter } from './routes/syncRoutes.js'
import { entriesRouter } from './routes/entriesRoutes.js'
import { projectsRouter } from './routes/projectsRoutes.js'
import { usersRouter } from './routes/usersRoutes.js'
import { screenshotsRouter } from './routes/screenshotsRoutes.js'
import { reportsRouter } from './routes/reportsRoutes.js'
import { adminsRouter } from './routes/adminsRoutes.js'
import { superAdminRouter } from './routes/superAdminRoutes.js'
import { getTrustProxySetting, isSuperAdminEnabled } from './config.js'
import { isUsingMemoryFallback } from './db.js'
import {
  globalErrorHandler,
  notFoundHandler,
  requestLogger
} from './middleware/errorHandlers.js'

export function createApp(): Express {
  const app = express()
  app.set('trust proxy', getTrustProxySetting())

  app.use(requestLogger)
  app.use(cors())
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
  app.use('/api/sync', syncRouter)
  app.use('/api', entriesRouter)
  app.use('/api', projectsRouter)
  app.use('/api', screenshotsRouter)
  app.use('/api', usersRouter)
  app.use('/api/reports', reportsRouter)
  if (isSuperAdminEnabled()) {
    app.use('/api/admins', adminsRouter)
    app.use('/api/super-admin', superAdminRouter)
  }

  app.use(notFoundHandler)
  app.use(globalErrorHandler)

  return app
}
