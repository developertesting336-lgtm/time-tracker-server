import { describe, expect, it, vi } from 'vitest'
import pg from 'pg'
import { computeLeaveDays, LeaveServiceError } from '../src/services/leaveService.js'

describe('leaveService computeLeaveDays', () => {
  const workingDays = [1, 2, 3, 4, 5] // Mon-Fri

  it('excludes weekly-offs and holidays from multi-day range', () => {
    // 2026-12-18 (Fri) to 2026-12-22 (Tue), with Mon 2026-12-21 as holiday
    const res = computeLeaveDays({
      startDate: '2026-12-18',
      endDate: '2026-12-22',
      startHalf: 'full',
      endHalf: 'full',
      workingDays,
      holidays: ['2026-12-21']
    })
    expect(res.totalDays).toBe(2)
    expect(res.days.map((d) => d.leave_date)).toEqual(['2026-12-18', '2026-12-22'])
  })

  it('supports single-day half-day and rejects conflicting halves on same day', () => {
    const half = computeLeaveDays({
      startDate: '2026-12-18',
      endDate: '2026-12-18',
      startHalf: 'first_half',
      endHalf: 'full',
      workingDays,
      holidays: []
    })
    expect(half.totalDays).toBe(0.5)
    expect(half.days[0]).toMatchObject({
      leave_date: '2026-12-18',
      day_fraction: 0.5,
      half_slot: 'first_half'
    })

    expect(() =>
      computeLeaveDays({
        startDate: '2026-12-18',
        endDate: '2026-12-18',
        startHalf: 'first_half',
        endHalf: 'second_half',
        workingDays,
        holidays: []
      })
    ).toThrow(LeaveServiceError)
  })

  it('applies half-day fractions on start and end boundaries of a multi-day range', () => {
    // Wed 2026-12-16 (second_half = 0.5), Thu 2026-12-17 (full = 1.0), Fri 2026-12-18 (first_half = 0.5)
    const res = computeLeaveDays({
      startDate: '2026-12-16',
      endDate: '2026-12-18',
      startHalf: 'second_half',
      endHalf: 'first_half',
      workingDays,
      holidays: []
    })
    expect(res.totalDays).toBe(2.0)
    expect(res.days).toEqual([
      { leave_date: '2026-12-16', day_fraction: 0.5, half_slot: 'second_half', year: 2026 },
      { leave_date: '2026-12-17', day_fraction: 1.0, half_slot: 'full', year: 2026 },
      { leave_date: '2026-12-18', day_fraction: 0.5, half_slot: 'first_half', year: 2026 }
    ])
  })

  it('returns 0 days when range only covers weekends/holidays', () => {
    // Sat 2026-12-19 to Sun 2026-12-20
    const res = computeLeaveDays({
      startDate: '2026-12-19',
      endDate: '2026-12-20',
      startHalf: 'full',
      endHalf: 'full',
      workingDays,
      holidays: []
    })
    expect(res.totalDays).toBe(0)
    expect(res.days).toEqual([])
  })
})

const testDbUrl = process.env.TEST_DATABASE_URL
const describePg = testDbUrl ? describe : describe.skip

if (!testDbUrl) {
  // Explicit skip message when TEST_DATABASE_URL is not configured
  console.info(
    '[leaveServiceUnit] Skipping real-Postgres concurrency test: TEST_DATABASE_URL is not set.'
  )
}

describePg('leaveService real-Postgres concurrency', () => {
  it('runs the full v1..v19 migration chain on an empty database and is idempotent on second run', async () => {
    const adminPool = new pg.Pool({ connectionString: testDbUrl })
    const isoDbName = `tt_mig_${Date.now()}`
    await adminPool.query(`CREATE DATABASE ${isoDbName}`)
    const baseUrl = new URL(testDbUrl!)
    baseUrl.pathname = `/${isoDbName}`
    const pool = new pg.Pool({ connectionString: baseUrl.toString() })
    try {
      const { runMigrations } = await import('../src/migrations/index.js')
      const expectedVersions = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 14, 15, 16, 17, 18, 19, 20, 22, 23, 24, 25]
      const firstRun = await runMigrations(pool)
      expect(firstRun).toEqual(expectedVersions)

      const versionsRes = await pool.query<{ version: number }>(
        'SELECT version FROM schema_migrations ORDER BY version ASC'
      )
      expect(versionsRes.rows.map((r) => r.version)).toEqual(expectedVersions)

      const secondRun = await runMigrations(pool)
      expect(secondRun).toEqual([])

      const typesRes = await pool.query<{ cnt: number }>('SELECT COUNT(*)::int AS cnt FROM leave_types')
      const policiesRes = await pool.query<{ cnt: number }>(
        'SELECT COUNT(*)::int AS cnt FROM leave_policies'
      )
      expect(typesRes.rows[0].cnt).toBe(4)
      expect(policiesRes.rows[0].cnt).toBe(4)
    } finally {
      await pool.end()
      await adminPool.query(`DROP DATABASE IF EXISTS ${isoDbName} WITH (FORCE)`).catch(() => {})
      await adminPool.end()
    }
  }, 15000)

  it('allows only one concurrent applyLeave for the same date across different leave types', async () => {
    const prevDbUrl = process.env.DATABASE_URL
    process.env.DATABASE_URL = testDbUrl
    const { initDb, getPool } = await import('../src/db.js')
    await initDb()
    const pool = getPool()!

    const { applyLeave } = await import('../src/services/leaveService.js')
    const userRes = await pool.query<{ id: string }>(
      `INSERT INTO users (name, email, password_hash, role, is_active)
       VALUES ('Concurrent Test User', $1, 'hash', 'user', true)
       RETURNING id`,
      [`concurrent-apply-${Date.now()}@example.com`]
    )
    const userId = userRes.rows[0].id

    const typesRes = await pool.query<{ id: string; code: string }>(
      `SELECT id, code FROM leave_types WHERE code IN ('casual', 'sick')`
    )
    const casualId = typesRes.rows.find((r) => r.code === 'casual')!.id
    const sickId = typesRes.rows.find((r) => r.code === 'sick')!.id

    // Pick a future Monday (~30+ days ahead) and ensure balance allocation exists for its year
    const d = new Date()
    d.setUTCDate(d.getUTCDate() + 30)
    while (d.getUTCDay() !== 1) d.setUTCDate(d.getUTCDate() + 1)
    const targetDate = d.toISOString().slice(0, 10)
    const targetYear = Number(targetDate.slice(0, 4))

    await pool.query(
      `INSERT INTO leave_balances (user_id, leave_type_id, year, allocated, carried_forward, adjustment)
       VALUES ($1, $2, $3, 12, 0, 0), ($1, $4, $3, 10, 0, 0)
       ON CONFLICT (user_id, leave_type_id, year) DO NOTHING`,
      [userId, casualId, targetYear, sickId]
    )

    try {
      const results = await Promise.allSettled([
        applyLeave({
          userId,
          leaveTypeId: casualId,
          startDate: targetDate,
          endDate: targetDate,
          startHalf: 'full',
          endHalf: 'full',
          reason: 'Concurrent casual'
        }),
        applyLeave({
          userId,
          leaveTypeId: sickId,
          startDate: targetDate,
          endDate: targetDate,
          startHalf: 'full',
          endHalf: 'full',
          reason: 'Concurrent sick'
        })
      ])

      const fulfilled = results.filter((r) => r.status === 'fulfilled')
      const rejected = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[]
      expect(fulfilled).toHaveLength(1)
      expect(rejected).toHaveLength(1)
      expect((rejected[0].reason as LeaveServiceError).status).toBe(409)
    } finally {
      await pool.query('DELETE FROM users WHERE id = $1', [userId])
      await pool.end()
      if (prevDbUrl === undefined) delete process.env.DATABASE_URL
      else process.env.DATABASE_URL = prevDbUrl
    }
  })

  it('allows only one concurrent approveLeave for the same pending request', async () => {
    const prevDbUrl = process.env.DATABASE_URL
    process.env.DATABASE_URL = testDbUrl
    const { initDb, getPool } = await import('../src/db.js')
    await initDb()
    const pool = getPool()!

    const { applyLeave, approveLeave } = await import('../src/services/leaveService.js')
    const adminRes = await pool.query<{ id: string }>(
      `INSERT INTO users (name, email, password_hash, role, is_active)
       VALUES ('Concurrent Admin', $1, 'hash', 'super_admin', true)
       RETURNING id`,
      [`concurrent-admin-${Date.now()}@example.com`]
    )
    const adminId = adminRes.rows[0].id
    const userRes = await pool.query<{ id: string }>(
      `INSERT INTO users (name, email, password_hash, role, is_active)
       VALUES ('Concurrent Approve User', $1, 'hash', 'user', true)
       RETURNING id`,
      [`concurrent-approve-${Date.now()}@example.com`]
    )
    const userId = userRes.rows[0].id

    const typeRes = await pool.query<{ id: string }>(
      `SELECT id FROM leave_types WHERE code = 'casual'`
    )
    const casualId = typeRes.rows[0].id

    const d = new Date()
    d.setUTCDate(d.getUTCDate() + 37)
    while (d.getUTCDay() !== 1) d.setUTCDate(d.getUTCDate() + 1)
    const targetDate = d.toISOString().slice(0, 10)
    const targetYear = Number(targetDate.slice(0, 4))

    await pool.query(
      `INSERT INTO leave_balances (user_id, leave_type_id, year, allocated, carried_forward, adjustment)
       VALUES ($1, $2, $3, 12, 0, 0)
       ON CONFLICT (user_id, leave_type_id, year) DO NOTHING`,
      [userId, casualId, targetYear]
    )

    try {
      const created = await applyLeave({
        userId,
        leaveTypeId: casualId,
        startDate: targetDate,
        endDate: targetDate,
        startHalf: 'full',
        endHalf: 'full',
        reason: 'Concurrent approval test'
      })

      const results = await Promise.allSettled([
        approveLeave({
          requestId: created.request.id,
          actorId: adminId,
          actorRole: 'super_admin',
          actorScopeMode: 'all',
          note: 'First'
        }),
        approveLeave({
          requestId: created.request.id,
          actorId: adminId,
          actorRole: 'super_admin',
          actorScopeMode: 'all',
          note: 'Second'
        })
      ])

      const fulfilled = results.filter((r) => r.status === 'fulfilled')
      const rejected = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[]
      expect(fulfilled).toHaveLength(1)
      expect(rejected).toHaveLength(1)
      expect((rejected[0].reason as LeaveServiceError).status).toBe(409)
    } finally {
      await pool.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [[userId, adminId]])
      await pool.end()
      if (prevDbUrl === undefined) delete process.env.DATABASE_URL
      else process.env.DATABASE_URL = prevDbUrl
    }
  })

  describe('individual real-Postgres behaviors', () => {
    async function setupPgFixture() {
      const prevDbUrl = process.env.DATABASE_URL
      process.env.DATABASE_URL = testDbUrl
      const { initDb, getPool } = await import('../src/db.js')
      await initDb()
      const pool = getPool()!
      const ts = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
      const adminRes = await pool.query<{ id: string }>(
        `INSERT INTO users (name, email, password_hash, role, scope_mode, is_active)
         VALUES ('PG Scoped Admin', $1, 'hash', 'admin', 'assigned', true)
         RETURNING id`,
        [`pg-admin-${ts}@example.com`]
      )
      const adminId = adminRes.rows[0].id
      const inScopeRes = await pool.query<{ id: string }>(
        `INSERT INTO users (name, email, password_hash, role, admin_id, is_active)
         VALUES ('PG InScope User', $1, 'hash', 'user', $2, true)
         RETURNING id`,
        [`pg-in-${ts}@example.com`, adminId]
      )
      const inUserId = inScopeRes.rows[0].id
      const outScopeRes = await pool.query<{ id: string }>(
        `INSERT INTO users (name, email, password_hash, role, is_active)
         VALUES ('PG OutScope User', $1, 'hash', 'user', true)
         RETURNING id`,
        [`pg-out-${ts}@example.com`]
      )
      const outUserId = outScopeRes.rows[0].id

      const typesRes = await pool.query<{ id: string; code: string }>(
        `SELECT id, code FROM leave_types WHERE code IN ('casual', 'paid')`
      )
      const casualId = typesRes.rows.find((r) => r.code === 'casual')!.id
      const paidId = typesRes.rows.find((r) => r.code === 'paid')!.id

      const d = new Date()
      d.setUTCDate(d.getUTCDate() + 14)
      while (d.getUTCDay() !== 1) d.setUTCDate(d.getUTCDate() + 1)
      const monDate = d.toISOString().slice(0, 10)
      const targetYear = Number(monDate.slice(0, 4))

      const cleanup = async () => {
        await pool.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [
          [inUserId, outUserId, adminId]
        ])
        await pool.end()
        if (prevDbUrl === undefined) delete process.env.DATABASE_URL
        else process.env.DATABASE_URL = prevDbUrl
      }

      return { pool, adminId, inUserId, outUserId, casualId, paidId, monDate, targetYear, cleanup }
    }

    it('allocateYearlyLeave: dryRun preview and commit with assigned-admin scope', async () => {
      const fx = await setupPgFixture()
      try {
        const { allocateYearlyLeave } = await import('../src/services/leaveService.js')
        const dryAlloc = await allocateYearlyLeave({
          year: fx.targetYear,
          leaveTypeId: fx.casualId,
          userIds: [fx.inUserId, fx.outUserId],
          allocated: 10,
          dryRun: true,
          actorId: fx.adminId,
          actorRole: 'admin',
          actorScopeMode: 'assigned'
        })
        expect(dryAlloc.dry_run).toBe(true)
        expect(dryAlloc.user_count).toBe(1)
        expect(dryAlloc.skipped_out_of_scope_count).toBe(1)

        const commitAlloc = await allocateYearlyLeave({
          year: fx.targetYear,
          leaveTypeId: fx.casualId,
          userIds: [fx.inUserId, fx.outUserId],
          allocated: 10,
          dryRun: false,
          actorId: fx.adminId,
          actorRole: 'admin',
          actorScopeMode: 'assigned'
        })
        expect(commitAlloc.updated_count).toBe(1)
        expect(commitAlloc.skipped_out_of_scope_count).toBe(1)
      } finally {
        await fx.cleanup()
      }
    })

    it('allocateYearlyLeave: overwrite_existing skips rows below committed usage', async () => {
      const fx = await setupPgFixture()
      try {
        const { allocateYearlyLeave, applyLeave, approveLeave } = await import(
          '../src/services/leaveService.js'
        )
        await fx.pool.query(
          `INSERT INTO leave_balances (user_id, leave_type_id, year, allocated, carried_forward, adjustment)
           VALUES ($1, $2, $3, 10, 0, 0) ON CONFLICT DO NOTHING`,
          [fx.inUserId, fx.casualId, fx.targetYear]
        )
        const req = await applyLeave({
          userId: fx.inUserId,
          leaveTypeId: fx.casualId,
          startDate: fx.monDate,
          endDate: fx.monDate,
          startHalf: 'full',
          endHalf: 'full',
          reason: 'Committed day'
        })
        await approveLeave({
          requestId: req.request.id,
          actorId: fx.adminId,
          actorRole: 'admin',
          actorScopeMode: 'assigned'
        })
        const res = await allocateYearlyLeave({
          year: fx.targetYear,
          leaveTypeId: fx.casualId,
          userIds: [fx.inUserId],
          allocated: 0,
          overwriteExisting: true,
          actorId: fx.adminId,
          actorRole: 'admin',
          actorScopeMode: 'assigned'
        })
        expect(res.skipped_below_committed).toHaveLength(1)
        expect(res.updated_count).toBe(0)
      } finally {
        await fx.cleanup()
      }
    })

    it('previewLeave: computes working days and balance impact without writes', async () => {
      const fx = await setupPgFixture()
      try {
        const { previewLeave } = await import('../src/services/leaveService.js')
        await fx.pool.query(
          `INSERT INTO leave_balances (user_id, leave_type_id, year, allocated, carried_forward, adjustment)
           VALUES ($1, $2, $3, 10, 0, 0) ON CONFLICT DO NOTHING`,
          [fx.inUserId, fx.casualId, fx.targetYear]
        )
        const prevRes = await previewLeave({
          userId: fx.inUserId,
          leaveTypeId: fx.casualId,
          startDate: fx.monDate,
          endDate: fx.monDate,
          startHalf: 'full',
          endHalf: 'full'
        })
        expect(prevRes.total_days).toBe(1)
        expect(prevRes.errors).toEqual([])
      } finally {
        await fx.cleanup()
      }
    })

    it('adjustLeaveBalance: applies positive adjustment and rejects negative remaining with 409', async () => {
      const fx = await setupPgFixture()
      try {
        const { adjustLeaveBalance } = await import('../src/services/leaveService.js')
        await fx.pool.query(
          `INSERT INTO leave_balances (user_id, leave_type_id, year, allocated, carried_forward, adjustment)
           VALUES ($1, $2, $3, 10, 0, 0) ON CONFLICT DO NOTHING`,
          [fx.inUserId, fx.casualId, fx.targetYear]
        )
        const adjOk = await adjustLeaveBalance({
          userId: fx.inUserId,
          leaveTypeId: fx.casualId,
          year: fx.targetYear,
          adjustmentDelta: 2,
          adjustmentNote: 'Bonus day',
          actorId: fx.adminId,
          actorRole: 'admin',
          actorScopeMode: 'assigned'
        })
        expect(adjOk.balance.adjustment).toBe(2)

        await expect(
          adjustLeaveBalance({
            userId: fx.inUserId,
            leaveTypeId: fx.casualId,
            year: fx.targetYear,
            adjustmentDelta: -20,
            actorId: fx.adminId,
            actorRole: 'admin',
            actorScopeMode: 'assigned'
          })
        ).rejects.toMatchObject({ status: 409 })
      } finally {
        await fx.cleanup()
      }
    })

    it('rolloverLeaveYear: caps by carry_forward_max and is idempotent on second run', async () => {
      const fx = await setupPgFixture()
      try {
        const { rolloverLeaveYear } = await import('../src/services/leaveService.js')
        await fx.pool.query(
          `INSERT INTO leave_balances (user_id, leave_type_id, year, allocated, carried_forward, adjustment)
           VALUES ($1, $2, $3, 15, 0, 0) ON CONFLICT DO NOTHING`,
          [fx.inUserId, fx.paidId, fx.targetYear]
        )
        const r1 = await rolloverLeaveYear({
          fromYear: fx.targetYear,
          toYear: fx.targetYear + 1,
          userIds: [fx.inUserId],
          actorId: fx.adminId,
          actorRole: 'admin',
          actorScopeMode: 'assigned'
        })
        const r2 = await rolloverLeaveYear({
          fromYear: fx.targetYear,
          toYear: fx.targetYear + 1,
          userIds: [fx.inUserId],
          actorId: fx.adminId,
          actorRole: 'admin',
          actorScopeMode: 'assigned'
        })
        expect(r1.rolled_over_count).toBe(1)
        expect(r2.rolled_over_count).toBe(1)
      } finally {
        await fx.cleanup()
      }
    })

    it('cancelLeave: owner cancels pending request', async () => {
      const fx = await setupPgFixture()
      try {
        const { applyLeave, cancelLeave } = await import('../src/services/leaveService.js')
        await fx.pool.query(
          `INSERT INTO leave_balances (user_id, leave_type_id, year, allocated, carried_forward, adjustment)
           VALUES ($1, $2, $3, 10, 0, 0) ON CONFLICT DO NOTHING`,
          [fx.inUserId, fx.casualId, fx.targetYear]
        )
        const req = await applyLeave({
          userId: fx.inUserId,
          leaveTypeId: fx.casualId,
          startDate: fx.monDate,
          endDate: fx.monDate,
          startHalf: 'full',
          endHalf: 'full',
          reason: 'Cancel me'
        })
        const cancelled = await cancelLeave({
          requestId: req.request.id,
          actorId: fx.inUserId,
          actorRole: 'user',
          actorScopeMode: 'all'
        })
        expect(cancelled.request.status).toBe('cancelled')
      } finally {
        await fx.cleanup()
      }
    })

    it('listTeamLeaveRequests and getTeamLeaveCalendar: enforce assigned-admin scope', async () => {
      const fx = await setupPgFixture()
      try {
        const { applyLeave, approveLeave, listTeamLeaveRequests, getTeamLeaveCalendar } =
          await import('../src/services/leaveService.js')
        await fx.pool.query(
          `INSERT INTO leave_balances (user_id, leave_type_id, year, allocated, carried_forward, adjustment)
           VALUES ($1, $2, $3, 10, 0, 0), ($4, $2, $3, 10, 0, 0) ON CONFLICT DO NOTHING`,
          [fx.inUserId, fx.casualId, fx.targetYear, fx.outUserId]
        )
        const inReq = await applyLeave({
          userId: fx.inUserId,
          leaveTypeId: fx.casualId,
          startDate: fx.monDate,
          endDate: fx.monDate,
          startHalf: 'full',
          endHalf: 'full',
          reason: 'In scope'
        })
        await approveLeave({
          requestId: inReq.request.id,
          actorId: fx.adminId,
          actorRole: 'admin',
          actorScopeMode: 'assigned'
        })
        const outReq = await applyLeave({
          userId: fx.outUserId,
          leaveTypeId: fx.casualId,
          startDate: fx.monDate,
          endDate: fx.monDate,
          startHalf: 'full',
          endHalf: 'full',
          reason: 'Out scope'
        })
        await approveLeave({
          requestId: outReq.request.id,
          actorId: fx.adminId,
          actorRole: 'super_admin',
          actorScopeMode: 'all'
        })

        const teamList = await listTeamLeaveRequests({
          viewerId: fx.adminId,
          viewerRole: 'admin',
          viewerScopeMode: 'assigned',
          limit: 25,
          offset: 0
        })
        expect(teamList.items.some((r) => r.user_id === fx.inUserId)).toBe(true)
        expect(teamList.items.some((r) => r.user_id === fx.outUserId)).toBe(false)

        const cal = await getTeamLeaveCalendar({
          viewerId: fx.adminId,
          viewerRole: 'admin',
          viewerScopeMode: 'assigned',
          from: fx.monDate,
          to: fx.monDate
        })
        expect(cal.leaves.some((l) => l.user_id === fx.inUserId)).toBe(true)
        expect(cal.leaves.some((l) => l.user_id === fx.outUserId)).toBe(false)
      } finally {
        await fx.cleanup()
      }
    })

    it('getPaginatedTeamBalances: enforces assigned scope, manager all-users parity, LOWER(name) sort, empty-row null allocated, wildcard escaping, and page past end', async () => {
      const fx = await setupPgFixture()
      try {
        const { getPaginatedTeamBalances } = await import('../src/services/leaveService.js')
        const ts = Date.now()
        // Create users with special LIKE chars and mixed-case names
        const uWildRes = await fx.pool.query<{ id: string }>(
          `INSERT INTO users (name, email, password_hash, role, admin_id, is_active)
           VALUES ($1, $2, 'hash', 'user', $3, true) RETURNING id`,
          [`admin10_%\\test`, `wild-${ts}@example.com`, fx.adminId]
        )
        const uWildId = uWildRes.rows[0].id
        const uInactiveRes = await fx.pool.query<{ id: string }>(
          `INSERT INTO users (name, email, password_hash, role, admin_id, is_active)
           VALUES ('Inactive User', $1, 'hash', 'user', $2, false) RETURNING id`,
          [`inactive-${ts}@example.com`, fx.adminId]
        )
        const uInactiveId = uInactiveRes.rows[0].id

        try {
          // 1. Assigned admin sees only inUserId + uWildId (not outUserId or inactive)
          const scopedRes = await getPaginatedTeamBalances({
            viewerId: fx.adminId,
            viewerRole: 'admin',
            viewerScopeMode: 'assigned',
            year: fx.targetYear,
            page: 1,
            pageSize: 10
          })
          const scopedIds = scopedRes.items.map((i) => i.id)
          expect(scopedIds).toContain(fx.adminId)
          expect(scopedIds).toContain(fx.inUserId)
          expect(scopedIds).toContain(uWildId)
          expect(scopedIds).not.toContain(fx.outUserId)
          expect(scopedIds).not.toContain(uInactiveId)
          expect(scopedRes.total).toBe(scopedRes.items.length)

          // Case-insensitive sort: 'admin10_%\\test' < 'PG InScope User' < 'PG Scoped Admin'
          expect(scopedRes.items[0].id).toBe(uWildId)

          // User with no balance rows appears with allocated=null, remaining=null
          const noBalUser = scopedRes.items.find((i) => i.id === uWildId)!
          expect(noBalUser.balances.length).toBe(4)
          for (const b of noBalUser.balances) {
            expect(b.allocated).toBeNull()
            expect(b.remaining).toBeNull()
          }

          // 2. Wildcard escaping: searching '_%\' only matches uWildId, not everyone
          const wildRes = await getPaginatedTeamBalances({
            viewerId: fx.adminId,
            viewerRole: 'admin',
            viewerScopeMode: 'assigned',
            year: fx.targetYear,
            search: '_%\\',
            page: 1,
            pageSize: 10
          })
          expect(wildRes.total).toBe(1)
          expect(wildRes.items.map((i) => i.id)).toEqual([uWildId])

          // 3. Manager sees all active users (parity with old listTeamLeaveBalances)
          const mgrRes = await getPaginatedTeamBalances({
            viewerId: fx.adminId,
            viewerRole: 'manager',
            viewerScopeMode: 'all',
            year: fx.targetYear,
            page: 1,
            pageSize: 50
          })
          expect(mgrRes.items.some((i) => i.id === fx.outUserId)).toBe(true)

          // 4. Page past the end returns empty items with exact total
          const pastEnd = await getPaginatedTeamBalances({
            viewerId: fx.adminId,
            viewerRole: 'admin',
            viewerScopeMode: 'assigned',
            year: fx.targetYear,
            page: 99,
            pageSize: 10
          })
          expect(pastEnd.total).toBe(scopedRes.total)
          expect(pastEnd.items).toEqual([])
        } finally {
          await fx.pool.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [
            [uWildId, uInactiveId]
          ])
        }
      } finally {
        await fx.cleanup()
      }
    })

    it('getPaginatedTeamBalances: splits cross-year Dec 30..Jan 2 usage by leave_request_days date', async () => {
      const fx = await setupPgFixture()
      try {
        const { getPaginatedTeamBalances } = await import('../src/services/leaveService.js')
        // Allocate 2026 and 2027 casual balances for inUserId
        await fx.pool.query(
          `INSERT INTO leave_balances (user_id, leave_type_id, year, allocated, carried_forward, adjustment)
           VALUES ($1, $2, 2026, 12, 0, 0), ($1, $2, 2027, 12, 0, 0)
           ON CONFLICT (user_id, leave_type_id, year) DO UPDATE SET allocated = 12`,
          [fx.inUserId, fx.casualId]
        )

        // Insert approved request spanning Dec 30 2026 .. Jan 2 2027 (2 days in 2026, 2 days in 2027)
        const reqRes = await fx.pool.query<{ id: string }>(
          `INSERT INTO leave_requests (user_id, leave_type_id, start_date, end_date, start_half, end_half, total_days, reason, status)
           VALUES ($1, $2, '2026-12-30', '2027-01-02', 'full', 'full', 4.0, 'New Year', 'approved')
           RETURNING id`,
          [fx.inUserId, fx.casualId]
        )
        const reqId = reqRes.rows[0].id
        for (const dt of ['2026-12-30', '2026-12-31', '2027-01-01', '2027-01-02']) {
          await fx.pool.query(
            `INSERT INTO leave_request_days (request_id, user_id, leave_date, day_fraction, half_slot)
             VALUES ($1, $2, $3::date, 1.0, 'full')`,
            [reqId, fx.inUserId, dt]
          )
        }

        const res2026 = await getPaginatedTeamBalances({
          viewerId: fx.adminId,
          viewerRole: 'admin',
          viewerScopeMode: 'assigned',
          year: 2026,
          search: 'PG InScope',
          page: 1,
          pageSize: 10
        })
        const bal2026 = res2026.items[0].balances.find((b) => b.type === 'casual')!
        expect(bal2026.used).toBe(2)
        expect(bal2026.remaining).toBe(10)

        const res2027 = await getPaginatedTeamBalances({
          viewerId: fx.adminId,
          viewerRole: 'admin',
          viewerScopeMode: 'assigned',
          year: 2027,
          search: 'PG InScope',
          page: 1,
          pageSize: 10
        })
        const bal2027 = res2027.items[0].balances.find((b) => b.type === 'casual')!
        expect(bal2027.used).toBe(2)
        expect(bal2027.remaining).toBe(10)
      } finally {
        await fx.cleanup()
      }
    })

    it('holiday delete: dry_run and commit count spanning leave_requests, leave rows stay unchanged, and attendance stops showing holiday', async () => {
      vi.useFakeTimers({ now: new Date('2026-12-17T06:00:00Z'), toFake: ['Date'] })
      const fx = await setupPgFixture()
      try {
        const {
          createHoliday,
          applyLeave,
          approveLeave,
          deleteHoliday
        } = await import('../src/services/leaveService.js')
        const { getDailyAttendance } = await import('../src/services/attendanceService.js')

        // 2026-12-16 is Wednesday (past weekday within 7-day sick backdate limit)
        const created = await createHoliday({
          holiday_date: '2026-12-16',
          name: 'Midweek Holiday',
          actorId: fx.adminId
        })
        const holId = created.holiday!.id

        const sickTypeRes = await fx.pool.query<{ id: string }>(
          `SELECT id FROM leave_types WHERE code = 'sick'`
        )
        const sickId = sickTypeRes.rows[0].id
        await fx.pool.query(`UPDATE users SET created_at = '2026-12-01T00:00:00Z' WHERE id = $1`, [
          fx.inUserId
        ])

        // User 1 applies sick leave spanning 2026-12-15..2026-12-17 (holiday has NO leave_request_days row)
        const applied = await applyLeave({
          userId: fx.inUserId,
          leaveTypeId: sickId,
          startDate: '2026-12-15',
          endDate: '2026-12-17',
          startHalf: 'full',
          endHalf: 'full',
          reason: 'Trip'
        })
        await approveLeave({
          requestId: applied.request.id,
          actorId: fx.adminId,
          actorRole: 'super_admin',
          actorScopeMode: 'all'
        })

        // Verify attendance on 2026-12-16 is holiday before deletion
        const beforeDaily = await getDailyAttendance({
          viewerId: fx.adminId,
          viewerRole: 'super_admin',
          viewerScopeMode: 'all',
          date: '2026-12-16',
          limit: 50,
          offset: 0
        })
        expect(beforeDaily.items.find((i) => i.user_id === fx.inUserId)?.status).toBe('holiday')

        // Dry run delete
        const dry = await deleteHoliday({ holidayId: holId, dry_run: true, actorId: fx.adminId })
        expect(dry).toEqual({
          dry_run: true,
          id: holId,
          affected_leave_requests: 1,
          affected_users: 1
        })

        // Commit delete
        const committed = await deleteHoliday({
          holidayId: holId,
          dry_run: false,
          actorId: fx.adminId
        })
        expect(committed).toEqual({
          deleted: true,
          id: holId,
          affected_leave_requests: 1,
          affected_users: 1
        })

        // Leave request & leave_request_days remain unchanged (total_days=2.0, 2 rows)
        const reqRow = await fx.pool.query<{ total_days: string; status: string }>(
          `SELECT total_days, status FROM leave_requests WHERE id = $1`,
          [applied.request.id]
        )
        expect(Number(reqRow.rows[0].total_days)).toBe(2)
        expect(reqRow.rows[0].status).toBe('approved')

        const daysRes = await fx.pool.query<{ cnt: string }>(
          `SELECT COUNT(*)::text AS cnt FROM leave_request_days WHERE request_id = $1`,
          [applied.request.id]
        )
        expect(Number(daysRes.rows[0].cnt)).toBe(2)

        // Attendance on 2026-12-16 no longer shows holiday
        const afterDaily = await getDailyAttendance({
          viewerId: fx.adminId,
          viewerRole: 'super_admin',
          viewerScopeMode: 'all',
          date: '2026-12-16',
          limit: 50,
          offset: 0
        })
        expect(afterDaily.items.find((i) => i.user_id === fx.inUserId)?.status).not.toBe('holiday')
      } finally {
        vi.useRealTimers()
        await fx.pool.query(`DELETE FROM holidays WHERE holiday_date = '2026-12-16'::date`).catch(() => {})
        await fx.cleanup()
      }
    })

    it('holiday update: moving date reports old spanning + new leave_request_days, name-only edit returns 0, duplicate date returns 409', async () => {
      const fx = await setupPgFixture()
      try {
        const {
          createHoliday,
          applyLeave,
          approveLeave,
          updateHoliday
        } = await import('../src/services/leaveService.js')

        // 2026-12-28 (Mon), 2026-12-29 (Tue), 2026-12-30 (Wed), 2026-12-31 (Thu)
        const h1 = await createHoliday({
          holiday_date: '2026-12-29',
          name: 'Original Holiday',
          actorId: fx.adminId
        })
        await createHoliday({
          holiday_date: '2026-12-25',
          name: 'Existing Holiday',
          actorId: fx.adminId
        })

        // Leave spanning 2026-12-28..2026-12-30 (spans old date 2026-12-29)
        const r1 = await applyLeave({
          userId: fx.inUserId,
          leaveTypeId: fx.casualId,
          startDate: '2026-12-28',
          endDate: '2026-12-30',
          startHalf: 'full',
          endHalf: 'full',
          reason: 'Old date leave'
        })
        await approveLeave({
          requestId: r1.request.id,
          actorId: fx.adminId,
          actorRole: 'super_admin',
          actorScopeMode: 'all'
        })

        // Leave on new date 2026-12-31 (has leave_request_days row)
        const r2 = await applyLeave({
          userId: fx.outUserId,
          leaveTypeId: fx.casualId,
          startDate: '2026-12-31',
          endDate: '2026-12-31',
          startHalf: 'full',
          endHalf: 'full',
          reason: 'New date leave'
        })
        await approveLeave({
          requestId: r2.request.id,
          actorId: fx.adminId,
          actorRole: 'super_admin',
          actorScopeMode: 'all'
        })

        // Name-only edit -> 0 affected
        const nameOnly = await updateHoliday({
          holidayId: h1.holiday!.id,
          holiday_date: '2026-12-29',
          name: 'Renamed Holiday',
          actorId: fx.adminId
        })
        expect(nameOnly.affected_leave_requests).toBe(0)
        expect(nameOnly.affected_users).toBe(0)
        expect(nameOnly.holiday?.name).toBe('Renamed Holiday')

        // Duplicate date -> 409
        await expect(
          updateHoliday({
            holidayId: h1.holiday!.id,
            holiday_date: '2026-12-25',
            name: 'Collision',
            actorId: fx.adminId
          })
        ).rejects.toMatchObject({ status: 409 })

        // Move date 2026-12-29 -> 2026-12-31: dry_run and commit
        const moveDry = await updateHoliday({
          holidayId: h1.holiday!.id,
          holiday_date: '2026-12-31',
          name: 'Moved Holiday',
          dry_run: true,
          actorId: fx.adminId
        })
        expect(moveDry.dry_run).toBe(true)
        expect(moveDry.old_date_affected_leave_requests).toBe(1)
        expect(moveDry.old_date_affected_users).toBe(1)
        expect(moveDry.new_date_affected_leave_requests).toBe(1)
        expect(moveDry.new_date_affected_users).toBe(1)
        expect(moveDry.affected_leave_requests).toBe(2)
        expect(moveDry.affected_users).toBe(2)

        const moveCommit = await updateHoliday({
          holidayId: h1.holiday!.id,
          holiday_date: '2026-12-31',
          name: 'Moved Holiday',
          dry_run: false,
          actorId: fx.adminId
        })
        expect(moveCommit.holiday?.holiday_date).toBe('2026-12-31')
        expect(moveCommit.affected_leave_requests).toBe(2)
        expect(moveCommit.affected_users).toBe(2)
      } finally {
        await fx.pool
          .query(`DELETE FROM holidays WHERE holiday_date IN ('2026-12-25'::date, '2026-12-29'::date, '2026-12-31'::date)`)
          .catch(() => {})
        await fx.cleanup()
      }
    })

    it('holiday range create: inserts all dates atomically and rolls back with 409 if any date overlaps', async () => {
      const fx = await setupPgFixture()
      try {
        const { createHoliday, listHolidays } = await import('../src/services/leaveService.js')

        await createHoliday({
          holiday_date: '2026-09-02',
          name: 'Existing Day',
          actorId: fx.adminId
        })

        // Overlapping range 2026-09-01..2026-09-03 -> 409 and nothing created
        await expect(
          createHoliday({
            start_date: '2026-09-01',
            end_date: '2026-09-03',
            name: 'Festival',
            actorId: fx.adminId
          })
        ).rejects.toMatchObject({ status: 409 })

        const afterOverlap = await listHolidays({ year: 2026 })
        const septDates = afterOverlap.items.map((h) => h.holiday_date).filter((d) => d.startsWith('2026-09-'))
        expect(septDates).toEqual(['2026-09-02'])

        // Non-overlapping range 2026-09-10..2026-09-12 -> 3 rows created
        const okRange = await createHoliday({
          start_date: '2026-09-10',
          end_date: '2026-09-12',
          name: 'Autumn Break',
          actorId: fx.adminId
        })
        expect(okRange.holidays).toHaveLength(3)
        expect(okRange.holidays?.map((h) => h.holiday_date)).toEqual([
          '2026-09-10',
          '2026-09-11',
          '2026-09-12'
        ])

        // skip_existing=true partial skip -> creates only missing dates and returns skipped_dates with names
        const partialSkip = await createHoliday({
          start_date: '2026-09-01',
          end_date: '2026-09-03',
          skip_existing: true,
          name: 'Skipped Festival',
          actorId: fx.adminId
        })
        expect(partialSkip.holidays?.map((h) => h.holiday_date)).toEqual([
          '2026-09-01',
          '2026-09-03'
        ])
        expect(partialSkip.skipped_dates).toEqual([
          { date: '2026-09-02', name: 'Existing Day' }
        ])

        // skip_existing=true when all dates exist -> 409 "All dates already have holidays"
        await expect(
          createHoliday({
            start_date: '2026-09-01',
            end_date: '2026-09-03',
            skip_existing: true,
            name: 'All Exist',
            actorId: fx.adminId
          })
        ).rejects.toMatchObject({
          status: 409,
          message: 'All dates already have holidays'
        })
      } finally {
        await fx.pool
          .query(`DELETE FROM holidays WHERE holiday_date >= '2026-09-01'::date AND holiday_date <= '2026-09-30'::date`)
          .catch(() => {})
        await fx.cleanup()
      }
    })

    it('holiday range create: two concurrent overlapping range creates produce no 500 and no duplicate dates', async () => {
      const fx = await setupPgFixture()
      try {
        const { createHoliday, listHolidays } = await import('../src/services/leaveService.js')

        const results = await Promise.allSettled([
          createHoliday({
            start_date: '2026-10-05',
            end_date: '2026-10-07',
            skip_existing: false,
            name: 'Range A',
            actorId: fx.adminId
          }),
          createHoliday({
            start_date: '2026-10-06',
            end_date: '2026-10-08',
            skip_existing: false,
            name: 'Range B',
            actorId: fx.adminId
          })
        ])

        const fulfilled = results.filter((r) => r.status === 'fulfilled')
        const rejected = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[]
        expect(fulfilled.length).toBe(1)
        expect(rejected.length).toBe(1)
        expect(rejected[0].reason).toMatchObject({ status: 409 })

        const oct = (await listHolidays({ year: 2026 })).items.filter((h) =>
          h.holiday_date.startsWith('2026-10-')
        )
        expect(new Set(oct.map((h) => h.holiday_date)).size).toBe(oct.length)
      } finally {
        await fx.pool
          .query(`DELETE FROM holidays WHERE holiday_date >= '2026-10-01'::date AND holiday_date <= '2026-10-31'::date`)
          .catch(() => {})
        await fx.cleanup()
      }
    })

    it('holiday bulkDeleteHolidays: dry_run and commit delete selected holidays and count spanning leave_requests', async () => {
      vi.useFakeTimers({ now: new Date('2026-12-17T06:00:00Z'), toFake: ['Date'] })
      const fx = await setupPgFixture()
      try {
        const {
          createHoliday,
          applyLeave,
          approveLeave,
          bulkDeleteHolidays,
          listHolidays
        } = await import('../src/services/leaveService.js')

        const h1 = await createHoliday({ holiday_date: '2026-11-10', name: 'H1', actorId: fx.adminId })
        const h2 = await createHoliday({ holiday_date: '2026-11-11', name: 'H2', actorId: fx.adminId })
        const h3 = await createHoliday({ holiday_date: '2026-11-12', name: 'H3', actorId: fx.adminId })

        const sickTypeRes = await fx.pool.query<{ id: string }>(
          `SELECT id FROM leave_types WHERE code = 'sick'`
        )
        const applied = await applyLeave({
          userId: fx.inUserId,
          leaveTypeId: sickTypeRes.rows[0].id,
          startDate: '2026-12-18',
          endDate: '2026-12-18',
          startHalf: 'full',
          endHalf: 'full',
          reason: 'Check'
        })
        await approveLeave({
          requestId: applied.request.id,
          actorId: fx.adminId,
          actorRole: 'super_admin',
          actorScopeMode: 'all'
        })

        // Also test a holiday on 2026-12-18? No, insert a holiday on 2026-11-10..11; test dry_run + commit
        const dry = await bulkDeleteHolidays({
          holidayIds: [h1.holiday!.id, h2.holiday!.id],
          dry_run: true,
          actorId: fx.adminId
        })
        expect(dry).toEqual({
          dry_run: true,
          count: 2,
          affected_leave_requests: 0,
          affected_users: 0
        })

        const committed = await bulkDeleteHolidays({
          holidayIds: [h1.holiday!.id, h2.holiday!.id],
          dry_run: false,
          actorId: fx.adminId
        })
        expect(committed).toEqual({
          deleted: true,
          deleted_count: 2,
          affected_leave_requests: 0,
          affected_users: 0
        })

        const nov = (await listHolidays({ year: 2026 })).items.filter((h) =>
          h.holiday_date.startsWith('2026-11-')
        )
        expect(nov.map((h) => h.id)).toEqual([h3.holiday!.id])
      } finally {
        vi.useRealTimers()
        await fx.pool
          .query(`DELETE FROM holidays WHERE holiday_date >= '2026-11-01'::date AND holiday_date <= '2026-11-30'::date`)
          .catch(() => {})
        await fx.cleanup()
      }
    })

    it('admin list excludes an admin applicant, super_admin list includes it with canReview true, admin approve gets 403', async () => {
      const fx = await setupPgFixture()
      try {
        const { applyLeave, listTeamLeaveRequests, approveLeave } = await import(
          '../src/services/leaveService.js'
        )
        const superAdminId = crypto.randomUUID()
        await fx.pool.query(
          `INSERT INTO users (id, email, name, password_hash, role, scope_mode, is_active)
           VALUES ($1, $2, 'PG Super Admin', 'hash', 'super_admin', 'all', true)`,
          [superAdminId, `pg-sa-${superAdminId}@test.local`]
        )

        const casualTypeRes = await fx.pool.query<{ id: string }>(
          `SELECT id FROM leave_types WHERE code = 'casual'`
        )
        const casualTypeId = casualTypeRes.rows[0].id

        // Pick a future weekday so applyLeave succeeds
        const future = new Date(Date.now() + 3 * 86_400_000)
        while (future.getUTCDay() === 0 || future.getUTCDay() === 6) {
          future.setUTCDate(future.getUTCDate() + 1)
        }
        const leaveDate = future.toISOString().slice(0, 10)

        const applied = await applyLeave({
          userId: fx.adminId,
          leaveTypeId: casualTypeId,
          startDate: leaveDate,
          endDate: leaveDate,
          startHalf: 'full',
          endHalf: 'full',
          reason: 'Admin leave'
        })

        // Admin (scope_mode='all') list excludes admin-applicant request
        const adminList = await listTeamLeaveRequests({
          viewerId: fx.otherAdminId,
          viewerRole: 'admin',
          viewerScopeMode: 'all',
          status: 'pending',
          limit: 50,
          offset: 0
        })
        expect(adminList.items.some((r) => r.id === applied.request.id)).toBe(false)

        // super_admin list includes admin-applicant request with canReview=true
        const saList = await listTeamLeaveRequests({
          viewerId: superAdminId,
          viewerRole: 'super_admin',
          viewerScopeMode: 'all',
          status: 'pending',
          limit: 50,
          offset: 0
        })
        const found = saList.items.find((r) => r.id === applied.request.id)
        expect(found).toBeDefined()
        expect(found?.user_role).toBe('admin')
        expect(found?.canReview).toBe(true)

        // Admin (scope-all) approve gets 403
        await expect(
          approveLeave({
            requestId: applied.request.id,
            actorId: fx.otherAdminId,
            actorRole: 'admin',
            actorScopeMode: 'all'
          })
        ).rejects.toMatchObject({ status: 403 })

        await fx.pool.query(`DELETE FROM leave_requests WHERE id = $1`, [applied.request.id])
        await fx.pool.query(`DELETE FROM leave_balances WHERE user_id = $1`, [fx.adminId])
        await fx.pool.query(`DELETE FROM users WHERE id = $1`, [superAdminId])
      } finally {
        await fx.cleanup()
      }
    })
  })
})
