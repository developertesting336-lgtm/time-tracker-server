// server/src/index.ts
// Main entrypoint starting the HTTP server.

import http from 'node:http'
import dotenv from 'dotenv'
import { createApp } from './app.js'
import { initDb } from './db.js'
import { getTrustProxySetting, validateAuthConfig } from './config.js'
import { cleanupOldNotifications } from './services/notificationService.js'
import { startAnnouncementScheduler } from './services/announcementService.js'
import { validateScreenshotStorageConfig } from './services/screenshotStorage.js'
import { initSocketServer } from './socket.js'
import { logError, logInfo } from './utils/logger.js'

dotenv.config()

const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 3000

process.on('unhandledRejection', (reason) => {
  logError('process', 'Unhandled promise rejection', reason)
})

process.on('uncaughtException', (err) => {
  logError('process', 'Uncaught exception', err)
  process.exit(1)
})

async function startServer(): Promise<void> {
  validateAuthConfig()
  const trustProxy = getTrustProxySetting()
  logInfo('server', `Configured Express trust proxy = ${String(trustProxy)}`)
  validateScreenshotStorageConfig()
  await initDb()

  const app = createApp()
  const httpServer = http.createServer(app)
  initSocketServer(httpServer)

  void cleanupOldNotifications()
  const cleanupTimer = setInterval(() => {
    void cleanupOldNotifications()
  }, 24 * 60 * 60 * 1000)
  cleanupTimer.unref?.()

  let stopAnnouncementScheduler: (() => void) | null = null
  httpServer.listen(PORT, () => {
    logInfo('server', `Time Tracker sync server listening on http://localhost:${PORT}`)
    stopAnnouncementScheduler = startAnnouncementScheduler(60_000)
  })

  for (const sig of ['SIGINT', 'SIGTERM'] as const) {
    process.on(sig, () => {
      stopAnnouncementScheduler?.()
      clearInterval(cleanupTimer)
      httpServer.close(() => process.exit(0))
    })
  }
}

startServer().catch((err) => {
  logError('server', 'Fatal server error', err)
  process.exit(1)
})
