import fs from 'node:fs'
import path from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mockQuery = vi.fn()

vi.mock('../src/db.js', () => ({
  getPool: () => ({
    query: (...args: unknown[]) => mockQuery(...args)
  })
}))

const mockGetSchedule = vi.fn(async () => ({
  start_time: '09:00',
  end_time: '18:00',
  grace_minutes: 15,
  working_days: [1, 2, 3, 4, 5],
  timezone: 'Asia/Kolkata',
  standard_daily_minutes: 480,
  min_entry_seconds: 60,
  updated_at: null
}))

vi.mock('../src/services/attendanceScheduleService.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/services/attendanceScheduleService.js')>()
  return {
    ...actual,
    getSchedule: () => mockGetSchedule()
  }
})

import {
  AnalyticsServiceError,
  computeInformationalActivityScore,
  getAnalyticsCompare,
  getAnalyticsMonthly,
  getAnalyticsOvertime,
  getAnalyticsProductivity,
  getAnalyticsWeekly,
  getAnalyticsWorkload
} from '../src/services/analyticsService.js'
import { getMonthlyAttendance } from '../src/services/attendanceService.js'

const IDS = {
  adminAll: '11111111-1111-4111-8111-111111111111',
  adminAssigned: '22222222-2222-4222-8222-222222222222',
  userA: '33333333-3333-4333-8333-333333333333',
  userB: '44444444-4444-4444-8444-444444444444'
}

describe('analyticsService unit', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockQuery.mockReset()
  })

  describe('computeInformationalActivityScore', () => {
    it('returns null when hasInputData is false or activeMs <= 0', () => {
      expect(
        computeInformationalActivityScore({
          activeMs: 3600_000,
          mouseEvents: 100,
          keyEvents: 100,
          hasInputData: false
        })
      ).toBeNull()

      expect(
        computeInformationalActivityScore({
          activeMs: 0,
          mouseEvents: 100,
          keyEvents: 100,
          hasInputData: true
        })
      ).toBeNull()
    })

    it('computes weighted score and caps at 100', () => {
      // 1 min: (30 * 0.6 + 30 * 0.4) / 1 = 18 + 12 = 30 -> (30 / 30) * 100 = 100
      expect(
        computeInformationalActivityScore({
          activeMs: 60_000,
          mouseEvents: 30,
          keyEvents: 30,
          hasInputData: true
        })
      ).toBe(100)

      // 2 min: (30 * 0.6 + 20 * 0.4) / 2 = (18 + 8) / 2 = 13/min -> round((13 / 30) * 100) = 43
      expect(
        computeInformationalActivityScore({
          activeMs: 120_000,
          mouseEvents: 30,
          keyEvents: 20,
          hasInputData: true
        })
      ).toBe(43)
    })

    it('excludes null activity_score from summary.avg_activity_score', async () => {
      mockQuery
        .mockResolvedValueOnce({ rows: [{ cnt: '2' }] })
        .mockResolvedValueOnce({
          rows: [
            {
              user_id: IDS.userA,
              user_name: 'Alice',
              user_email: 'alice@example.com',
              total_duration_ms: 120_000,
              entries_count: 1,
              active_days: 1,
              click_count: 30,
              key_count: 30,
              input_bucket_count: 2
            },
            {
              user_id: IDS.userB,
              user_name: 'Bob',
              user_email: 'bob@example.com',
              total_duration_ms: 120_000,
              entries_count: 1,
              active_days: 1,
              click_count: 0,
              key_count: 0,
              input_bucket_count: 0
            }
          ]
        })
        .mockResolvedValueOnce({ rows: [] })

      const res = await getAnalyticsProductivity({
        viewerId: IDS.adminAll,
        viewerRole: 'admin',
        viewerScopeMode: 'all',
        from: '2026-04-01',
        to: '2026-04-01',
        limit: 10,
        offset: 0
      })

      expect(res.activity_score_label).toBe('Informational')
      expect(res.items[0].activity_score).toBe(50)
      expect(res.items[1].activity_score).toBeNull()
      expect(res.summary.avg_activity_score).toBe(50)
    })
  })

  describe('assigned-scope SQL enforcement', () => {
    it('applies assigned-scope SQL filter across productivity, workload, overtime, weekly, and monthly', async () => {
      // productivity
      mockQuery
        .mockResolvedValueOnce({ rows: [{ cnt: '0' }] })
        .mockResolvedValueOnce({ rows: [] })
      await getAnalyticsProductivity({
        viewerId: IDS.adminAssigned,
        viewerRole: 'admin',
        viewerScopeMode: 'assigned',
        from: '2026-04-01',
        to: '2026-04-02',
        limit: 10,
        offset: 0
      })
      expect(mockQuery.mock.calls[0][0]).toContain('u.id = $1 OR u.admin_id = $1')
      expect(mockQuery.mock.calls[0][1]).toContain(IDS.adminAssigned)

      // workload
      mockQuery.mockReset()
      mockQuery
        .mockResolvedValueOnce({ rows: [{ cnt: '0' }] })
        .mockResolvedValueOnce({ rows: [] })
      await getAnalyticsWorkload({
        viewerId: IDS.adminAssigned,
        viewerRole: 'admin',
        viewerScopeMode: 'assigned',
        from: '2026-04-01',
        to: '2026-04-02',
        limit: 10,
        offset: 0
      })
      expect(mockQuery.mock.calls[0][0]).toContain('u.id = $1 OR u.admin_id = $1')

      // overtime
      mockQuery.mockReset()
      mockQuery
        .mockResolvedValueOnce({ rows: [{ cnt: '0' }] })
        .mockResolvedValueOnce({ rows: [] })
      await getAnalyticsOvertime({
        viewerId: IDS.adminAssigned,
        viewerRole: 'admin',
        viewerScopeMode: 'assigned',
        from: '2026-04-01',
        to: '2026-04-02',
        limit: 10,
        offset: 0
      })
      expect(mockQuery.mock.calls[0][0]).toContain('u.id = $1 OR u.admin_id = $1')

      // weekly (even without userId)
      mockQuery.mockReset()
      mockQuery
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [] })
      await getAnalyticsWeekly({
        viewerId: IDS.adminAssigned,
        viewerRole: 'admin',
        viewerScopeMode: 'assigned',
        from: '2026-04-01',
        to: '2026-04-02',
        limit: 10,
        offset: 0
      })
      expect(mockQuery.mock.calls[0][0]).toContain('u.id = $1 OR u.admin_id = $1')
      expect(mockQuery.mock.calls[1][0]).toContain('u.id = $1 OR u.admin_id = $1')

      // monthly
      mockQuery.mockReset()
      mockQuery
        .mockResolvedValueOnce({ rows: [{ cnt: '0' }] })
        .mockResolvedValueOnce({ rows: [] })
      await getAnalyticsMonthly({
        viewerId: IDS.adminAssigned,
        viewerRole: 'admin',
        viewerScopeMode: 'assigned',
        from: '2026-04-01',
        to: '2026-04-02',
        limit: 10,
        offset: 0
      })
      expect(mockQuery.mock.calls[0][0]).toContain('u.id = $1 OR u.admin_id = $1')
    })
  })

  describe('workload', () => {
    it('counts working days up to today (never future days) and flags > 110% as overloaded', async () => {
      vi.useFakeTimers()
      // 2026-04-08 is Wednesday (Asia/Kolkata). Mon 06, Tue 07, Wed 08 = 3 working days up to today.
      // Thu 09, Fri 10 are future and must NOT count in expected_ms.
      vi.setSystemTime(new Date('2026-04-08T10:00:00Z'))
      try {
        mockQuery
          .mockResolvedValueOnce({ rows: [{ cnt: '2' }] })
          .mockResolvedValueOnce({
            rows: [
              {
                user_id: IDS.userA,
                user_name: 'Alice',
                user_email: 'alice@example.com',
                total_duration_ms: 27 * 3600_000 // 27h vs 24h expected = 112.5% -> overloaded
              },
              {
                user_id: IDS.userB,
                user_name: 'Bob',
                user_email: 'bob@example.com',
                total_duration_ms: 24 * 3600_000 // 24h vs 24h expected = 100% -> normal
              }
            ]
          })

        const res = await getAnalyticsWorkload({
          viewerId: IDS.adminAll,
          viewerRole: 'admin',
          viewerScopeMode: 'all',
          from: '2026-04-06',
          to: '2026-04-10',
          limit: 10,
          offset: 0
        })

        const expectedMs = 3 * 480 * 60 * 1000 // 24h
        expect(res.items[0].expected_ms).toBe(expectedMs)
        expect(res.items[0].status).toBe('overloaded')
        expect(res.items[1].expected_ms).toBe(expectedMs)
        expect(res.items[1].status).toBe('normal')
        expect(res.summary.overloaded_count).toBe(1)
        expect(res.summary.normal_count).toBe(1)
      } finally {
        vi.useRealTimers()
      }
    })
  })

  describe('overtime parity with attendanceService.getMonthlyAttendance', () => {
    it('matches getMonthlyAttendance overtime for the same daily fixture including an off-day = 0', async () => {
      vi.useFakeTimers()
      vi.setSystemTime(new Date('2026-04-20T10:00:00Z'))
      try {
        // 2026-04-02 (Thu, working day): 10h worked => 2h overtime
        // 2026-04-04 (Sat, off day): 5h worked => 0h overtime (off-day = 0)
        const dailyRows = [
          {
            user_id: IDS.userA,
            local_date: '2026-04-02',
            first_qualifying_started_at: '2026-04-02T03:30:00.000Z',
            last_qualifying_ended_at: '2026-04-02T13:30:00.000Z',
            all_stopped_duration_ms: 10 * 3600_000,
            has_open_entry: false,
            earliest_open_started_at: null
          },
          {
            user_id: IDS.userA,
            local_date: '2026-04-04',
            first_qualifying_started_at: '2026-04-04T04:00:00.000Z',
            last_qualifying_ended_at: '2026-04-04T09:00:00.000Z',
            all_stopped_duration_ms: 5 * 3600_000,
            has_open_entry: false,
            earliest_open_started_at: null
          }
        ]

        // 1) Analytics overtime
        mockQuery
          .mockResolvedValueOnce({ rows: [{ cnt: '1' }] })
          .mockResolvedValueOnce({
            rows: [
              {
                user_id: IDS.userA,
                user_name: 'Alice',
                user_email: 'alice@example.com',
                total_duration_ms: 15 * 3600_000
              }
            ]
          })
          .mockResolvedValueOnce({ rows: dailyRows })

        const analyticsRes = await getAnalyticsOvertime({
          viewerId: IDS.adminAll,
          viewerRole: 'admin',
          viewerScopeMode: 'all',
          from: '2026-04-01',
          to: '2026-04-10',
          limit: 10,
          offset: 0
        })

        // 2) Attendance monthly
        mockQuery.mockReset()
        mockQuery
          .mockResolvedValueOnce({ rows: [{ cnt: '1' }] })
          .mockResolvedValueOnce({
            rows: [
              {
                user_id: IDS.userA,
                user_name: 'Alice',
                user_email: 'alice@example.com',
                created_local_date: '2026-01-01'
              }
            ]
          })
          .mockResolvedValueOnce({ rows: dailyRows })

        const monthlyAttendance = await getMonthlyAttendance({
          viewerId: IDS.adminAll,
          viewerRole: 'admin',
          viewerScopeMode: 'all',
          month: '2026-04',
          limit: 10,
          offset: 0
        })

        expect(analyticsRes.items[0].overtime_ms).toBe(2 * 3600_000)
        expect(analyticsRes.items[0].overtime_ms).toBe(monthlyAttendance.items[0].overtime_ms)
      } finally {
        vi.useRealTimers()
      }
    })
  })

  describe('partial flags & range bounds', () => {
    it('marks cut weeks and cut months as partial: true and rejects > 92 days', async () => {
      // Weekly: 2026-04-01 (Wed) to 2026-04-09 (Thu) -> week 1 and week 2 are both partial
      mockQuery
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [] })
      const weekly = await getAnalyticsWeekly({
        viewerId: IDS.adminAll,
        viewerRole: 'admin',
        viewerScopeMode: 'all',
        from: '2026-04-01',
        to: '2026-04-09',
        limit: 10,
        offset: 0
      })
      expect(weekly.weeks).toHaveLength(2)
      expect(weekly.weeks[0].partial).toBe(true)
      expect(weekly.weeks[1].partial).toBe(true)

      // Monthly: 2026-04-05 to 2026-04-15 -> 2026-04 is partial
      mockQuery.mockReset()
      mockQuery
        .mockResolvedValueOnce({ rows: [{ cnt: '0' }] })
        .mockResolvedValueOnce({ rows: [] })
      const monthly = await getAnalyticsMonthly({
        viewerId: IDS.adminAll,
        viewerRole: 'admin',
        viewerScopeMode: 'all',
        from: '2026-04-05',
        to: '2026-04-15',
        limit: 10,
        offset: 0
      })
      expect(monthly.months).toHaveLength(1)
      expect(monthly.months[0].partial).toBe(true)

      // > 92 days rejected
      await expect(
        getAnalyticsProductivity({
          viewerId: IDS.adminAll,
          viewerRole: 'admin',
          viewerScopeMode: 'all',
          from: '2026-01-01',
          to: '2026-05-01',
          limit: 10,
          offset: 0
        })
      ).rejects.toThrow(AnalyticsServiceError)
    })
  })

  describe('created_local_date, today-before-end_time, and SQL parameter order', () => {
    it('caps absences to days since created_local_date for a user created 3 days ago in a 30-day range', async () => {
      vi.useFakeTimers()
      // 2026-04-16T06:00:00Z = 2026-04-16 11:30 IST (Thursday, before 18:00 end_time)
      // Created 3 days ago: 2026-04-13 (Mon). Mon 13, Tue 14, Wed 15 = 3 past working days; Thu 16 is today before end_time.
      vi.setSystemTime(new Date('2026-04-16T06:00:00.000Z'))
      try {
        mockQuery
          .mockResolvedValueOnce({ rows: [{ cnt: '1' }] })
          .mockResolvedValueOnce({
            rows: [
              {
                user_id: IDS.userA,
                user_name: 'Alice',
                user_email: 'alice@example.com',
                created_local_date: '2026-04-13',
                total_duration_ms: 0
              }
            ]
          })
          .mockResolvedValueOnce({ rows: [] })

        const res = await getAnalyticsMonthly({
          viewerId: IDS.adminAll,
          viewerRole: 'admin',
          viewerScopeMode: 'all',
          from: '2026-03-18',
          to: '2026-04-16',
          limit: 10,
          offset: 0
        })

        expect(res.items[0].absences).toBe(3)
        expect(res.items[0].absences).toBeLessThanOrEqual(3)
      } finally {
        vi.useRealTimers()
      }
    })

    it('counts 0 absences when today is before end_time and user has no timer today', async () => {
      vi.useFakeTimers()
      // 2026-04-16T06:00:00Z = 2026-04-16 11:30 IST (< 18:00 end_time)
      vi.setSystemTime(new Date('2026-04-16T06:00:00.000Z'))
      try {
        mockQuery
          .mockResolvedValueOnce({ rows: [{ cnt: '1' }] })
          .mockResolvedValueOnce({
            rows: [
              {
                user_id: IDS.userA,
                user_name: 'Alice',
                user_email: 'alice@example.com',
                created_local_date: '2026-04-01',
                total_duration_ms: 0
              }
            ]
          })
          .mockResolvedValueOnce({ rows: [] })

        const res = await getAnalyticsMonthly({
          viewerId: IDS.adminAll,
          viewerRole: 'admin',
          viewerScopeMode: 'all',
          from: '2026-04-16',
          to: '2026-04-16',
          limit: 10,
          offset: 0
        })

        expect(res.items[0].absences).toBe(0)
      } finally {
        vi.useRealTimers()
      }
    })

    it('matches getMonthlyAttendance on days_present, late_days, absences, and overtime_ms for a mid-month user', async () => {
      vi.useFakeTimers()
      // 2026-04-16T14:00:00Z = 2026-04-16 19:30 IST (after 18:00 end_time)
      vi.setSystemTime(new Date('2026-04-16T14:00:00.000Z'))
      try {
        // User created 2026-04-13 (Mon):
        // Mon 13: checked in at 10:00 IST (04:30Z, late), worked 10h -> present, late, 2h OT
        // Tue 14: no entry -> absent
        // Wed 15: checked in at 09:00 IST (03:30Z, on time), worked 8h -> present
        // Thu 16: no entry (after 18:00) -> absent
        const dailyRows = [
          {
            user_id: IDS.userA,
            local_date: '2026-04-13',
            first_qualifying_started_at: '2026-04-13T04:30:00.000Z',
            last_qualifying_ended_at: '2026-04-13T14:30:00.000Z',
            all_stopped_duration_ms: 10 * 3600_000,
            has_open_entry: false,
            earliest_open_started_at: null
          },
          {
            user_id: IDS.userA,
            local_date: '2026-04-15',
            first_qualifying_started_at: '2026-04-15T03:30:00.000Z',
            last_qualifying_ended_at: '2026-04-15T11:30:00.000Z',
            all_stopped_duration_ms: 8 * 3600_000,
            has_open_entry: false,
            earliest_open_started_at: null
          }
        ]

        // 1) Analytics monthly for 2026-04-01..2026-04-30
        mockQuery
          .mockResolvedValueOnce({ rows: [{ cnt: '1' }] })
          .mockResolvedValueOnce({
            rows: [
              {
                user_id: IDS.userA,
                user_name: 'Alice',
                user_email: 'alice@example.com',
                created_local_date: '2026-04-13',
                total_duration_ms: 18 * 3600_000
              }
            ]
          })
          .mockResolvedValueOnce({ rows: dailyRows })

        const analyticsMonthly = await getAnalyticsMonthly({
          viewerId: IDS.adminAll,
          viewerRole: 'admin',
          viewerScopeMode: 'all',
          from: '2026-04-01',
          to: '2026-04-30',
          limit: 10,
          offset: 0
        })

        // 2) Attendance monthly for 2026-04
        mockQuery.mockReset()
        mockQuery
          .mockResolvedValueOnce({ rows: [{ cnt: '1' }] })
          .mockResolvedValueOnce({
            rows: [
              {
                user_id: IDS.userA,
                user_name: 'Alice',
                user_email: 'alice@example.com',
                created_local_date: '2026-04-13'
              }
            ]
          })
          .mockResolvedValueOnce({ rows: dailyRows })

        const attendanceMonthly = await getMonthlyAttendance({
          viewerId: IDS.adminAll,
          viewerRole: 'admin',
          viewerScopeMode: 'all',
          month: '2026-04',
          limit: 10,
          offset: 0
        })

        expect(analyticsMonthly.items[0].days_present).toBe(attendanceMonthly.items[0].days_present)
        expect(analyticsMonthly.items[0].late_days).toBe(attendanceMonthly.items[0].late_days)
        expect(analyticsMonthly.items[0].absences).toBe(attendanceMonthly.items[0].absences)
        expect(analyticsMonthly.items[0].overtime_ms).toBe(attendanceMonthly.items[0].overtime_ms)
        expect(analyticsMonthly.items[0].days_present).toBe(2)
        expect(analyticsMonthly.items[0].late_days).toBe(1)
        expect(analyticsMonthly.items[0].absences).toBe(2)
        expect(analyticsMonthly.items[0].overtime_ms).toBe(2 * 3600_000)
      } finally {
        vi.useRealTimers()
      }
    })

    it('computes workload expected_ms from created_local_date up to today for a user created 3 days ago', async () => {
      vi.useFakeTimers()
      // 2026-04-16 is Thursday IST. Created 3 days ago: 2026-04-13 (Mon).
      // Working days from 2026-04-13 to 2026-04-16 = 4 days (Mon, Tue, Wed, Thu) = 32h.
      vi.setSystemTime(new Date('2026-04-16T06:00:00.000Z'))
      try {
        mockQuery
          .mockResolvedValueOnce({ rows: [{ cnt: '1' }] })
          .mockResolvedValueOnce({
            rows: [
              {
                user_id: IDS.userA,
                user_name: 'Alice',
                user_email: 'alice@example.com',
                created_local_date: '2026-04-13',
                total_duration_ms: 32 * 3600_000
              }
            ]
          })

        const res = await getAnalyticsWorkload({
          viewerId: IDS.adminAll,
          viewerRole: 'admin',
          viewerScopeMode: 'all',
          from: '2026-03-18',
          to: '2026-04-16',
          limit: 10,
          offset: 0
        })

        expect(res.items[0].expected_ms).toBe(4 * 480 * 60 * 1000)
        expect(res.items[0].utilization_pct).toBe(100)
        expect(res.items[0].status).toBe('normal')
      } finally {
        vi.useRealTimers()
      }
    })

    it('passes SQL parameters (timezone, limit, offset) in exact order for workload, compare, and monthly', async () => {
      // 1) workload
      mockQuery
        .mockResolvedValueOnce({ rows: [{ cnt: '0' }] })
        .mockResolvedValueOnce({ rows: [] })
      await getAnalyticsWorkload({
        viewerId: IDS.adminAll,
        viewerRole: 'admin',
        viewerScopeMode: 'all',
        from: '2026-04-01',
        to: '2026-04-10',
        limit: 15,
        offset: 30
      })
      const workloadSql = String(mockQuery.mock.calls[1][0])
      const workloadParams = mockQuery.mock.calls[1][1] as unknown[]
      expect(workloadSql).toContain('(u.created_at AT TIME ZONE $3)::date::text AS created_local_date')
      expect(workloadSql).toContain('LIMIT $4 OFFSET $5')
      expect(workloadParams.slice(2)).toEqual(['Asia/Kolkata', 15, 30])

      // 2) compare
      mockQuery.mockReset()
      mockQuery.mockResolvedValueOnce({ rows: [] })
      await getAnalyticsCompare({
        viewerId: IDS.adminAll,
        viewerRole: 'admin',
        viewerScopeMode: 'all',
        userIds: [IDS.userA, IDS.userB],
        from: '2026-04-01',
        to: '2026-04-10'
      })
      const compareSql = String(mockQuery.mock.calls[0][0])
      const compareParams = mockQuery.mock.calls[0][1] as unknown[]
      expect(compareSql).toContain('(u.created_at AT TIME ZONE $4)::date::text AS created_local_date')
      expect(compareParams[3]).toBe('Asia/Kolkata')

      // 3) monthly
      mockQuery.mockReset()
      mockQuery
        .mockResolvedValueOnce({ rows: [{ cnt: '0' }] })
        .mockResolvedValueOnce({ rows: [] })
      await getAnalyticsMonthly({
        viewerId: IDS.adminAll,
        viewerRole: 'admin',
        viewerScopeMode: 'all',
        from: '2026-04-01',
        to: '2026-04-10',
        limit: 25,
        offset: 50
      })
      const monthlySql = String(mockQuery.mock.calls[1][0])
      const monthlyParams = mockQuery.mock.calls[1][1] as unknown[]
      expect(monthlySql).toContain('(u.created_at AT TIME ZONE $3)::date::text AS created_local_date')
      expect(monthlySql).toContain('LIMIT $4 OFFSET $5')
      expect(monthlyParams.slice(2)).toEqual(['Asia/Kolkata', 25, 50])
    })

    it('uses input_users_duration_ms (not total_duration_ms) for weekly activity_score and returns null when no input rows exist', async () => {
      // (a) 2 users in week 2026-04-06..2026-04-12:
      // User 1 has input rows with 60_000 ms duration; User 2 has no input rows with 540_000 ms duration.
      mockQuery
        .mockResolvedValueOnce({
          rows: [
            {
              week_start: '2026-04-06',
              total_duration_ms: 600_000,
              input_users_duration_ms: 60_000,
              entries_count: 2,
              active_users: 2
            }
          ]
        })
        .mockResolvedValueOnce({
          rows: [
            {
              week_start: '2026-04-06',
              click_count: 30,
              key_count: 30,
              input_bucket_count: 1
            }
          ]
        })

      const weeklyWithInput = await getAnalyticsWeekly({
        viewerId: IDS.adminAssigned,
        viewerRole: 'admin',
        viewerScopeMode: 'assigned',
        from: '2026-04-06',
        to: '2026-04-12',
        limit: 10,
        offset: 0
      })

      const expectedNonDiluted = computeInformationalActivityScore({
        activeMs: 60_000,
        mouseEvents: 30,
        keyEvents: 30,
        hasInputData: true
      })
      const dilutedScore = computeInformationalActivityScore({
        activeMs: 600_000,
        mouseEvents: 30,
        keyEvents: 30,
        hasInputData: true
      })

      expect(weeklyWithInput.weeks[0].total_duration_ms).toBe(600_000)
      expect(weeklyWithInput.weeks[0].activity_score).toBe(expectedNonDiluted)
      expect(weeklyWithInput.weeks[0].activity_score).not.toBe(dilutedScore)

      // (c) SQL contains input_users_duration_ms and last three queryParams are [fromUtc, toUtc, timezone]
      const teSql = String(mockQuery.mock.calls[0][0])
      const teParams = mockQuery.mock.calls[0][1] as unknown[]
      expect(teSql).toContain('input_users_duration_ms')
      expect(teParams[0]).toBe(IDS.adminAssigned)
      expect(teParams.slice(-3)).toEqual([
        '2026-04-05T18:30:00.000Z',
        '2026-04-12T18:29:59.999Z',
        'Asia/Kolkata'
      ])

      // (b) nobody has input rows -> activity_score is null
      mockQuery.mockReset()
      mockQuery
        .mockResolvedValueOnce({
          rows: [
            {
              week_start: '2026-04-06',
              total_duration_ms: 600_000,
              input_users_duration_ms: 0,
              entries_count: 2,
              active_users: 2
            }
          ]
        })
        .mockResolvedValueOnce({ rows: [] })

      const weeklyNoInput = await getAnalyticsWeekly({
        viewerId: IDS.adminAll,
        viewerRole: 'admin',
        viewerScopeMode: 'all',
        from: '2026-04-06',
        to: '2026-04-12',
        limit: 10,
        offset: 0
      })
      expect(weeklyNoInput.weeks[0].activity_score).toBeNull()
    })

    it('only references valid input_buckets columns from migration v4 in analyticsService.ts SQL', () => {
      const migrationsSrc = fs.readFileSync(
        path.resolve(__dirname, '../src/migrations/index.ts'),
        'utf8'
      )
      const tableMatch = migrationsSrc.match(
        /CREATE TABLE IF NOT EXISTS input_buckets\s*\(([\s\S]*?)\);/
      )
      expect(tableMatch).not.toBeNull()
      const columnLines = tableMatch![1]
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l.length > 0 && !l.startsWith('PRIMARY KEY'))
      const validColumns = new Set(columnLines.map((l) => l.split(/\s+/)[0]))
      expect(validColumns).toEqual(
        new Set([
          'entry_id',
          'bucket_start',
          'user_id',
          'key_count',
          'click_count',
          'mouse_active_seconds',
          'created_at',
          'updated_at'
        ])
      )

      const serviceSrc = fs.readFileSync(
        path.resolve(__dirname, '../src/services/analyticsService.ts'),
        'utf8'
      )
      expect(serviceSrc).not.toMatch(/\b(mouse_events|key_events|scroll_events)\b/)

      const bRefs = Array.from(serviceSrc.matchAll(/\bb\.([a-z_]+)\b/g)).map((m) => m[1])
      expect(bRefs.length).toBeGreaterThan(0)
      for (const col of bRefs) {
        expect(validColumns.has(col)).toBe(true)
      }
    })
  })
})
