// server/src/index.ts
// Main entrypoint starting the HTTP server.

import dotenv from 'dotenv'
import { createApp } from './app.js'
import { initDb } from './db.js'
import { getTrustProxySetting, validateAuthConfig } from './config.js'
import { validateScreenshotStorageConfig } from './services/screenshotStorage.js'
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
  app.listen(PORT, () => {
    logInfo('server', `Time Tracker sync server listening on http://localhost:${PORT}`)
  })
}

startServer().catch((err) => {
  logError('server', 'Fatal server error', err)
  process.exit(1)
})
