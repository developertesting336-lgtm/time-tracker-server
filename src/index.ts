// server/src/index.ts
// Main entrypoint starting the HTTP server.

import dotenv from 'dotenv'
import { createApp } from './app.js'
import { initDb } from './db.js'
import { validateAuthConfig } from './config.js'
import { validateScreenshotStorageConfig } from './services/screenshotStorage.js'

dotenv.config()

const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 3000

async function startServer(): Promise<void> {
  validateAuthConfig()
  validateScreenshotStorageConfig()
  await initDb()

  const app = createApp()
  app.listen(PORT, () => {
    console.log(`[server] Time Tracker sync server listening on http://localhost:${PORT}`)
  })
}

startServer().catch((err) => {
  console.error('[server] Fatal server error:', err)
  process.exit(1)
})
