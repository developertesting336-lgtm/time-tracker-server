import EmbeddedPostgres from 'embedded-postgres'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

const dbDir = path.resolve(process.cwd(), '.tmp-pg-test')
const port = Number(process.env.TEST_PG_PORT || 55433)
const extraArgs = process.argv.slice(2)
const suites =
  extraArgs.length > 0
    ? extraArgs
    : [
        'test/leaveServiceUnit.test.ts',
        'test/attendanceLeaveIntegration.test.ts',
        'test/notificationIntegration.test.ts',
        'test/announcementIntegration.test.ts',
        'test/meetingIntegration.test.ts'
      ]

let pgInstance = null
let stopping = false

async function cleanup() {
  if (stopping) return
  stopping = true
  if (pgInstance) {
    await Promise.race([
      pgInstance.stop().catch(() => {}),
      new Promise((resolve) => setTimeout(resolve, 4000))
    ])
  }
  try {
    fs.rmSync(dbDir, { recursive: true, force: true })
  } catch {
    // ignore cleanup errors on Windows
  }
}

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    void cleanup().finally(() => process.exit(1))
  })
}

async function main() {
  fs.rmSync(dbDir, { recursive: true, force: true })
  pgInstance = new EmbeddedPostgres({
    databaseDir: dbDir,
    user: 'postgres',
    password: 'password',
    port,
    persistent: false
  })

  await pgInstance.initialise()
  await pgInstance.start()
  await pgInstance.createDatabase('timetracker_test')

  const url = `postgresql://postgres:password@127.0.0.1:${port}/timetracker_test`
  const res = spawnSync(
    process.platform === 'win32' ? 'npx.cmd' : 'npx',
    ['vitest', 'run', ...suites, '--no-file-parallelism', '--reporter=verbose'],
    {
      cwd: process.cwd(),
      stdio: 'inherit',
      shell: process.platform === 'win32',
      env: { ...process.env, TEST_DATABASE_URL: url }
    }
  )

  await cleanup()
  process.exit(res.status ?? 1)
}

main().catch(async (err) => {
  console.error('[test:pg] Failed:', err)
  await cleanup()
  process.exit(1)
})
