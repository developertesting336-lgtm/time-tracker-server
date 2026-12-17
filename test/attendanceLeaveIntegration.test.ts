import { describe, expect, it } from 'vitest'
import {
  computeDailyAttendanceFromAggregates,
  type AttendanceScheduleCalc
} from '../src/services/attendanceCalc.js'
import { resolveDayLeaveAndHolidayContext } from '../src/services/attendanceLeaveHelper.js'

const SCHEDULE: AttendanceScheduleCalc = {
  start_time: '09:00',
  end_time: '18:00',
  grace_minutes: 15,
  standard_daily_minutes: 480,
  min_entry_seconds: 60,
  timezone: 'Asia/Kolkata'
}

describe('Phase 6 attendanceCalc + leave/holiday precedence', () => {
  it('returns on_leave for full-day approved leave and suppresses absent/overtime', () => {
    const res = computeDailyAttendanceFromAggregates({
      date: '2026-12-17',
      isWorkingDay: true,
      isFuture: false,
      isToday: false,
      nowLocalSeconds: 70000,
      firstQualifyingStartedAt: null,
      lastQualifyingEndedAt: null,
      allStoppedDurationMs: 0,
      hasOpenEntry: false,
      earliestOpenStartedAt: null,
      isHoliday: false,
      leaveDay: { day_fraction: 1.0, half_slot: 'full', leave_code: 'casual' },
      schedule: SCHEDULE
    })
    expect(res.status).toBe('on_leave')
    expect(res.overtimeMs).toBe(0)
    expect(res.isLate).toBe(false)
  })

  it('returns holiday for mandatory holiday and lets holiday win over approved leave', () => {
    const ctx = resolveDayLeaveAndHolidayContext('2026-12-25', true, 'u-1', {
      holidaySet: new Set(['2026-12-25']),
      leaveMap: new Map([
        ['u-1|2026-12-25', { day_fraction: 1.0, half_slot: 'full', leave_code: 'casual' }]
      ])
    })
    expect(ctx.isHoliday).toBe(true)
    expect(ctx.leaveDay).toBeNull()
    expect(ctx.expectedFraction).toBe(0)

    const res = computeDailyAttendanceFromAggregates({
      date: '2026-12-25',
      isWorkingDay: true,
      isFuture: false,
      isToday: false,
      nowLocalSeconds: 70000,
      firstQualifyingStartedAt: '2026-12-25T04:00:00.000Z',
      lastQualifyingEndedAt: '2026-12-25T07:00:00.000Z',
      allStoppedDurationMs: 3 * 3600_000,
      hasOpenEntry: false,
      earliestOpenStartedAt: null,
      isHoliday: ctx.isHoliday,
      leaveDay: ctx.leaveDay,
      schedule: SCHEDULE
    })
    // Tracked time on mandatory holiday keeps status='holiday', overtimeMs=0, totalDurationMs=tracked
    expect(res.status).toBe('holiday')
    expect(res.overtimeMs).toBe(0)
    expect(res.totalDurationMs).toBe(3 * 3600_000)
    expect(res.isLate).toBe(false)
  })

  it('halves expected minutes for half-day leave, suppresses late/early on covered half, and handles zero tracked time', () => {
    // Zero tracked time on half-day leave -> status='half_day_leave', not 'absent'
    const zeroTracked = computeDailyAttendanceFromAggregates({
      date: '2026-12-17',
      isWorkingDay: true,
      isFuture: false,
      isToday: false,
      nowLocalSeconds: 70000,
      firstQualifyingStartedAt: null,
      lastQualifyingEndedAt: null,
      allStoppedDurationMs: 0,
      hasOpenEntry: false,
      earliestOpenStartedAt: null,
      isHoliday: false,
      leaveDay: { day_fraction: 0.5, half_slot: 'first_half', leave_code: 'casual' },
      schedule: SCHEDULE
    })
    expect(zeroTracked.status).toBe('half_day_leave')
    expect(zeroTracked.overtimeMs).toBe(0)
    expect(zeroTracked.isLate).toBe(false)

    // First-half leave: arriving at 13:30 IST (after 09:15) is NOT late; 5h worked -> 1h overtime above 4h
    const res = computeDailyAttendanceFromAggregates({
      date: '2026-12-17',
      isWorkingDay: true,
      isFuture: false,
      isToday: false,
      nowLocalSeconds: 70000,
      firstQualifyingStartedAt: '2026-12-17T08:00:00.000Z',
      lastQualifyingEndedAt: '2026-12-17T12:30:00.000Z',
      allStoppedDurationMs: 5 * 3600_000,
      hasOpenEntry: false,
      earliestOpenStartedAt: null,
      isHoliday: false,
      leaveDay: { day_fraction: 0.5, half_slot: 'first_half', leave_code: 'casual' },
      schedule: SCHEDULE
    })
    expect(res.status).toBe('half_day_leave')
    expect(res.isLate).toBe(false)
    expect(res.overtimeMs).toBe(3600_000)

    // Second-half leave: leaving at 13:00 IST (before 18:00) is NOT early departure
    const res2 = computeDailyAttendanceFromAggregates({
      date: '2026-12-17',
      isWorkingDay: true,
      isFuture: false,
      isToday: false,
      nowLocalSeconds: 70000,
      firstQualifyingStartedAt: '2026-12-17T03:30:00.000Z',
      lastQualifyingEndedAt: '2026-12-17T07:30:00.000Z',
      allStoppedDurationMs: 4 * 3600_000,
      hasOpenEntry: false,
      earliestOpenStartedAt: null,
      isHoliday: false,
      leaveDay: { day_fraction: 0.5, half_slot: 'second_half', leave_code: 'casual' },
      schedule: SCHEDULE
    })
    expect(res2.status).toBe('half_day_leave')
    expect(res2.isEarlyDeparture).toBe(false)
    expect(res2.overtimeMs).toBe(0)
  })
})

const testDbUrl = process.env.TEST_DATABASE_URL
const describePg = testDbUrl ? describe : describe.skip

describePg('Phase 6 real-Postgres attendance & analytics leave/holiday joins', () => {
  async function setupPhase6Fixture() {
    const prevDbUrl = process.env.DATABASE_URL
    process.env.DATABASE_URL = testDbUrl
    const { initDb, getPool } = await import('../src/db.js')
    await initDb()
    const pool = getPool()!

    const ts = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
    const adminRes = await pool.query<{ id: string }>(
      `INSERT INTO users (name, email, password_hash, role, is_active, created_at)
       VALUES ('P6 Admin', $1, 'hash', 'super_admin', true, '2026-11-01T00:00:00Z') RETURNING id`,
      [`p6-adm-${ts}@example.com`]
    )
    const adminId = adminRes.rows[0].id
    const userRes = await pool.query<{ id: string }>(
      `INSERT INTO users (name, email, password_hash, role, is_active, created_at)
       VALUES ('P6 Worker', $1, 'hash', 'user', true, '2026-11-01T00:00:00Z') RETURNING id`,
      [`p6-usr-${ts}@example.com`]
    )
    const userId = userRes.rows[0].id
    const sickRes = await pool.query<{ id: string }>(`SELECT id FROM leave_types WHERE code = 'sick'`)
    const sickId = sickRes.rows[0].id

    const past1 = new Date(Date.now() - 24 * 3600 * 1000)
    while (past1.getUTCDay() === 0 || past1.getUTCDay() === 6) {
      past1.setUTCDate(past1.getUTCDate() - 1)
    }
    const day1 = past1.toISOString().slice(0, 10)

    const cleanup = async () => {
      await pool.query('DELETE FROM holidays WHERE holiday_date = $1::date', [day1])
      await pool.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [[userId, adminId]])
      await pool.end()
      if (prevDbUrl === undefined) delete process.env.DATABASE_URL
      else process.env.DATABASE_URL = prevDbUrl
    }

    return { pool, adminId, userId, sickId, day1, monthStr: day1.slice(0, 7), cleanup }
  }

  it('suppresses absent alert & alertsSummary on approved leave, restores on cancel, and omits reason', async () => {
    const fx = await setupPhase6Fixture()
    try {
      const { applyLeave, approveLeave, cancelLeave } = await import('../src/services/leaveService.js')
      const { getDailyAttendance, getAttendanceAlerts, getAttendanceAlertsSummary } = await import(
        '../src/services/attendanceService.js'
      )

      const alertsBefore = await getAttendanceAlerts({
        viewerId: fx.adminId,
        viewerRole: 'super_admin',
        viewerScopeMode: 'all',
        date: fx.day1,
        limit: 50,
        offset: 0
      })
      expect(alertsBefore.items.some((a) => a.user_id === fx.userId && a.reason === 'absent')).toBe(true)

      const req = await applyLeave({
        userId: fx.userId,
        leaveTypeId: fx.sickId,
        startDate: fx.day1,
        endDate: fx.day1,
        startHalf: 'full',
        endHalf: 'full',
        reason: 'Confidential fever'
      })
      await approveLeave({
        requestId: req.request.id,
        actorId: fx.adminId,
        actorRole: 'super_admin',
        actorScopeMode: 'all'
      })

      const daily = await getDailyAttendance({
        viewerId: fx.adminId,
        viewerRole: 'super_admin',
        viewerScopeMode: 'all',
        date: fx.day1,
        limit: 50,
        offset: 0
      })
      expect(daily.items.find((i) => i.user_id === fx.userId)?.status).toBe('on_leave')
      expect(JSON.stringify(daily)).not.toContain('Confidential fever')

      const alertsDuring = await getAttendanceAlerts({
        viewerId: fx.adminId,
        viewerRole: 'super_admin',
        viewerScopeMode: 'all',
        date: fx.day1,
        limit: 50,
        offset: 0
      })
      expect(alertsDuring.items.some((a) => a.user_id === fx.userId)).toBe(false)

      const summaryDuring = await getAttendanceAlertsSummary({
        viewerId: fx.adminId,
        viewerRole: 'super_admin',
        viewerScopeMode: 'all',
        date: fx.day1
      })
      expect(summaryDuring.count).toBe(alertsDuring.total)

      await cancelLeave({
        requestId: req.request.id,
        actorId: fx.adminId,
        actorRole: 'super_admin',
        actorScopeMode: 'all'
      })
      const alertsRestored = await getAttendanceAlerts({
        viewerId: fx.adminId,
        viewerRole: 'super_admin',
        viewerScopeMode: 'all',
        date: fx.day1,
        limit: 50,
        offset: 0
      })
      expect(alertsRestored.items.some((a) => a.user_id === fx.userId && a.reason === 'absent')).toBe(
        true
      )
    } finally {
      await fx.cleanup()
    }
  })

  it('mandatory holiday added after leave approval wins in daily and monthly leave_days', async () => {
    const fx = await setupPhase6Fixture()
    try {
      const { applyLeave, approveLeave, createHoliday } = await import('../src/services/leaveService.js')
      const { getDailyAttendance, getMonthlyAttendance } = await import(
        '../src/services/attendanceService.js'
      )

      const req = await applyLeave({
        userId: fx.userId,
        leaveTypeId: fx.sickId,
        startDate: fx.day1,
        endDate: fx.day1,
        startHalf: 'full',
        endHalf: 'full',
        reason: 'Sick'
      })
      await approveLeave({
        requestId: req.request.id,
        actorId: fx.adminId,
        actorRole: 'super_admin',
        actorScopeMode: 'all'
      })
      await createHoliday({
        holiday_date: fx.day1,
        name: 'Emergency Holiday',
        is_optional: false,
        actorId: fx.adminId
      })

      const daily = await getDailyAttendance({
        viewerId: fx.adminId,
        viewerRole: 'super_admin',
        viewerScopeMode: 'all',
        date: fx.day1,
        limit: 50,
        offset: 0
      })
      expect(daily.items.find((i) => i.user_id === fx.userId)?.status).toBe('holiday')

      const monthly = await getMonthlyAttendance({
        viewerId: fx.adminId,
        viewerRole: 'super_admin',
        viewerScopeMode: 'all',
        month: fx.monthStr,
        limit: 50,
        offset: 0
      })
      expect(monthly.items.find((i) => i.user_id === fx.userId)?.leave_days?.sick).toBe(0)
    } finally {
      await fx.cleanup()
    }
  })

  it('optional holiday does not change expected hours or absent alerts', async () => {
    const fx = await setupPhase6Fixture()
    try {
      const { createHoliday } = await import('../src/services/leaveService.js')
      const { getAttendanceAlerts } = await import('../src/services/attendanceService.js')
      const { getAnalyticsWorkload } = await import('../src/services/analyticsService.js')

      await createHoliday({
        holiday_date: fx.day1,
        name: 'Optional Festival',
        is_optional: true,
        actorId: fx.adminId
      })

      const alerts = await getAttendanceAlerts({
        viewerId: fx.adminId,
        viewerRole: 'super_admin',
        viewerScopeMode: 'all',
        date: fx.day1,
        limit: 50,
        offset: 0
      })
      expect(alerts.items.some((a) => a.user_id === fx.userId && a.reason === 'absent')).toBe(true)

      const wl = await getAnalyticsWorkload({
        viewerId: fx.adminId,
        viewerRole: 'super_admin',
        viewerScopeMode: 'all',
        from: fx.day1,
        to: fx.day1,
        limit: 50,
        offset: 0
      })
      expect(wl.items.find((i) => i.user_id === fx.userId)?.expected_ms).toBe(28_800_000)
    } finally {
      await fx.cleanup()
    }
  })

  it('pending and rejected leave do not affect attendance or absent alerts', async () => {
    const fx = await setupPhase6Fixture()
    try {
      const { applyLeave, rejectLeave } = await import('../src/services/leaveService.js')
      const { getDailyAttendance, getAttendanceAlerts } = await import(
        '../src/services/attendanceService.js'
      )

      const req = await applyLeave({
        userId: fx.userId,
        leaveTypeId: fx.sickId,
        startDate: fx.day1,
        endDate: fx.day1,
        startHalf: 'full',
        endHalf: 'full',
        reason: 'Pending only'
      })
      const dailyPending = await getDailyAttendance({
        viewerId: fx.adminId,
        viewerRole: 'super_admin',
        viewerScopeMode: 'all',
        date: fx.day1,
        limit: 50,
        offset: 0
      })
      expect(dailyPending.items.find((i) => i.user_id === fx.userId)?.status).toBe('absent')

      await rejectLeave({
        requestId: req.request.id,
        actorId: fx.adminId,
        actorRole: 'super_admin',
        actorScopeMode: 'all',
        note: 'Cannot approve'
      })
      const alertsRejected = await getAttendanceAlerts({
        viewerId: fx.adminId,
        viewerRole: 'super_admin',
        viewerScopeMode: 'all',
        date: fx.day1,
        limit: 50,
        offset: 0
      })
      expect(alertsRejected.items.some((a) => a.user_id === fx.userId && a.reason === 'absent')).toBe(
        true
      )
    } finally {
      await fx.cleanup()
    }
  })

  it('halves workload expected_ms on half-day approved leave and adjusts monthly overtime', async () => {
    const fx = await setupPhase6Fixture()
    try {
      const { applyLeave, approveLeave } = await import('../src/services/leaveService.js')
      const { getAnalyticsWorkload, getAnalyticsMonthly } = await import(
        '../src/services/analyticsService.js'
      )

      const req = await applyLeave({
        userId: fx.userId,
        leaveTypeId: fx.sickId,
        startDate: fx.day1,
        endDate: fx.day1,
        startHalf: 'first_half',
        endHalf: 'full',
        reason: 'Half day'
      })
      await approveLeave({
        requestId: req.request.id,
        actorId: fx.adminId,
        actorRole: 'super_admin',
        actorScopeMode: 'all'
      })

      await fx.pool.query(
        `INSERT INTO time_entries (id, user_id, started_at, ended_at, duration_ms, status)
         VALUES (gen_random_uuid(), $1, ($2::date + TIME '13:30:00') AT TIME ZONE 'Asia/Kolkata',
                 ($2::date + TIME '18:30:00') AT TIME ZONE 'Asia/Kolkata', 18000000, 'stopped')`,
        [fx.userId, fx.day1]
      )

      const wl = await getAnalyticsWorkload({
        viewerId: fx.adminId,
        viewerRole: 'super_admin',
        viewerScopeMode: 'all',
        from: fx.day1,
        to: fx.day1,
        limit: 50,
        offset: 0
      })
      expect(wl.items.find((i) => i.user_id === fx.userId)?.expected_ms).toBe(14_400_000)

      const monthly = await getAnalyticsMonthly({
        viewerId: fx.adminId,
        viewerRole: 'super_admin',
        viewerScopeMode: 'all',
        from: fx.day1,
        to: fx.day1,
        limit: 50,
        offset: 0
      })
      // 5h worked - 4h half-day standard = 1h (3,600,000 ms) overtime
      expect(monthly.items.find((i) => i.user_id === fx.userId)?.overtime_ms).toBe(3_600_000)
    } finally {
      await fx.cleanup()
    }
  })

  it('flags tracked time on an approved full-day leave as work_on_leave anomaly', async () => {
    const fx = await setupPhase6Fixture()
    try {
      const { applyLeave, approveLeave } = await import('../src/services/leaveService.js')
      const { getAnalyticsAnomalies } = await import('../src/services/analyticsAnomalyService.js')

      const req = await applyLeave({
        userId: fx.userId,
        leaveTypeId: fx.sickId,
        startDate: fx.day1,
        endDate: fx.day1,
        startHalf: 'full',
        endHalf: 'full',
        reason: 'Full day rest'
      })
      await approveLeave({
        requestId: req.request.id,
        actorId: fx.adminId,
        actorRole: 'super_admin',
        actorScopeMode: 'all'
      })

      await fx.pool.query(
        `INSERT INTO time_entries (id, user_id, started_at, ended_at, duration_ms, status)
         VALUES (gen_random_uuid(), $1, ($2::date + TIME '10:00:00') AT TIME ZONE 'Asia/Kolkata',
                 ($2::date + TIME '12:00:00') AT TIME ZONE 'Asia/Kolkata', 7200000, 'stopped')`,
        [fx.userId, fx.day1]
      )

      const anomalies = await getAnalyticsAnomalies({
        viewerId: fx.adminId,
        viewerRole: 'super_admin',
        viewerScopeMode: 'all',
        from: fx.day1,
        to: fx.day1,
        limit: 50,
        offset: 0
      })
      expect(
        anomalies.items.some((a) => a.user_id === fx.userId && a.anomaly_type === 'work_on_leave')
      ).toBe(true)
      expect(JSON.stringify(anomalies)).not.toContain('Full day rest')
    } finally {
      await fx.cleanup()
    }
  })
})
