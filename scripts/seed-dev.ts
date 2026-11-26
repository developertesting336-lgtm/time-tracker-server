// server/scripts/seed-dev.ts
// Dev-only idempotent user seed script. Never run automatically at server start.

import dotenv from 'dotenv'
import { pathToFileURL } from 'url'
import { createUser, getPool, getUserByEmail, initDb, isUsingMemoryFallback } from '../src/db.js'
import { hashPassword } from '../src/services/authService.js'
import type { UserRole } from '../src/types.js'

const DEV_USERS: Array<{ email: string; name: string; role: UserRole }> = [
  { email: 'admin@test.local', name: 'Dev Admin', role: 'admin' },
  { email: 'manager@test.local', name: 'Dev Manager', role: 'manager' },
  { email: 'employee@test.local', name: 'Dev Employee', role: 'employee' }
]

export async function seedDevUsers(seedPassword: string | undefined): Promise<void> {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('[seed:dev] Refusing to run in NODE_ENV=production.')
  }
  if (!seedPassword || seedPassword.length < 12) {
    throw new Error('[seed:dev] SEED_PASSWORD env var is required and must be at least 12 characters.')
  }

  const pool = getPool()
  if (!pool || isUsingMemoryFallback()) {
    throw new Error('[seed:dev] PostgreSQL connection is required.')
  }

  const passwordHash = await hashPassword(seedPassword)
  for (const u of DEV_USERS) {
    const existing = await getUserByEmail(u.email)
    if (existing) {
      await pool.query(
        `UPDATE users SET name = $1, role = $2, password_hash = $3, is_active = true, updated_at = NOW()
         WHERE id = $4`,
        [u.name, u.role, passwordHash, existing.id]
      )
      await pool.query(
        `INSERT INTO projects (id, name, owner_id, is_personal, created_by)
         VALUES ($1, 'Personal', $2, true, $2)
         ON CONFLICT (id) DO NOTHING`,
        [`personal_${existing.id}`, existing.id]
      )
    } else {
      await createUser({
        email: u.email,
        name: u.name,
        passwordHash,
        role: u.role,
        mustChangePassword: false
      })
    }
  }
}

async function main(): Promise<void> {
  dotenv.config()
  if (process.env.NODE_ENV === 'production') {
    console.error('[seed:dev] Refusing to run in NODE_ENV=production.')
    process.exit(1)
  }
  await initDb()
  try {
    await seedDevUsers(process.env.SEED_PASSWORD)
    console.log('[seed:dev] Seeded admin@test.local, manager@test.local, employee@test.local.')
  } finally {
    await getPool()?.end()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(1)
  })
}
