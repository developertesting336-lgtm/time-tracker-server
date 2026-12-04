// server/scripts/purge-screenshots.ts
// Retention purge script for screenshots older than SCREENSHOT_RETENTION_DAYS.

import dotenv from 'dotenv'
import { getPool, initDb } from '../src/db.js'
import {
  expireStaleScreenshotRequests,
  purgeExpiredScreenshots
} from '../src/services/screenshotsService.js'

dotenv.config()

async function main(): Promise<void> {
  await initDb()
  const result = await purgeExpiredScreenshots()
  const expiredRequests = await expireStaleScreenshotRequests()
  console.log(
    `[purge-screenshots] Deleted ${result.deletedCount} expired screenshots and marked ${expiredRequests} stale requests expired.`
  )
  const pool = getPool()
  if (pool) {
    await pool.end()
  }
}

main().catch((err) => {
  console.error('[purge-screenshots] Failed:', err instanceof Error ? err.message : String(err))
  process.exit(1)
})
