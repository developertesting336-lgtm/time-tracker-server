// server/scripts/seed-super-admin.ts
// Idempotent CLI script to seed the initial super_admin user from environment variables.
// Never logs passwords or raw secrets.

import dotenv from 'dotenv'
import { createUser, getPool, getUserByEmail, initDb, isUsingMemoryFallback } from '../src/db.js'
import { hashPassword } from '../src/services/authService.js'

async function main(): Promise<void> {
  dotenv.config()

  const email = process.env.SUPER_ADMIN_EMAIL?.trim().toLowerCase()
  const password = process.env.SUPER_ADMIN_PASSWORD
  const name = process.env.SUPER_ADMIN_NAME?.trim() || 'Super Admin'

  if (!email) {
    console.error('[seed-super-admin] SUPER_ADMIN_EMAIL env var is required.')
    process.exit(1)
  }

  if (!password || password.length < 12) {
    console.error(
      '[seed-super-admin] SUPER_ADMIN_PASSWORD env var is required and must be at least 12 characters.'
    )
    process.exit(1)
  }

  await initDb()
  try {
    if (isUsingMemoryFallback() || !getPool()) {
      throw new Error('[seed-super-admin] PostgreSQL connection is required.')
    }

    const existing = await getUserByEmail(email)
    if (existing) {
      if (existing.role === 'super_admin') {
        console.log(`[seed-super-admin] Super admin already exists for ${existing.email} (id=${existing.id}).`)
        return
      }
      throw new Error(
        `[seed-super-admin] User ${existing.email} already exists with role '${existing.role}'. Aborting.`
      )
    }

    const passwordHash = await hashPassword(password)
    const created = await createUser({
      email,
      name,
      passwordHash,
      role: 'super_admin',
      mustChangePassword: true
    })

    console.log(`[seed-super-admin] Seeded super_admin user ${created.email} (id=${created.id}).`)
  } finally {
    await getPool()?.end()
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err))
  process.exit(1)
})
