// server/scripts/create-admin.ts
// CLI script to create an initial admin user in any environment.

import dotenv from 'dotenv'
import { createUser, getPool, getUserByEmail, initDb, isUsingMemoryFallback } from '../src/db.js'
import { hashPassword } from '../src/services/authService.js'

function parseArg(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag)
  if (idx !== -1 && idx + 1 < process.argv.length) {
    return process.argv[idx + 1]
  }
  const eq = process.argv.find((a) => a.startsWith(`${flag}=`))
  return eq ? eq.slice(flag.length + 1) : undefined
}

async function main(): Promise<void> {
  dotenv.config()

  const email = parseArg('--email')?.trim().toLowerCase()
  const name = parseArg('--name')?.trim()
  const adminPassword = process.env.ADMIN_PASSWORD

  if (!email || !name) {
    console.error('[create-admin] Usage: npm run create-admin -- --email <email> --name <name>')
    process.exit(1)
  }

  if (!adminPassword || adminPassword.length < 12) {
    console.error('[create-admin] ADMIN_PASSWORD env var is required and must be at least 12 characters.')
    process.exit(1)
  }

  await initDb()
  try {
    if (isUsingMemoryFallback() || !getPool()) {
      throw new Error('[create-admin] PostgreSQL connection is required.')
    }

    const existing = await getUserByEmail(email)
    if (existing) {
      throw new Error('[create-admin] A user with that email already exists.')
    }

    const passwordHash = await hashPassword(adminPassword)
    const created = await createUser({
      email,
      name,
      passwordHash,
      role: 'admin',
      mustChangePassword: false
    })
    console.log(`[create-admin] Created admin user ${created.email} (id=${created.id}).`)
  } finally {
    await getPool()?.end()
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err))
  process.exit(1)
})
