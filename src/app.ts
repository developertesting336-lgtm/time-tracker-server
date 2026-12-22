// server/src/app.ts
// Express application configuration and route wiring.

import express, { Express } from 'express'
import cors from 'cors'
import { getTrustProxySetting, getWebOrigins, isSuperAdminEnabled } from './config.js'
import { authRouter } from './routes/authRoutes.js'
import { webAuthRouter } from './routes/webAuthRoutes.js'
import { reportsRouter } from './routes/reportsRoutes.js'
import { syncRouter } from './routes/syncRoutes.js'
import { entriesRouter } from './routes/entriesRoutes.js'
import { projectsRouter } from './routes/projectsRoutes.js'
import { projectsAdminRouter } from './routes/projectsAdminRoutes.js'
import { attendanceRouter } from './routes/attendanceRoutes.js'
import { analyticsRouter } from './routes/analyticsRoutes.js'
import { aiRouter } from './routes/aiRoutes.js'
import { leaveRouter } from './routes/leaveRoutes.js'
import { meetingRouter } from './routes/meetingRoutes.js'
import { notificationRouter } from './routes/notificationRoutes.js'
import { announcementRouter } from './routes/announcementRoutes.js'
import { usersRouter } from './routes/usersRoutes.js'
import { tasksRouter } from './routes/tasksRoutes.js'
import { screenshotsRouter } from './routes/screenshotsRoutes.js'
import { activityCategoryRouter } from './routes/activityCategoryRoutes.js'
import { adminsRouter } from './routes/adminsRoutes.js'
import { superAdminRouter } from './routes/superAdminRoutes.js'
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
  app.use('/api', projectsAdminRouter)
  app.use('/api', projectsRouter)
  app.use('/api', screenshotsRouter)
  app.use('/api', activityCategoryRouter)
  app.use('/api', attendanceRouter)
  app.use('/api', analyticsRouter)
  app.use('/api', aiRouter)
  app.use('/api', leaveRouter)
  app.use('/api', notificationRouter)
  app.use('/api', announcementRouter)
  app.use('/api', meetingRouter)
  app.use('/api', tasksRouter)
  app.use('/api', usersRouter)
  if (isSuperAdminEnabled()) {
    app.use('/api/admins', adminsRouter)
    app.use('/api/super-admin', superAdminRouter)
  }

  app.use(notFoundHandler)
  app.use(globalErrorHandler)

  return app
}
