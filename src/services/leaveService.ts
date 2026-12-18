// server/src/services/leaveService.ts
// Online-only Leave & Holiday Management with transactional balance locking and audit logging.

import type pg from 'pg'
import { getPool } from '../db.js'
import type {
  AdminScopeMode,
  LeaveCode,
  LeaveHalfSlot,
  LeaveRequestStatus,
  UserRole
} from '../types.js'
import { loadNormalizedSchedule } from './analyticsService.js'
import { recordAuditLog } from './auditService.js'
import {
  type NotificationRow,
  createNotifications,
  emitAfterCommit,
  getAllActiveUserIds,
  getLeaveAppliedApproverIds
} from './notificationService.js'
import { appendAssignedUserScopeCondition, canAccessUserInAssignedScope, escapeLikePattern } from './scopeService.js'

function formatLeaveDateSpan(startDate: string, endDate: string): string {
  return startDate === endDate ? startDate : `${startDate} to ${endDate}`
}

export function canViewOrReviewLeaveRequest(
  actorRole: UserRole,
  applicantRole: UserRole
): boolean {
  if (applicantRole === 'admin') {
    return actorRole === 'super_admin'
  }
  return true
}

export const LEAVE_POLICY_CONSTANTS = {
  SICK_LEAVE_MAX_BACKDATE_DAYS: 7
} as const

export interface HolidayConflict {
  date: string
  name: string
}

export class LeaveServiceError extends Error {
  status: number
  details?: { conflicts?: HolidayConflict[] }
  constructor(status: number, message: string, details?: { conflicts?: HolidayConflict[] }) {
    super(message)
    this.status = status
    this.details = details
    this.name = 'LeaveServiceError'
  }
}

export interface ComputedLeaveDay {
  leave_date: string
  day_fraction: 0.5 | 1.0
  half_slot: LeaveHalfSlot
  year: number
}

export interface LeavePolicyItem {
  leave_type_id: string
  code: LeaveCode
  name: string
  is_paid: boolean
  yearly_quota: number
  allow_half_day: boolean
  max_consecutive_days: number | null
  min_notice_days: number
  carry_forward_max: number
  reason_required: boolean
  updated_at: string
}

export interface LeaveBalanceItem {
  user_id: string
  user_name?: string
  user_email?: string
  leave_type_id: string
  code: LeaveCode
  name: string
  is_paid: boolean
  year: number
  allocated: number
  carried_forward: number
  adjustment: number
  used: number
  pending: number
  remaining: number
}

export interface LeaveRequestItem {
  id: string
  user_id: string
  user_name?: string
  user_email?: string
  user_role?: UserRole
  canReview?: boolean
  leave_type_id: string
  leave_code: LeaveCode
  leave_name: string
  start_date: string
  end_date: string
  start_half: LeaveHalfSlot
  end_half: LeaveHalfSlot
  total_days: number
  reason?: string
  status: LeaveRequestStatus
  reviewed_by: string | null
  reviewed_at: string | null
  review_note: string | null
  created_at: string
}

export interface HolidayItem {
  id: string
  holiday_date: string
  name: string
  created_at: string
}

const DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/

function parseDateOnlyUtc(dateStr: string): Date {
  const m = DATE_ONLY_RE.exec(dateStr)
  if (!m) throw new LeaveServiceError(400, `Invalid date: ${dateStr}`)
  const y = Number(m[1])
  const mo = Number(m[2])
  const d = Number(m[3])
  const dt = new Date(Date.UTC(y, mo - 1, d))
  if (
    dt.getUTCFullYear() !== y ||
    dt.getUTCMonth() !== mo - 1 ||
    dt.getUTCDate() !== d
  ) {
    throw new LeaveServiceError(400, `Invalid calendar date: ${dateStr}`)
  }
  return dt
}

function formatUtcDateOnly(dt: Date): string {
  const y = dt.getUTCFullYear()
  const m = String(dt.getUTCMonth() + 1).padStart(2, '0')
  const d = String(dt.getUTCDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

function getIsoDayOfWeek(dt: Date): number {
  const day = dt.getUTCDay()
  return day === 0 ? 7 : day
}

/**
 * Pure calculation of leave days across [startDate..endDate], excluding
 * schedule weekly-offs and holidays, and applying half-day fractions on boundaries.
 */
export function computeLeaveDays(input: {
  startDate: string
  endDate: string
  startHalf: LeaveHalfSlot
  endHalf: LeaveHalfSlot
  workingDays: number[]
  holidays: Iterable<string>
}): { days: ComputedLeaveDay[]; totalDays: number } {
  const startDt = parseDateOnlyUtc(input.startDate)
  const endDt = parseDateOnlyUtc(input.endDate)
  if (startDt.getTime() > endDt.getTime()) {
    throw new LeaveServiceError(400, 'start_date cannot be after end_date')
  }

  if (
    input.startDate === input.endDate &&
    input.startHalf !== 'full' &&
    input.endHalf !== 'full' &&
    input.startHalf !== input.endHalf
  ) {
    throw new LeaveServiceError(
      400,
      'Single-day leave cannot specify conflicting start_half and end_half slots'
    )
  }

  const workingSet = new Set(input.workingDays)
  const holidaySet = new Set(input.holidays)
  const days: ComputedLeaveDay[] = []

  const cursor = new Date(startDt.getTime())
  while (cursor.getTime() <= endDt.getTime()) {
    const dateStr = formatUtcDateOnly(cursor)
    const isoDow = getIsoDayOfWeek(cursor)
    if (workingSet.has(isoDow) && !holidaySet.has(dateStr)) {
      let halfSlot: LeaveHalfSlot = 'full'
      let fraction: 0.5 | 1.0 = 1.0

      if (input.startDate === input.endDate) {
        if (input.startHalf !== 'full' || input.endHalf !== 'full') {
          halfSlot = input.startHalf !== 'full' ? input.startHalf : input.endHalf
          fraction = 0.5
        }
      } else if (dateStr === input.startDate && input.startHalf !== 'full') {
        halfSlot = input.startHalf
        fraction = 0.5
      } else if (dateStr === input.endDate && input.endHalf !== 'full') {
        halfSlot = input.endHalf
        fraction = 0.5
      }

      days.push({
        leave_date: dateStr,
        day_fraction: fraction,
        half_slot: halfSlot,
        year: Number(dateStr.slice(0, 4))
      })
    }
    cursor.setUTCDate(cursor.getUTCDate() + 1)
  }

  const totalDays = Math.round(days.reduce((sum, d) => sum + d.day_fraction, 0) * 10) / 10
  return { days, totalDays }
}

function requirePgPool(): pg.Pool {
  const pool = getPool()
  if (!pool) throw new LeaveServiceError(503, 'Leave management requires PostgreSQL')
  return pool
}

async function fetchHolidaysSet(
  executor: pg.Pool | pg.PoolClient,
  startDate: string,
  endDate: string
): Promise<Set<string>> {
  const res = await executor.query<{ holiday_date: string }>(
    `SELECT holiday_date::text AS holiday_date
     FROM holidays
     WHERE holiday_date >= $1::date AND holiday_date <= $2::date`,
    [startDate, endDate]
  )
  return new Set(res.rows.map((r) => r.holiday_date.slice(0, 10)))
}

export interface LeaveYearBalanceImpact {
  year: number
  requested_days: number
  remaining_before: number | null
  remaining_after: number | null
}

export interface LeavePreviewResult {
  days: Array<{ date: string; fraction: number }>
  total_days: number
  per_year_balance_impact: LeaveYearBalanceImpact[]
  errors: string[]
}

async function lockAndCheckBalanceForYears(input: {
  client: pg.Pool | pg.PoolClient
  userId: string
  leaveTypeId: string
  leaveCode: LeaveCode
  yearlyQuota: number
  currentLocalYear: number
  daysByYear: Map<number, number>
  excludeRequestId?: string
  insufficientStatus?: number
  dryRun?: boolean
  errorsOut?: string[]
}): Promise<LeaveYearBalanceImpact[]> {
  const impacts: LeaveYearBalanceImpact[] = []
  const sortedYears = [...input.daysByYear.keys()].sort((a, b) => a - b)

  if (input.leaveCode === 'unpaid') {
    for (const year of sortedYears) {
      impacts.push({
        year,
        requested_days: input.daysByYear.get(year) ?? 0,
        remaining_before: null,
        remaining_after: null
      })
    }
    return impacts
  }

  for (const year of sortedYears) {
    const needed = input.daysByYear.get(year) ?? 0
    if (!input.dryRun && year <= input.currentLocalYear) {
      await input.client.query(
        `INSERT INTO leave_balances (user_id, leave_type_id, year, allocated, carried_forward, adjustment)
         VALUES ($1, $2, $3, $4, 0, 0)
         ON CONFLICT (user_id, leave_type_id, year) DO NOTHING`,
        [input.userId, input.leaveTypeId, year, input.yearlyQuota]
      )
    }

    const balRes = await input.client.query<{
      id: string
      allocated: string | number
      carried_forward: string | number
      adjustment: string | number
    }>(
      `SELECT id, allocated, carried_forward, adjustment
       FROM leave_balances
       WHERE user_id = $1 AND leave_type_id = $2 AND year = $3
       ${input.dryRun ? '' : 'FOR UPDATE'}`,
      [input.userId, input.leaveTypeId, year]
    )

    if (balRes.rows.length === 0 && (!input.dryRun || year > input.currentLocalYear)) {
      const msg = `No leave allocation found for year ${year}`
      if (input.dryRun && input.errorsOut) {
        input.errorsOut.push(msg)
        impacts.push({
          year,
          requested_days: needed,
          remaining_before: 0,
          remaining_after: Math.round((0 - needed) * 10) / 10
        })
        continue
      }
      throw new LeaveServiceError(input.insufficientStatus ?? 400, msg)
    }

    const bal = balRes.rows[0]
    const totalGrant = bal
      ? Number(bal.allocated) + Number(bal.carried_forward) + Number(bal.adjustment)
      : input.yearlyQuota

    const usageParams: unknown[] = [input.userId, input.leaveTypeId, year]
    let excludeSql = ''
    if (input.excludeRequestId) {
      usageParams.push(input.excludeRequestId)
      excludeSql = `AND r.id <> $4`
    }

    const usageRes = await input.client.query<{ used_days: string | number }>(
      `SELECT COALESCE(SUM(d.day_fraction), 0)::numeric(6,1) AS used_days
       FROM leave_request_days d
       INNER JOIN leave_requests r ON r.id = d.request_id
       WHERE d.user_id = $1
         AND r.leave_type_id = $2
         AND EXTRACT(YEAR FROM d.leave_date)::int = $3
         AND r.status IN ('pending', 'approved')
         ${excludeSql}`,
      usageParams
    )

    const committed = Number(usageRes.rows[0]?.used_days ?? 0)
    const remaining = Math.round((totalGrant - committed) * 10) / 10
    const remainingAfter = Math.round((remaining - needed) * 10) / 10
    impacts.push({
      year,
      requested_days: needed,
      remaining_before: remaining,
      remaining_after: remainingAfter
    })

    if (remaining < needed) {
      const msg = `Insufficient leave balance for ${year}: requested ${needed} day(s), remaining ${Math.max(0, remaining)} day(s)`
      if (input.dryRun && input.errorsOut) {
        input.errorsOut.push(msg)
      } else {
        throw new LeaveServiceError(input.insufficientStatus ?? 400, msg)
      }
    }
  }

  return impacts
}

async function checkDayOverlaps(input: {
  client: pg.Pool | pg.PoolClient
  userId: string
  days: ComputedLeaveDay[]
  excludeRequestId?: string
  dryRun?: boolean
  errorsOut?: string[]
}): Promise<void> {
  if (input.days.length === 0) return
  const dates = input.days.map((d) => d.leave_date)
  const params: unknown[] = [input.userId, dates]
  let excludeSql = ''
  if (input.excludeRequestId) {
    params.push(input.excludeRequestId)
    excludeSql = 'AND r.id <> $3'
  }

  const existingRes = await input.client.query<{
    leave_date: string
    day_fraction: string | number
    half_slot: LeaveHalfSlot
  }>(
    `SELECT d.leave_date::text AS leave_date, d.day_fraction, d.half_slot
     FROM leave_request_days d
     INNER JOIN leave_requests r ON r.id = d.request_id
     WHERE d.user_id = $1
       AND r.status IN ('pending', 'approved')
       AND d.leave_date = ANY($2::date[])
       ${excludeSql}`,
    params
  )

  const byDate = new Map<string, Array<{ fraction: number; halfSlot: LeaveHalfSlot }>>()
  for (const row of existingRes.rows) {
    const key = row.leave_date.slice(0, 10)
    const list = byDate.get(key) ?? []
    list.push({ fraction: Number(row.day_fraction), halfSlot: row.half_slot })
    byDate.set(key, list)
  }

  for (const d of input.days) {
    const existingList = byDate.get(d.leave_date) ?? []
    const existingSum = existingList.reduce((s, item) => s + item.fraction, 0)
    if (existingSum + d.day_fraction > 1.0) {
      const msg = `Overlapping leave request exists on ${d.leave_date}`
      if (input.dryRun && input.errorsOut) {
        input.errorsOut.push(msg)
        continue
      }
      throw new LeaveServiceError(409, msg)
    }
    if (
      d.day_fraction === 0.5 &&
      existingList.some((item) => item.halfSlot === d.half_slot)
    ) {
      const msg = `Overlapping ${d.half_slot} leave request already exists on ${d.leave_date}`
      if (input.dryRun && input.errorsOut) {
        input.errorsOut.push(msg)
        continue
      }
      throw new LeaveServiceError(409, msg)
    }
  }
}

export async function listLeaveTypesAndPolicies(): Promise<{ items: LeavePolicyItem[] }> {
  const pool = requirePgPool()
  const res = await pool.query<{
    leave_type_id: string
    code: LeaveCode
    name: string
    is_paid: boolean
    yearly_quota: string | number
    allow_half_day: boolean
    max_consecutive_days: number | null
    min_notice_days: number
    carry_forward_max: string | number
    reason_required: boolean
    updated_at: Date | string
  }>(
    `SELECT
       lt.id AS leave_type_id,
       lt.code,
       lt.name,
       lt.is_paid,
       lp.yearly_quota,
       lp.allow_half_day,
       lp.max_consecutive_days,
       lp.min_notice_days,
       lp.carry_forward_max,
       lp.reason_required,
       lp.updated_at
     FROM leave_types lt
     INNER JOIN leave_policies lp ON lp.leave_type_id = lt.id
     ORDER BY CASE lt.code
       WHEN 'casual' THEN 1
       WHEN 'sick' THEN 2
       WHEN 'paid' THEN 3
       ELSE 4
     END ASC`
  )

  return {
    items: res.rows.map((r) => ({
      leave_type_id: r.leave_type_id,
      code: r.code,
      name: r.name,
      is_paid: r.is_paid,
      yearly_quota: Number(r.yearly_quota),
      allow_half_day: r.allow_half_day,
      max_consecutive_days: r.max_consecutive_days,
      min_notice_days: Number(r.min_notice_days),
      carry_forward_max: Number(r.carry_forward_max),
      reason_required: r.reason_required,
      updated_at: new Date(r.updated_at).toISOString()
    }))
  }
}

export async function updateLeavePolicy(input: {
  leaveTypeId: string
  yearly_quota: number
  allow_half_day: boolean
  max_consecutive_days: number | null
  min_notice_days: number
  carry_forward_max: number
  reason_required: boolean
  actorId: string
}): Promise<{ policy: LeavePolicyItem }> {
  const pool = requirePgPool()
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const updRes = await client.query<{ id: string }>(
      `UPDATE leave_policies
       SET yearly_quota = $2,
           allow_half_day = $3,
           max_consecutive_days = $4,
           min_notice_days = $5,
           carry_forward_max = $6,
           reason_required = $7,
           updated_by = $8,
           updated_at = NOW()
       WHERE leave_type_id = $1
       RETURNING id`,
      [
        input.leaveTypeId,
        input.yearly_quota,
        input.allow_half_day,
        input.max_consecutive_days,
        input.min_notice_days,
        input.carry_forward_max,
        input.reason_required,
        input.actorId
      ]
    )
    if (updRes.rows.length === 0) {
      throw new LeaveServiceError(404, 'Leave type policy not found')
    }

    await recordAuditLog({
      actorId: input.actorId,
      action: 'leave.policy.update',
      targetType: 'leave_policy',
      targetId: updRes.rows[0].id,
      metadata: {
        leave_type_id: input.leaveTypeId,
        yearly_quota: input.yearly_quota,
        allow_half_day: input.allow_half_day,
        min_notice_days: input.min_notice_days,
        carry_forward_max: input.carry_forward_max
      },
      client
    })
    await client.query('COMMIT')
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    throw err
  } finally {
    client.release()
  }

  const all = await listLeaveTypesAndPolicies()
  const found = all.items.find((p) => p.leave_type_id === input.leaveTypeId)
  if (!found) throw new LeaveServiceError(404, 'Leave type policy not found')
  return { policy: found }
}

function computeRemainingLeaveBalance(params: {
  allocated: number
  carriedForward: number
  adjustment: number
  used: number
  pending: number
}): number {
  return (
    Math.round(
      (params.allocated +
        params.carriedForward +
        params.adjustment -
        params.used -
        params.pending) *
        10
    ) / 10
  )
}

export async function getMyLeaveBalances(input: {
  userId: string
  year?: number
}): Promise<{ year: number; items: LeaveBalanceItem[] }> {
  const pool = requirePgPool()
  const { nowLocal } = await loadNormalizedSchedule()
  const year = input.year ?? Number(nowLocal.date.slice(0, 4))

  const res = await pool.query<{
    leave_type_id: string
    code: LeaveCode
    name: string
    is_paid: boolean
    yearly_quota: string | number
    allocated: string | number | null
    carried_forward: string | number | null
    adjustment: string | number | null
    used: string | number
    pending: string | number
  }>(
    `SELECT
       lt.id AS leave_type_id,
       lt.code,
       lt.name,
       lt.is_paid,
       lp.yearly_quota,
       lb.allocated,
       lb.carried_forward,
       lb.adjustment,
       COALESCE((
         SELECT SUM(d.day_fraction)
         FROM leave_request_days d
         INNER JOIN leave_requests r ON r.id = d.request_id
         WHERE d.user_id = $1
           AND r.leave_type_id = lt.id
           AND EXTRACT(YEAR FROM d.leave_date)::int = $2
           AND r.status = 'approved'
       ), 0)::numeric(6,1) AS used,
       COALESCE((
         SELECT SUM(d.day_fraction)
         FROM leave_request_days d
         INNER JOIN leave_requests r ON r.id = d.request_id
         WHERE d.user_id = $1
           AND r.leave_type_id = lt.id
           AND EXTRACT(YEAR FROM d.leave_date)::int = $2
           AND r.status = 'pending'
       ), 0)::numeric(6,1) AS pending
     FROM leave_types lt
     INNER JOIN leave_policies lp ON lp.leave_type_id = lt.id
     LEFT JOIN leave_balances lb
       ON lb.user_id = $1 AND lb.leave_type_id = lt.id AND lb.year = $2
     ORDER BY CASE lt.code
       WHEN 'casual' THEN 1
       WHEN 'sick' THEN 2
       WHEN 'paid' THEN 3
       ELSE 4
     END ASC`,
    [input.userId, year]
  )

  return {
    year,
    items: res.rows.map((r) => {
      const allocated = r.allocated !== null ? Number(r.allocated) : Number(r.yearly_quota)
      const carriedForward = r.carried_forward !== null ? Number(r.carried_forward) : 0
      const adjustment = r.adjustment !== null ? Number(r.adjustment) : 0
      const used = Number(r.used ?? 0)
      const pending = Number(r.pending ?? 0)
      const remaining =
        r.code === 'unpaid'
          ? 0
          : computeRemainingLeaveBalance({
              allocated,
              carriedForward,
              adjustment,
              used,
              pending
            })
      return {
        user_id: input.userId,
        leave_type_id: r.leave_type_id,
        code: r.code,
        name: r.name,
        is_paid: r.is_paid,
        year,
        allocated,
        carried_forward: carriedForward,
        adjustment,
        used,
        pending,
        remaining
      }
    })
  }
}

export async function listTeamLeaveBalances(input: {
  viewerId: string
  viewerRole: UserRole
  viewerScopeMode: AdminScopeMode
  year?: number
  userId?: string
}): Promise<{ year: number; items: LeaveBalanceItem[] }> {
  const pool = requirePgPool()
  const { nowLocal } = await loadNormalizedSchedule()
  const year = input.year ?? Number(nowLocal.date.slice(0, 4))

  const conditions: string[] = [`u.is_active = true`]
  const params: unknown[] = [year]
  appendAssignedUserScopeCondition(
    conditions,
    params,
    'u.id',
    'u.admin_id',
    input.viewerId,
    input.viewerRole,
    input.viewerScopeMode
  )
  if (input.userId) {
    params.push(input.userId)
    conditions.push(`u.id = $${params.length}`)
  }

  const res = await pool.query<{
    user_id: string
    user_name: string
    user_email: string
    leave_type_id: string
    code: LeaveCode
    name: string
    is_paid: boolean
    yearly_quota: string | number
    allocated: string | number | null
    carried_forward: string | number | null
    adjustment: string | number | null
    used: string | number
    pending: string | number
  }>(
    `SELECT
       u.id AS user_id,
       u.name AS user_name,
       u.email AS user_email,
       lt.id AS leave_type_id,
       lt.code,
       lt.name,
       lt.is_paid,
       lp.yearly_quota,
       lb.allocated,
       lb.carried_forward,
       lb.adjustment,
       COALESCE((
         SELECT SUM(d.day_fraction)
         FROM leave_request_days d
         INNER JOIN leave_requests r ON r.id = d.request_id
         WHERE d.user_id = u.id
           AND r.leave_type_id = lt.id
           AND EXTRACT(YEAR FROM d.leave_date)::int = $1
           AND r.status = 'approved'
       ), 0)::numeric(6,1) AS used,
       COALESCE((
         SELECT SUM(d.day_fraction)
         FROM leave_request_days d
         INNER JOIN leave_requests r ON r.id = d.request_id
         WHERE d.user_id = u.id
           AND r.leave_type_id = lt.id
           AND EXTRACT(YEAR FROM d.leave_date)::int = $1
           AND r.status = 'pending'
       ), 0)::numeric(6,1) AS pending
     FROM users u
     CROSS JOIN leave_types lt
     INNER JOIN leave_policies lp ON lp.leave_type_id = lt.id
     LEFT JOIN leave_balances lb
       ON lb.user_id = u.id AND lb.leave_type_id = lt.id AND lb.year = $1
     WHERE ${conditions.join(' AND ')}
     ORDER BY u.name ASC, lt.code ASC`,
    params
  )

  return {
    year,
    items: res.rows.map((r) => {
      const allocated = r.allocated !== null ? Number(r.allocated) : Number(r.yearly_quota)
      const carriedForward = r.carried_forward !== null ? Number(r.carried_forward) : 0
      const adjustment = r.adjustment !== null ? Number(r.adjustment) : 0
      const used = Number(r.used ?? 0)
      const pending = Number(r.pending ?? 0)
      const remaining =
        r.code === 'unpaid'
          ? 0
          : computeRemainingLeaveBalance({
              allocated,
              carriedForward,
              adjustment,
              used,
              pending
            })
      return {
        user_id: r.user_id,
        user_name: r.user_name,
        user_email: r.user_email,
        leave_type_id: r.leave_type_id,
        code: r.code,
        name: r.name,
        is_paid: r.is_paid,
        year,
        allocated,
        carried_forward: carriedForward,
        adjustment,
        used,
        pending,
        remaining
      }
    })
  }
}

export interface PaginatedTeamBalanceEntry {
  leave_type_id: string
  type: LeaveCode
  name: string
  is_paid: boolean
  allocated: number | null
  carried_forward: number
  adjustment: number
  used: number
  pending: number
  remaining: number | null
}

export interface PaginatedTeamUserBalances {
  id: string
  name: string
  role: UserRole
  balances: PaginatedTeamBalanceEntry[]
}

export async function getPaginatedTeamBalances(input: {
  viewerId: string
  viewerRole: UserRole
  viewerScopeMode: AdminScopeMode
  year?: number
  search?: string
  page: number
  pageSize: number
}): Promise<{
  year: number
  page: number
  page_size: number
  total: number
  items: PaginatedTeamUserBalances[]
}> {
  const pool = requirePgPool()
  const { nowLocal } = await loadNormalizedSchedule()
  const year = input.year ?? Number(nowLocal.date.slice(0, 4))

  const conditions: string[] = [`u.is_active = true`]
  const params: unknown[] = []
  appendAssignedUserScopeCondition(
    conditions,
    params,
    'u.id',
    'u.admin_id',
    input.viewerId,
    input.viewerRole,
    input.viewerScopeMode
  )

  const cleanSearch = input.search?.trim()
  if (cleanSearch) {
    const pattern = `%${escapeLikePattern(cleanSearch.toLowerCase())}%`
    params.push(pattern)
    conditions.push(
      `(LOWER(u.name) LIKE $${params.length} ESCAPE '\\' OR LOWER(u.email) LIKE $${params.length} ESCAPE '\\')`
    )
  }

  const whereSql = conditions.join(' AND ')

  const countRes = await pool.query<{ total: number }>(
    `SELECT COUNT(*)::int AS total
     FROM users u
     WHERE ${whereSql}`,
    params
  )
  const total = Number(countRes.rows[0]?.total ?? 0)

  const offset = (input.page - 1) * input.pageSize
  const pageParams = [...params, input.pageSize, offset]
  const usersRes = await pool.query<{
    id: string
    name: string
    role: UserRole
  }>(
    `SELECT u.id, u.name, u.role
     FROM users u
     WHERE ${whereSql}
     ORDER BY LOWER(u.name) ASC, u.id ASC
     LIMIT $${pageParams.length - 1} OFFSET $${pageParams.length}`,
    pageParams
  )

  if (usersRes.rows.length === 0) {
    return {
      year,
      page: input.page,
      page_size: input.pageSize,
      total,
      items: []
    }
  }

  const pageUserIds = usersRes.rows.map((u) => u.id)
  const balRes = await pool.query<{
    user_id: string
    leave_type_id: string
    code: LeaveCode
    name: string
    is_paid: boolean
    allocated: string | number | null
    carried_forward: string | number | null
    adjustment: string | number | null
    used: string | number
    pending: string | number
  }>(
    `WITH page_users AS (
       SELECT uid, ord
       FROM UNNEST($1::uuid[]) WITH ORDINALITY AS t(uid, ord)
     ),
     usage_agg AS (
       SELECT
         d.user_id,
         r.leave_type_id,
         COALESCE(SUM(d.day_fraction) FILTER (WHERE r.status = 'approved'), 0)::numeric(6,1) AS used,
         COALESCE(SUM(d.day_fraction) FILTER (WHERE r.status = 'pending'), 0)::numeric(6,1) AS pending
       FROM leave_request_days d
       INNER JOIN leave_requests r ON r.id = d.request_id
       WHERE d.user_id = ANY($1::uuid[])
         AND d.leave_date >= make_date($2, 1, 1)
         AND d.leave_date < make_date($2 + 1, 1, 1)
         AND r.status IN ('approved', 'pending')
       GROUP BY d.user_id, r.leave_type_id
     )
     SELECT
       pu.uid AS user_id,
       lt.id AS leave_type_id,
       lt.code,
       lt.name,
       lt.is_paid,
       lb.allocated,
       lb.carried_forward,
       lb.adjustment,
       COALESCE(ua.used, 0)::numeric(6,1) AS used,
       COALESCE(ua.pending, 0)::numeric(6,1) AS pending
     FROM page_users pu
     CROSS JOIN leave_types lt
     LEFT JOIN leave_balances lb
       ON lb.user_id = pu.uid AND lb.leave_type_id = lt.id AND lb.year = $2
     LEFT JOIN usage_agg ua
       ON ua.user_id = pu.uid AND ua.leave_type_id = lt.id
     ORDER BY pu.ord ASC,
       CASE lt.code
         WHEN 'casual' THEN 1
         WHEN 'paid' THEN 2
         WHEN 'sick' THEN 3
         WHEN 'unpaid' THEN 4
         ELSE 5
       END ASC,
       lt.name ASC,
       lt.id ASC`,
    [pageUserIds, year]
  )

  const byUser = new Map<string, PaginatedTeamBalanceEntry[]>()
  for (const r of balRes.rows) {
    const isUnpaid = r.code === 'unpaid'
    const hasRow = r.allocated !== null
    const allocated = !isUnpaid && hasRow ? Number(r.allocated) : null
    const carriedForward = r.carried_forward !== null ? Number(r.carried_forward) : 0
    const adjustment = r.adjustment !== null ? Number(r.adjustment) : 0
    const used = Number(r.used ?? 0)
    const pending = Number(r.pending ?? 0)
    const remaining =
      !isUnpaid && allocated !== null
        ? computeRemainingLeaveBalance({
            allocated,
            carriedForward,
            adjustment,
            used,
            pending
          })
        : null

    const list = byUser.get(r.user_id) ?? []
    list.push({
      leave_type_id: r.leave_type_id,
      type: r.code,
      name: r.name,
      is_paid: r.is_paid,
      allocated,
      carried_forward: carriedForward,
      adjustment,
      used,
      pending,
      remaining
    })
    byUser.set(r.user_id, list)
  }

  return {
    year,
    page: input.page,
    page_size: input.pageSize,
    total,
    items: usersRes.rows.map((u) => ({
      id: u.id,
      name: u.name,
      role: u.role,
      balances: byUser.get(u.id) ?? []
    }))
  }
}

/**
 * Computes working leave days, validates non-empty/max-consecutive bounds,
 * locks and checks balances across spanned years, and verifies no date/half-day overlaps.
 */
async function prepareAndValidateLeaveDays(params: {
  client: pg.Pool | pg.PoolClient
  userId: string
  leaveTypeId: string
  leaveCode: LeaveCode
  yearlyQuota: number
  startDate: string
  endDate: string
  startHalf: LeaveHalfSlot
  endHalf: LeaveHalfSlot
  workingDays: number[]
  currentLocalYear: number
  maxConsecutiveDays?: number | null
  excludeRequestId?: string
  insufficientStatus?: number
  zeroDaysStatus?: number
  zeroDaysMessage?: string
  dryRun?: boolean
  errorsOut?: string[]
}): Promise<{
  days: ComputedLeaveDay[]
  totalDays: number
  perYearBalanceImpact: LeaveYearBalanceImpact[]
}> {
  const holidaysSet = await fetchHolidaysSet(params.client, params.startDate, params.endDate)
  const { days, totalDays } = computeLeaveDays({
    startDate: params.startDate,
    endDate: params.endDate,
    startHalf: params.startHalf,
    endHalf: params.endHalf,
    workingDays: params.workingDays,
    holidays: holidaysSet
  })

  if (days.length === 0 || totalDays <= 0) {
    const msg =
      params.zeroDaysMessage ??
      'Selected date range contains no working days (only weekends or holidays)'
    if (params.dryRun && params.errorsOut) {
      params.errorsOut.push(msg)
      return { days: [], totalDays: 0, perYearBalanceImpact: [] }
    }
    throw new LeaveServiceError(params.zeroDaysStatus ?? 400, msg)
  }
  if (
    params.maxConsecutiveDays !== undefined &&
    params.maxConsecutiveDays !== null &&
    totalDays > params.maxConsecutiveDays
  ) {
    const msg = `Cannot apply for more than ${params.maxConsecutiveDays} consecutive days`
    if (params.dryRun && params.errorsOut) {
      params.errorsOut.push(msg)
    } else {
      throw new LeaveServiceError(400, msg)
    }
  }

  const daysByYear = new Map<number, number>()
  for (const d of days) {
    daysByYear.set(d.year, Math.round(((daysByYear.get(d.year) ?? 0) + d.day_fraction) * 10) / 10)
  }

  const perYearBalanceImpact = await lockAndCheckBalanceForYears({
    client: params.client,
    userId: params.userId,
    leaveTypeId: params.leaveTypeId,
    leaveCode: params.leaveCode,
    yearlyQuota: params.yearlyQuota,
    currentLocalYear: params.currentLocalYear,
    daysByYear,
    excludeRequestId: params.excludeRequestId,
    insufficientStatus: params.insufficientStatus,
    dryRun: params.dryRun,
    errorsOut: params.errorsOut
  })

  await checkDayOverlaps({
    client: params.client,
    userId: params.userId,
    days,
    excludeRequestId: params.excludeRequestId,
    dryRun: params.dryRun,
    errorsOut: params.errorsOut
  })

  return { days, totalDays, perYearBalanceImpact }
}

export async function previewLeave(input: {
  userId: string
  leaveTypeId: string
  startDate: string
  endDate: string
  startHalf: LeaveHalfSlot
  endHalf: LeaveHalfSlot
}): Promise<LeavePreviewResult> {
  const pool = requirePgPool()
  const { schedule, nowLocal } = await loadNormalizedSchedule()
  const todayLocal = nowLocal.date
  const currentLocalYear = Number(todayLocal.slice(0, 4))

  const policyRes = await pool.query<{
    id: string
    code: LeaveCode
    name: string
    yearly_quota: string | number
    allow_half_day: boolean
    max_consecutive_days: number | null
    min_notice_days: number
  }>(
    `SELECT lt.id, lt.code, lt.name, lp.yearly_quota, lp.allow_half_day,
            lp.max_consecutive_days, lp.min_notice_days
     FROM leave_types lt
     INNER JOIN leave_policies lp ON lp.leave_type_id = lt.id
     WHERE lt.id = $1`,
    [input.leaveTypeId]
  )
  if (policyRes.rows.length === 0) {
    throw new LeaveServiceError(404, 'Leave type not found')
  }
  const policy = policyRes.rows[0]
  const errors: string[] = []

  if (!policy.allow_half_day && (input.startHalf !== 'full' || input.endHalf !== 'full')) {
    errors.push('Half-day leave is not allowed for this leave type')
  }

  const noticeDiffDays = Math.floor(
    (parseDateOnlyUtc(input.startDate).getTime() - parseDateOnlyUtc(todayLocal).getTime()) /
      86_400_000
  )
  if (policy.code === 'sick') {
    if (noticeDiffDays < -LEAVE_POLICY_CONSTANTS.SICK_LEAVE_MAX_BACKDATE_DAYS) {
      errors.push(
        `Sick leave cannot be backdated more than ${LEAVE_POLICY_CONSTANTS.SICK_LEAVE_MAX_BACKDATE_DAYS} days`
      )
    }
  } else {
    if (noticeDiffDays < 0) {
      errors.push('Cannot apply for leave on a past date')
    } else if (noticeDiffDays < Number(policy.min_notice_days)) {
      errors.push(
        `At least ${policy.min_notice_days} day(s) notice is required for ${policy.name}`
      )
    }
  }

  const prepared = await prepareAndValidateLeaveDays({
    client: pool,
    userId: input.userId,
    leaveTypeId: input.leaveTypeId,
    leaveCode: policy.code,
    yearlyQuota: Number(policy.yearly_quota),
    startDate: input.startDate,
    endDate: input.endDate,
    startHalf: input.startHalf,
    endHalf: input.endHalf,
    workingDays: schedule.working_days,
    currentLocalYear,
    maxConsecutiveDays: policy.max_consecutive_days,
    dryRun: true,
    errorsOut: errors
  })

  return {
    days: prepared.days.map((d) => ({ date: d.leave_date, fraction: d.day_fraction })),
    total_days: prepared.totalDays,
    per_year_balance_impact: prepared.perYearBalanceImpact,
    errors
  }
}

export async function applyLeave(input: {
  userId: string
  leaveTypeId: string
  startDate: string
  endDate: string
  startHalf: LeaveHalfSlot
  endHalf: LeaveHalfSlot
  reason: string
}): Promise<{ request: LeaveRequestItem }> {
  const pool = requirePgPool()
  const { schedule, nowLocal } = await loadNormalizedSchedule()
  const todayLocal = nowLocal.date
  const currentLocalYear = Number(todayLocal.slice(0, 4))

  const client = await pool.connect()
  let createdId = ''
  let notificationsToEmit: NotificationRow[] = []
  try {
    await client.query('BEGIN')
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1::text))', [input.userId])

    const policyRes = await client.query<{
      id: string
      code: LeaveCode
      name: string
      yearly_quota: string | number
      allow_half_day: boolean
      max_consecutive_days: number | null
      min_notice_days: number
      reason_required: boolean
    }>(
      `SELECT lt.id, lt.code, lt.name, lp.yearly_quota, lp.allow_half_day,
              lp.max_consecutive_days, lp.min_notice_days, lp.reason_required
       FROM leave_types lt
       INNER JOIN leave_policies lp ON lp.leave_type_id = lt.id
       WHERE lt.id = $1`,
      [input.leaveTypeId]
    )
    if (policyRes.rows.length === 0) {
      throw new LeaveServiceError(404, 'Leave type not found')
    }
    const policy = policyRes.rows[0]

    if (policy.reason_required && !input.reason.trim()) {
      throw new LeaveServiceError(400, 'Reason is required for this leave type')
    }
    if (!policy.allow_half_day && (input.startHalf !== 'full' || input.endHalf !== 'full')) {
      throw new LeaveServiceError(400, 'Half-day leave is not allowed for this leave type')
    }

    const noticeDiffDays = Math.floor(
      (parseDateOnlyUtc(input.startDate).getTime() - parseDateOnlyUtc(todayLocal).getTime()) /
        86_400_000
    )
    if (policy.code === 'sick') {
      if (noticeDiffDays < -LEAVE_POLICY_CONSTANTS.SICK_LEAVE_MAX_BACKDATE_DAYS) {
        throw new LeaveServiceError(
          400,
          `Sick leave cannot be backdated more than ${LEAVE_POLICY_CONSTANTS.SICK_LEAVE_MAX_BACKDATE_DAYS} days`
        )
      }
    } else {
      if (noticeDiffDays < 0) {
        throw new LeaveServiceError(400, 'Cannot apply for leave on a past date')
      }
      if (noticeDiffDays < Number(policy.min_notice_days)) {
        throw new LeaveServiceError(
          400,
          `At least ${policy.min_notice_days} day(s) notice is required for ${policy.name}`
        )
      }
    }

    const { days, totalDays } = await prepareAndValidateLeaveDays({
      client,
      userId: input.userId,
      leaveTypeId: input.leaveTypeId,
      leaveCode: policy.code,
      yearlyQuota: Number(policy.yearly_quota),
      startDate: input.startDate,
      endDate: input.endDate,
      startHalf: input.startHalf,
      endHalf: input.endHalf,
      workingDays: schedule.working_days,
      currentLocalYear,
      maxConsecutiveDays: policy.max_consecutive_days
    })

    const insReq = await client.query<{ id: string }>(
      `INSERT INTO leave_requests (
         user_id, leave_type_id, start_date, end_date, start_half, end_half, total_days, reason, status
       ) VALUES ($1, $2, $3::date, $4::date, $5, $6, $7, $8, 'pending')
       RETURNING id`,
      [
        input.userId,
        input.leaveTypeId,
        input.startDate,
        input.endDate,
        input.startHalf,
        input.endHalf,
        totalDays,
        input.reason.trim()
      ]
    )
    createdId = insReq.rows[0].id

    for (const d of days) {
      await client.query(
        `INSERT INTO leave_request_days (request_id, user_id, leave_date, day_fraction, half_slot)
         VALUES ($1, $2, $3::date, $4, $5)`,
        [createdId, input.userId, d.leave_date, d.day_fraction, d.half_slot]
      )
    }

    const approverIds = await getLeaveAppliedApproverIds(client, input.userId)
    if (approverIds.length > 0) {
      const applicantRes = await client.query<{ name: string }>(
        `SELECT name FROM users WHERE id = $1`,
        [input.userId]
      )
      const applicantName = applicantRes.rows[0]?.name ?? 'An employee'
      notificationsToEmit = await createNotifications(client, approverIds, {
        type: 'leave_applied',
        title: 'New leave request',
        message: `${applicantName} applied for leave (${formatLeaveDateSpan(input.startDate, input.endDate)}).`,
        link: 'leave',
        sender: null
      })
    }

    await client.query('COMMIT')
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    throw err
  } finally {
    client.release()
  }

  await emitAfterCommit(notificationsToEmit)
  return { request: await getLeaveRequestById(createdId) }
}

async function getLeaveRequestById(
  requestId: string,
  actor?: { id: string; role: UserRole }
): Promise<LeaveRequestItem> {
  const pool = requirePgPool()
  const res = await pool.query<{
    id: string
    user_id: string
    user_name: string
    user_email: string
    user_role: UserRole
    leave_type_id: string
    leave_code: LeaveCode
    leave_name: string
    start_date: string
    end_date: string
    start_half: LeaveHalfSlot
    end_half: LeaveHalfSlot
    total_days: string | number
    reason: string
    status: LeaveRequestStatus
    reviewed_by: string | null
    reviewed_at: Date | string | null
    review_note: string | null
    created_at: Date | string
  }>(
    `SELECT
       r.id, r.user_id, u.name AS user_name, u.email AS user_email, u.role AS user_role,
       r.leave_type_id, lt.code AS leave_code, lt.name AS leave_name,
       r.start_date::text AS start_date, r.end_date::text AS end_date,
       r.start_half, r.end_half, r.total_days, r.reason, r.status,
       r.reviewed_by, r.reviewed_at, r.review_note, r.created_at
     FROM leave_requests r
     INNER JOIN users u ON u.id = r.user_id
     INNER JOIN leave_types lt ON lt.id = r.leave_type_id
     WHERE r.id = $1`,
    [requestId]
  )
  if (res.rows.length === 0) throw new LeaveServiceError(404, 'Leave request not found')
  const r = res.rows[0]
  if (actor && actor.id !== r.user_id && !canViewOrReviewLeaveRequest(actor.role, r.user_role)) {
    throw new LeaveServiceError(
      403,
      'Forbidden: only super_admin can view or review admin leave requests'
    )
  }
  return {
    id: r.id,
    user_id: r.user_id,
    user_name: r.user_name,
    user_email: r.user_email,
    user_role: r.user_role,
    leave_type_id: r.leave_type_id,
    leave_code: r.leave_code,
    leave_name: r.leave_name,
    start_date: r.start_date.slice(0, 10),
    end_date: r.end_date.slice(0, 10),
    start_half: r.start_half,
    end_half: r.end_half,
    total_days: Number(r.total_days),
    reason: r.reason,
    status: r.status,
    reviewed_by: r.reviewed_by,
    reviewed_at: r.reviewed_at ? new Date(r.reviewed_at).toISOString() : null,
    review_note: r.review_note,
    created_at: new Date(r.created_at).toISOString()
  }
}

export async function approveLeave(input: {
  requestId: string
  actorId: string
  actorRole: UserRole
  actorScopeMode: AdminScopeMode
  note?: string
}): Promise<{ request: LeaveRequestItem }> {
  const pool = requirePgPool()
  const { schedule, nowLocal } = await loadNormalizedSchedule()
  const currentLocalYear = Number(nowLocal.date.slice(0, 4))

  const client = await pool.connect()
  let notificationsToEmit: NotificationRow[] = []
  try {
    await client.query('BEGIN')
    const ownerRes = await client.query<{ user_id: string }>(
      `SELECT user_id FROM leave_requests WHERE id = $1`,
      [input.requestId]
    )
    if (ownerRes.rows.length === 0) {
      throw new LeaveServiceError(404, 'Leave request not found')
    }
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1::text))', [
      ownerRes.rows[0].user_id
    ])

    const reqRes = await client.query<{
      id: string
      user_id: string
      user_role: UserRole
      leave_type_id: string
      start_date: string
      end_date: string
      start_half: LeaveHalfSlot
      end_half: LeaveHalfSlot
      total_days: string | number
      status: LeaveRequestStatus
      code: LeaveCode
      yearly_quota: string | number
    }>(
      `SELECT r.id, r.user_id, u.role AS user_role, r.leave_type_id,
              r.start_date::text AS start_date, r.end_date::text AS end_date,
              r.start_half, r.end_half, r.total_days, r.status,
              lt.code, lp.yearly_quota
       FROM leave_requests r
       INNER JOIN users u ON u.id = r.user_id
       INNER JOIN leave_types lt ON lt.id = r.leave_type_id
       INNER JOIN leave_policies lp ON lp.leave_type_id = lt.id
       WHERE r.id = $1
       FOR UPDATE OF r`,
      [input.requestId]
    )
    if (reqRes.rows.length === 0) {
      throw new LeaveServiceError(404, 'Leave request not found')
    }
    const req = reqRes.rows[0]

    if (!canViewOrReviewLeaveRequest(input.actorRole, req.user_role)) {
      throw new LeaveServiceError(
        403,
        'Forbidden: only super_admin can approve or reject admin leave requests'
      )
    }

    const allowed = await canAccessUserInAssignedScope(
      input.actorId,
      input.actorRole,
      req.user_id,
      input.actorScopeMode
    )
    if (!allowed) {
      throw new LeaveServiceError(403, 'Forbidden: user is outside your admin scope')
    }
    if (req.status !== 'pending') {
      throw new LeaveServiceError(409, `Cannot approve request with status '${req.status}'`)
    }

    const startDate = req.start_date.slice(0, 10)
    const endDate = req.end_date.slice(0, 10)
    const recomputed = await prepareAndValidateLeaveDays({
      client,
      userId: req.user_id,
      leaveTypeId: req.leave_type_id,
      leaveCode: req.code,
      yearlyQuota: Number(req.yearly_quota),
      startDate,
      endDate,
      startHalf: req.start_half,
      endHalf: req.end_half,
      workingDays: schedule.working_days,
      currentLocalYear,
      excludeRequestId: req.id,
      insufficientStatus: 409,
      zeroDaysStatus: 409,
      zeroDaysMessage: 'Recomputed leave has 0 working days under current schedule and holidays'
    })

    const previousTotalDays = Number(req.total_days)
    const recomputedChanged = Math.abs(recomputed.totalDays - previousTotalDays) > 0.01
    if (recomputedChanged) {
      await client.query(`DELETE FROM leave_request_days WHERE request_id = $1`, [req.id])
      for (const d of recomputed.days) {
        await client.query(
          `INSERT INTO leave_request_days (request_id, user_id, leave_date, day_fraction, half_slot)
           VALUES ($1, $2, $3::date, $4, $5)`,
          [req.id, req.user_id, d.leave_date, d.day_fraction, d.half_slot]
        )
      }
    }

    const updRes = await client.query<{ id: string }>(
      `UPDATE leave_requests
       SET status = 'approved',
           total_days = $2,
           reviewed_by = $3,
           reviewed_at = NOW(),
           review_note = $4,
           updated_at = NOW()
       WHERE id = $1 AND status = 'pending'
       RETURNING id`,
      [req.id, recomputed.totalDays, input.actorId, input.note ?? null]
    )
    if (updRes.rows.length === 0) {
      throw new LeaveServiceError(409, 'Leave request is no longer pending')
    }

    await recordAuditLog({
      actorId: input.actorId,
      action: 'leave.approve',
      targetType: 'leave_request',
      targetId: req.id,
      metadata: {
        user_id: req.user_id,
        leave_type_id: req.leave_type_id,
        start_date: startDate,
        end_date: endDate,
        status: 'approved',
        total_days: recomputed.totalDays,
        ...(recomputedChanged
          ? { recomputed: true, previous_total_days: previousTotalDays }
          : {})
      },
      client
    })

    notificationsToEmit = await createNotifications(client, [req.user_id], {
      type: 'leave_approved',
      title: 'Leave request approved',
      message: `Your leave request (${formatLeaveDateSpan(startDate, endDate)}) was approved.`,
      link: 'leave',
      sender: null
    })

    await client.query('COMMIT')
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    throw err
  } finally {
    client.release()
  }

  await emitAfterCommit(notificationsToEmit)
  return {
    request: await getLeaveRequestById(input.requestId, { id: input.actorId, role: input.actorRole })
  }
}

export async function rejectLeave(input: {
  requestId: string
  actorId: string
  actorRole: UserRole
  actorScopeMode: AdminScopeMode
  note?: string
}): Promise<{ request: LeaveRequestItem }> {
  const pool = requirePgPool()
  const client = await pool.connect()
  let notificationsToEmit: NotificationRow[] = []
  try {
    await client.query('BEGIN')
    const reqRes = await client.query<{
      id: string
      user_id: string
      user_role: UserRole
      leave_type_id: string
      start_date: string
      end_date: string
      total_days: string | number
      status: LeaveRequestStatus
    }>(
      `SELECT r.id, r.user_id, u.role AS user_role, r.leave_type_id,
              r.start_date::text AS start_date, r.end_date::text AS end_date,
              r.total_days, r.status
       FROM leave_requests r
       INNER JOIN users u ON u.id = r.user_id
       WHERE r.id = $1
       FOR UPDATE OF r`,
      [input.requestId]
    )
    if (reqRes.rows.length === 0) {
      throw new LeaveServiceError(404, 'Leave request not found')
    }
    const req = reqRes.rows[0]

    if (!canViewOrReviewLeaveRequest(input.actorRole, req.user_role)) {
      throw new LeaveServiceError(
        403,
        'Forbidden: only super_admin can approve or reject admin leave requests'
      )
    }

    const allowed = await canAccessUserInAssignedScope(
      input.actorId,
      input.actorRole,
      req.user_id,
      input.actorScopeMode
    )
    if (!allowed) {
      throw new LeaveServiceError(403, 'Forbidden: user is outside your admin scope')
    }
    if (req.status !== 'pending') {
      throw new LeaveServiceError(409, `Cannot reject request with status '${req.status}'`)
    }

    const updRes = await client.query<{ id: string }>(
      `UPDATE leave_requests
       SET status = 'rejected',
           reviewed_by = $2,
           reviewed_at = NOW(),
           review_note = $3,
           updated_at = NOW()
       WHERE id = $1 AND status = 'pending'
       RETURNING id`,
      [req.id, input.actorId, input.note ?? null]
    )
    if (updRes.rows.length === 0) {
      throw new LeaveServiceError(409, 'Leave request is no longer pending')
    }

    await recordAuditLog({
      actorId: input.actorId,
      action: 'leave.reject',
      targetType: 'leave_request',
      targetId: req.id,
      metadata: {
        user_id: req.user_id,
        leave_type_id: req.leave_type_id,
        start_date: req.start_date.slice(0, 10),
        end_date: req.end_date.slice(0, 10),
        total_days: Number(req.total_days),
        status: 'rejected'
      },
      client
    })

    notificationsToEmit = await createNotifications(client, [req.user_id], {
      type: 'leave_rejected',
      title: 'Leave request rejected',
      message: `Your leave request (${formatLeaveDateSpan(req.start_date.slice(0, 10), req.end_date.slice(0, 10))}) was rejected.`,
      link: 'leave',
      sender: null
    })

    await client.query('COMMIT')
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    throw err
  } finally {
    client.release()
  }

  await emitAfterCommit(notificationsToEmit)
  return {
    request: await getLeaveRequestById(input.requestId, { id: input.actorId, role: input.actorRole })
  }
}

export async function cancelLeave(input: {
  requestId: string
  actorId: string
  actorRole: UserRole
  actorScopeMode: AdminScopeMode
}): Promise<{ request: LeaveRequestItem }> {
  const pool = requirePgPool()
  const { nowLocal } = await loadNormalizedSchedule()
  const todayLocal = nowLocal.date

  const client = await pool.connect()
  let notificationsToEmit: NotificationRow[] = []
  try {
    await client.query('BEGIN')
    const ownerRes = await client.query<{ user_id: string }>(
      `SELECT user_id FROM leave_requests WHERE id = $1`,
      [input.requestId]
    )
    if (ownerRes.rows.length === 0) {
      throw new LeaveServiceError(404, 'Leave request not found')
    }
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1::text))', [
      ownerRes.rows[0].user_id
    ])

    const reqRes = await client.query<{
      id: string
      user_id: string
      leave_type_id: string
      start_date: string
      end_date: string
      total_days: string | number
      status: LeaveRequestStatus
    }>(
      `SELECT id, user_id, leave_type_id, start_date::text AS start_date, end_date::text AS end_date,
              total_days, status
       FROM leave_requests
       WHERE id = $1
       FOR UPDATE`,
      [input.requestId]
    )
    if (reqRes.rows.length === 0) {
      throw new LeaveServiceError(404, 'Leave request not found')
    }
    const req = reqRes.rows[0]
    const startDate = req.start_date.slice(0, 10)
    const isAdmin = input.actorRole === 'admin' || input.actorRole === 'super_admin'

    if (!isAdmin) {
      if (req.user_id !== input.actorId) {
        throw new LeaveServiceError(403, 'Forbidden: cannot cancel another user leave request')
      }
      const canUserCancel =
        req.status === 'pending' || (req.status === 'approved' && startDate > todayLocal)
      if (!canUserCancel) {
        throw new LeaveServiceError(
          409,
          'Users can only cancel pending requests or future approved requests'
        )
      }
    } else {
      const allowed = await canAccessUserInAssignedScope(
        input.actorId,
        input.actorRole,
        req.user_id,
        input.actorScopeMode
      )
      if (!allowed) {
        throw new LeaveServiceError(403, 'Forbidden: user is outside your admin scope')
      }
      if (req.status !== 'pending' && req.status !== 'approved') {
        throw new LeaveServiceError(409, `Cannot cancel request with status '${req.status}'`)
      }
    }

    const updRes = await client.query<{ id: string }>(
      `UPDATE leave_requests
       SET status = 'cancelled', updated_at = NOW()
       WHERE id = $1 AND status IN ('pending', 'approved')
       RETURNING id`,
      [req.id]
    )
    if (updRes.rows.length === 0) {
      throw new LeaveServiceError(409, 'Leave request can no longer be cancelled')
    }

    if (isAdmin) {
      await recordAuditLog({
        actorId: input.actorId,
        action: 'leave.cancel',
        targetType: 'leave_request',
        targetId: req.id,
        metadata: {
          user_id: req.user_id,
          leave_type_id: req.leave_type_id,
          start_date: startDate,
          end_date: req.end_date.slice(0, 10),
          total_days: Number(req.total_days),
          previous_status: req.status,
          status: 'cancelled'
        },
        client
      })

      notificationsToEmit = await createNotifications(client, [req.user_id], {
        type: 'leave_cancelled',
        title: 'Leave request cancelled',
        message: `Your leave request (${formatLeaveDateSpan(startDate, req.end_date.slice(0, 10))}) was cancelled by an admin.`,
        link: 'leave',
        sender: null
      })
    }

    await client.query('COMMIT')
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    throw err
  } finally {
    client.release()
  }

  await emitAfterCommit(notificationsToEmit)
  return {
    request: await getLeaveRequestById(input.requestId, { id: input.actorId, role: input.actorRole })
  }
}

export interface AllocateSkippedBelowCommitted {
  user_id: string
  leave_type_id: string
  requested_allocated: number
  committed_days: number
}

export async function allocateYearlyLeave(input: {
  year: number
  leaveTypeId?: string
  userIds?: string[]
  allocated?: number
  dryRun?: boolean
  overwriteExisting?: boolean
  actorId: string
  actorRole: UserRole
  actorScopeMode: AdminScopeMode
}): Promise<{
  dry_run: boolean
  user_count: number
  leave_types_count: number
  estimated_rows: number
  skipped_out_of_scope_count: number
  skipped_below_committed: AllocateSkippedBelowCommitted[]
  updated_count: number
}> {
  const pool = requirePgPool()
  const isDryRun = Boolean(input.dryRun)
  const requestedUniqueIds = input.userIds && input.userIds.length > 0 ? [...new Set(input.userIds)] : []

  const userConds = [`u.is_active = true`]
  const userParams: unknown[] = []
  appendAssignedUserScopeCondition(
    userConds,
    userParams,
    'u.id',
    'u.admin_id',
    input.actorId,
    input.actorRole,
    input.actorScopeMode
  )
  if (requestedUniqueIds.length > 0) {
    userParams.push(requestedUniqueIds)
    userConds.push(`u.id = ANY($${userParams.length}::uuid[])`)
  }

  const typeConds = [`lt.code <> 'unpaid'`]
  const typeParams: unknown[] = []
  if (input.leaveTypeId) {
    typeParams.push(input.leaveTypeId)
    typeConds.push(`lt.id = $1`)
  }

  if (isDryRun) {
    const usersRes = await pool.query<{ id: string }>(
      `SELECT u.id FROM users u WHERE ${userConds.join(' AND ')}`,
      userParams
    )
    const targetUserIds = usersRes.rows.map((r) => r.id)
    const typesRes = await pool.query<{ id: string; yearly_quota: string | number }>(
      `SELECT lt.id, lp.yearly_quota
       FROM leave_types lt
       INNER JOIN leave_policies lp ON lp.leave_type_id = lt.id
       WHERE ${typeConds.join(' AND ')}`,
      typeParams
    )
    const skippedCount =
      requestedUniqueIds.length > 0 ? Math.max(0, requestedUniqueIds.length - targetUserIds.length) : 0
    return {
      dry_run: true,
      user_count: targetUserIds.length,
      leave_types_count: typesRes.rows.length,
      estimated_rows: targetUserIds.length * typesRes.rows.length,
      skipped_out_of_scope_count: skippedCount,
      skipped_below_committed: [],
      updated_count: 0
    }
  }

  const client = await pool.connect()
  let updatedCount = 0
  try {
    await client.query('BEGIN')

    const usersRes = await client.query<{ id: string }>(
      `SELECT u.id FROM users u WHERE ${userConds.join(' AND ')}`,
      userParams
    )
    const targetUserIds = usersRes.rows.map((r) => r.id)
    const skippedCount =
      requestedUniqueIds.length > 0 ? Math.max(0, requestedUniqueIds.length - targetUserIds.length) : 0

    const typesRes = await client.query<{ id: string; yearly_quota: string | number }>(
      `SELECT lt.id, lp.yearly_quota
       FROM leave_types lt
       INNER JOIN leave_policies lp ON lp.leave_type_id = lt.id
       WHERE ${typeConds.join(' AND ')}`,
      typeParams
    )

    if (targetUserIds.length === 0) {
      await client.query('COMMIT')
      return {
        dry_run: false,
        user_count: 0,
        leave_types_count: typesRes.rows.length,
        estimated_rows: 0,
        skipped_out_of_scope_count: skippedCount,
        skipped_below_committed: [],
        updated_count: 0
      }
    }

    const overwriteExisting = Boolean(input.overwriteExisting)
    const skippedBelowCommitted: AllocateSkippedBelowCommitted[] = []

    for (const lt of typesRes.rows) {
      const quota = input.allocated !== undefined ? input.allocated : Number(lt.yearly_quota)
      let safeUserIds = targetUserIds

      if (overwriteExisting) {
        const balRows = await client.query<{
          user_id: string
          carried_forward: string | number
          adjustment: string | number
        }>(
          `SELECT user_id, carried_forward, adjustment
           FROM leave_balances
           WHERE user_id = ANY($1::uuid[]) AND leave_type_id = $2 AND year = $3
           FOR UPDATE`,
          [targetUserIds, lt.id, input.year]
        )
        const balMap = new Map(
          balRows.rows.map((r) => [
            r.user_id,
            { cf: Number(r.carried_forward ?? 0), adj: Number(r.adjustment ?? 0) }
          ])
        )
        const usageRows = await client.query<{
          user_id: string
          used_days: string | number
        }>(
          `SELECT d.user_id, COALESCE(SUM(d.day_fraction), 0)::numeric(6,1) AS used_days
           FROM leave_request_days d
           INNER JOIN leave_requests r ON r.id = d.request_id
           WHERE d.user_id = ANY($1::uuid[])
             AND r.leave_type_id = $2
             AND EXTRACT(YEAR FROM d.leave_date)::int = $3
             AND r.status IN ('pending', 'approved')
           GROUP BY d.user_id`,
          [targetUserIds, lt.id, input.year]
        )
        const usageMap = new Map(usageRows.rows.map((r) => [r.user_id, Number(r.used_days ?? 0)]))

        safeUserIds = []
        for (const uid of targetUserIds) {
          const committed = usageMap.get(uid) ?? 0
          const existing = balMap.get(uid)
          const effectiveGrant = quota + (existing?.cf ?? 0) + (existing?.adj ?? 0)
          if (effectiveGrant < committed) {
            skippedBelowCommitted.push({
              user_id: uid,
              leave_type_id: lt.id,
              requested_allocated: quota,
              committed_days: committed
            })
          } else {
            safeUserIds.push(uid)
          }
        }
      }

      if (safeUserIds.length === 0) continue

      const conflictClause = overwriteExisting
        ? `DO UPDATE SET allocated = EXCLUDED.allocated, updated_by = EXCLUDED.updated_by, updated_at = NOW()`
        : `DO NOTHING`
      const insRes = await client.query(
        `INSERT INTO leave_balances (user_id, leave_type_id, year, allocated, carried_forward, adjustment, updated_by)
         SELECT uid, $2, $3, $4, 0, 0, $5
         FROM UNNEST($1::uuid[]) AS uid
         ON CONFLICT (user_id, leave_type_id, year)
         ${conflictClause}`,
        [safeUserIds, lt.id, input.year, quota, input.actorId]
      )
      updatedCount += insRes.rowCount ?? 0
    }

    await recordAuditLog({
      actorId: input.actorId,
      action: 'leave.balance.allocate',
      targetType: 'leave_balance',
      targetId: null,
      metadata: {
        year: input.year,
        leave_type_id: input.leaveTypeId ?? 'all_paid',
        user_count: targetUserIds.length,
        skipped_out_of_scope_count: skippedCount,
        skipped_below_committed_count: skippedBelowCommitted.length,
        overwrite_existing: overwriteExisting,
        updated_count: updatedCount
      },
      client
    })

    await client.query('COMMIT')
    return {
      dry_run: false,
      user_count: targetUserIds.length,
      leave_types_count: typesRes.rows.length,
      estimated_rows: targetUserIds.length * typesRes.rows.length,
      skipped_out_of_scope_count: skippedCount,
      skipped_below_committed: skippedBelowCommitted,
      updated_count: updatedCount
    }
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    throw err
  } finally {
    client.release()
  }
}

export async function adjustLeaveBalance(input: {
  userId: string
  leaveTypeId: string
  year: number
  adjustmentDelta: number
  adjustmentNote?: string
  force?: boolean
  actorId: string
  actorRole: UserRole
  actorScopeMode: AdminScopeMode
}): Promise<{ balance: LeaveBalanceItem }> {
  const pool = requirePgPool()
  if (input.force && input.actorRole !== 'super_admin') {
    throw new LeaveServiceError(403, 'Forbidden: only super_admin can force negative balance adjustments')
  }
  const allowed = await canAccessUserInAssignedScope(
    input.actorId,
    input.actorRole,
    input.userId,
    input.actorScopeMode
  )
  if (!allowed) {
    throw new LeaveServiceError(403, 'Forbidden: user is outside your admin scope')
  }

  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const ltRes = await client.query<{ code: LeaveCode; yearly_quota: string | number }>(
      `SELECT lt.code, lp.yearly_quota
       FROM leave_types lt
       INNER JOIN leave_policies lp ON lp.leave_type_id = lt.id
       WHERE lt.id = $1`,
      [input.leaveTypeId]
    )
    if (ltRes.rows.length === 0) throw new LeaveServiceError(404, 'Leave type not found')
    if (ltRes.rows[0].code === 'unpaid') {
      throw new LeaveServiceError(400, 'Cannot adjust balance for unpaid leave')
    }

    const defaultQuota = Number(ltRes.rows[0].yearly_quota)
    await client.query(
      `INSERT INTO leave_balances (user_id, leave_type_id, year, allocated, carried_forward, adjustment, updated_by)
       VALUES ($1, $2, $3, $4, 0, 0, $5)
       ON CONFLICT (user_id, leave_type_id, year) DO NOTHING`,
      [input.userId, input.leaveTypeId, input.year, defaultQuota, input.actorId]
    )

    const balRes = await client.query<{
      allocated: string | number
      carried_forward: string | number
      adjustment: string | number
    }>(
      `SELECT allocated, carried_forward, adjustment
       FROM leave_balances
       WHERE user_id = $1 AND leave_type_id = $2 AND year = $3
       FOR UPDATE`,
      [input.userId, input.leaveTypeId, input.year]
    )
    const bal = balRes.rows[0]
    const totalGrant =
      Number(bal?.allocated ?? defaultQuota) +
      Number(bal?.carried_forward ?? 0) +
      Number(bal?.adjustment ?? 0)

    const usageRes = await client.query<{ used_days: string | number }>(
      `SELECT COALESCE(SUM(d.day_fraction), 0)::numeric(6,1) AS used_days
       FROM leave_request_days d
       INNER JOIN leave_requests r ON r.id = d.request_id
       WHERE d.user_id = $1
         AND r.leave_type_id = $2
         AND EXTRACT(YEAR FROM d.leave_date)::int = $3
         AND r.status IN ('pending', 'approved')`,
      [input.userId, input.leaveTypeId, input.year]
    )
    const committed = Number(usageRes.rows[0]?.used_days ?? 0)
    const projectedRemaining = Math.round((totalGrant + input.adjustmentDelta - committed) * 10) / 10
    const isForced = Boolean(input.force && input.actorRole === 'super_admin')
    if (projectedRemaining < 0 && !isForced) {
      throw new LeaveServiceError(
        409,
        `Adjustment would result in negative remaining balance (${projectedRemaining} day(s)); super_admin force=true required`
      )
    }

    await client.query(
      `UPDATE leave_balances
       SET adjustment = adjustment + $4,
           updated_by = $5,
           updated_at = NOW()
       WHERE user_id = $1 AND leave_type_id = $2 AND year = $3`,
      [input.userId, input.leaveTypeId, input.year, input.adjustmentDelta, input.actorId]
    )

    await recordAuditLog({
      actorId: input.actorId,
      action: 'leave.balance.adjust',
      targetType: 'leave_balance',
      targetId: null,
      metadata: {
        user_id: input.userId,
        leave_type_id: input.leaveTypeId,
        year: input.year,
        adjustment_delta: input.adjustmentDelta,
        forced: isForced,
        ...(input.adjustmentNote ? { adjustment_note: input.adjustmentNote } : {})
      },
      client
    })

    await client.query('COMMIT')
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    throw err
  } finally {
    client.release()
  }

  const res = await getMyLeaveBalances({ userId: input.userId, year: input.year })
  const found = res.items.find((b) => b.leave_type_id === input.leaveTypeId)
  if (!found) throw new LeaveServiceError(404, 'Balance not found')
  return { balance: found }
}

export async function rolloverLeaveYear(input: {
  fromYear: number
  toYear: number
  userIds?: string[]
  actorId: string
  actorRole: UserRole
  actorScopeMode: AdminScopeMode
}): Promise<{ rolled_over_count: number }> {
  const pool = requirePgPool()
  const client = await pool.connect()
  let rolledCount = 0
  try {
    await client.query('BEGIN')

    const userConds = [`u.is_active = true`]
    const userParams: unknown[] = []
    appendAssignedUserScopeCondition(
      userConds,
      userParams,
      'u.id',
      'u.admin_id',
      input.actorId,
      input.actorRole,
      input.actorScopeMode
    )
    if (input.userIds && input.userIds.length > 0) {
      userParams.push(input.userIds)
      userConds.push(`u.id = ANY($${userParams.length}::uuid[])`)
    }

    const usersRes = await client.query<{ id: string }>(
      `SELECT u.id FROM users u WHERE ${userConds.join(' AND ')}`,
      userParams
    )
    const targetUserIds = usersRes.rows.map((r) => r.id)
    if (targetUserIds.length === 0) {
      await client.query('COMMIT')
      return { rolled_over_count: 0 }
    }

    const res = await client.query(
      `WITH from_usage AS (
         SELECT
           d.user_id,
           r.leave_type_id,
           COALESCE(SUM(d.day_fraction), 0)::numeric(6,1) AS used_days
         FROM leave_request_days d
         INNER JOIN leave_requests r ON r.id = d.request_id
         WHERE d.user_id = ANY($1::uuid[])
           AND EXTRACT(YEAR FROM d.leave_date)::int = $2
           AND r.status = 'approved'
         GROUP BY d.user_id, r.leave_type_id
       ),
       calc AS (
         SELECT
           u.id AS user_id,
           lt.id AS leave_type_id,
           lp.yearly_quota,
           LEAST(
             lp.carry_forward_max,
             GREATEST(
               0,
               COALESCE(lb.allocated, lp.yearly_quota) + COALESCE(lb.carried_forward, 0) + COALESCE(lb.adjustment, 0) - COALESCE(fu.used_days, 0)
             )
           )::numeric(5,1) AS cf_amount
         FROM users u
         CROSS JOIN leave_types lt
         INNER JOIN leave_policies lp ON lp.leave_type_id = lt.id
         LEFT JOIN leave_balances lb
           ON lb.user_id = u.id AND lb.leave_type_id = lt.id AND lb.year = $2
         LEFT JOIN from_usage fu
           ON fu.user_id = u.id AND fu.leave_type_id = lt.id
         WHERE u.id = ANY($1::uuid[])
           AND lt.code <> 'unpaid'
           AND lp.carry_forward_max > 0
       )
       INSERT INTO leave_balances (user_id, leave_type_id, year, allocated, carried_forward, adjustment, updated_by)
       SELECT user_id, leave_type_id, $3, yearly_quota, cf_amount, 0, $4
       FROM calc
       ON CONFLICT (user_id, leave_type_id, year)
       DO UPDATE SET
         carried_forward = EXCLUDED.carried_forward,
         updated_by = EXCLUDED.updated_by,
         updated_at = NOW()`,
      [targetUserIds, input.fromYear, input.toYear, input.actorId]
    )
    rolledCount = res.rowCount ?? 0

    await recordAuditLog({
      actorId: input.actorId,
      action: 'leave.balance.rollover',
      targetType: 'leave_balance',
      targetId: null,
      metadata: {
        from_year: input.fromYear,
        to_year: input.toYear,
        user_count: targetUserIds.length,
        rolled_over_count: rolledCount
      },
      client
    })

    await client.query('COMMIT')
    return { rolled_over_count: rolledCount }
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    throw err
  } finally {
    client.release()
  }
}

export async function listMyLeaveRequests(input: {
  userId: string
  status?: LeaveRequestStatus
  year?: number
  limit: number
  offset: number
}): Promise<{
  total: number
  limit: number
  offset: number
  today_local_date: string
  items: LeaveRequestItem[]
}> {
  const pool = requirePgPool()
  const { nowLocal } = await loadNormalizedSchedule()
  const conditions = [`r.user_id = $1`]
  const params: unknown[] = [input.userId]
  if (input.status) {
    params.push(input.status)
    conditions.push(`r.status = $${params.length}`)
  }
  if (input.year) {
    params.push(input.year)
    conditions.push(`EXTRACT(YEAR FROM r.start_date)::int = $${params.length}`)
  }
  const whereSql = conditions.join(' AND ')

  const countRes = await pool.query<{ cnt: string }>(
    `SELECT COUNT(*)::text AS cnt FROM leave_requests r WHERE ${whereSql}`,
    params
  )
  const total = Number(countRes.rows[0]?.cnt ?? 0)

  const listParams = [...params, input.limit, input.offset]
  const res = await pool.query<{
    id: string
    user_id: string
    user_role: UserRole
    leave_type_id: string
    leave_code: LeaveCode
    leave_name: string
    start_date: string
    end_date: string
    start_half: LeaveHalfSlot
    end_half: LeaveHalfSlot
    total_days: string | number
    reason: string
    status: LeaveRequestStatus
    reviewed_by: string | null
    reviewed_at: Date | string | null
    review_note: string | null
    created_at: Date | string
  }>(
    `SELECT
       r.id, r.user_id, u.role AS user_role, r.leave_type_id, lt.code AS leave_code, lt.name AS leave_name,
       r.start_date::text AS start_date, r.end_date::text AS end_date,
       r.start_half, r.end_half, r.total_days, r.reason, r.status,
       r.reviewed_by, r.reviewed_at, r.review_note, r.created_at
     FROM leave_requests r
     INNER JOIN users u ON u.id = r.user_id
     INNER JOIN leave_types lt ON lt.id = r.leave_type_id
     WHERE ${whereSql}
     ORDER BY r.created_at DESC
     LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
    listParams
  )

  return {
    total,
    limit: input.limit,
    offset: input.offset,
    today_local_date: nowLocal.date,
    items: res.rows.map((r) => ({
      id: r.id,
      user_id: r.user_id,
      user_role: r.user_role,
      leave_type_id: r.leave_type_id,
      leave_code: r.leave_code,
      leave_name: r.leave_name,
      start_date: r.start_date.slice(0, 10),
      end_date: r.end_date.slice(0, 10),
      start_half: r.start_half,
      end_half: r.end_half,
      total_days: Number(r.total_days),
      reason: r.reason,
      status: r.status,
      reviewed_by: r.reviewed_by,
      reviewed_at: r.reviewed_at ? new Date(r.reviewed_at).toISOString() : null,
      review_note: r.review_note,
      created_at: new Date(r.created_at).toISOString()
    }))
  }
}

export async function listTeamLeaveRequests(input: {
  viewerId: string
  viewerRole: UserRole
  viewerScopeMode: AdminScopeMode
  status?: LeaveRequestStatus
  userId?: string
  year?: number
  limit: number
  offset: number
}): Promise<{ total: number; limit: number; offset: number; items: LeaveRequestItem[] }> {
  const pool = requirePgPool()
  const conditions: string[] = [`u.is_active = true`]
  const params: unknown[] = []
  appendAssignedUserScopeCondition(
    conditions,
    params,
    'u.id',
    'u.admin_id',
    input.viewerId,
    input.viewerRole,
    input.viewerScopeMode
  )
  if (input.status) {
    params.push(input.status)
    conditions.push(`r.status = $${params.length}`)
  }
  if (input.userId) {
    params.push(input.userId)
    conditions.push(`r.user_id = $${params.length}`)
  }
  if (input.year) {
    params.push(input.year)
    conditions.push(`EXTRACT(YEAR FROM r.start_date)::int = $${params.length}`)
  }
  if (!canViewOrReviewLeaveRequest(input.viewerRole, 'admin')) {
    conditions.push(`u.role <> 'admin'`)
  }
  const whereSql = conditions.join(' AND ')

  const countRes = await pool.query<{ cnt: string }>(
    `SELECT COUNT(*)::text AS cnt
     FROM leave_requests r
     INNER JOIN users u ON u.id = r.user_id
     WHERE ${whereSql}`,
    params
  )
  const total = Number(countRes.rows[0]?.cnt ?? 0)

  const listParams = [...params, input.limit, input.offset]
  const res = await pool.query<{
    id: string
    user_id: string
    user_name: string
    user_email: string
    user_role: UserRole
    leave_type_id: string
    leave_code: LeaveCode
    leave_name: string
    start_date: string
    end_date: string
    start_half: LeaveHalfSlot
    end_half: LeaveHalfSlot
    total_days: string | number
    reason: string
    status: LeaveRequestStatus
    reviewed_by: string | null
    reviewed_at: Date | string | null
    review_note: string | null
    created_at: Date | string
  }>(
    `SELECT
       r.id, r.user_id, u.name AS user_name, u.email AS user_email, u.role AS user_role,
       r.leave_type_id, lt.code AS leave_code, lt.name AS leave_name,
       r.start_date::text AS start_date, r.end_date::text AS end_date,
       r.start_half, r.end_half, r.total_days, r.reason, r.status,
       r.reviewed_by, r.reviewed_at, r.review_note, r.created_at
     FROM leave_requests r
     INNER JOIN users u ON u.id = r.user_id
     INNER JOIN leave_types lt ON lt.id = r.leave_type_id
     WHERE ${whereSql}
     ORDER BY CASE WHEN r.status = 'pending' THEN 0 ELSE 1 END ASC, r.created_at DESC
     LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
    listParams
  )

  const canSeeReasons =
    input.viewerRole === 'admin' || input.viewerRole === 'super_admin'
  return {
    total,
    limit: input.limit,
    offset: input.offset,
    items: res.rows.map((r) => {
      const canReview =
        r.status === 'pending' &&
        (input.viewerRole === 'super_admin' || input.viewerRole === 'admin') &&
        canViewOrReviewLeaveRequest(input.viewerRole, r.user_role)
      const item: LeaveRequestItem = {
        id: r.id,
        user_id: r.user_id,
        user_name: r.user_name,
        user_email: r.user_email,
        user_role: r.user_role,
        canReview,
        leave_type_id: r.leave_type_id,
        leave_code: r.leave_code,
        leave_name: r.leave_name,
        start_date: r.start_date.slice(0, 10),
        end_date: r.end_date.slice(0, 10),
        start_half: r.start_half,
        end_half: r.end_half,
        total_days: Number(r.total_days),
        status: r.status,
        reviewed_by: r.reviewed_by,
        reviewed_at: r.reviewed_at ? new Date(r.reviewed_at).toISOString() : null,
        review_note: r.review_note,
        created_at: new Date(r.created_at).toISOString()
      }
      if (canSeeReasons || r.user_id === input.viewerId) {
        item.reason = r.reason
      }
      return item
    })
  }
}

export async function getTeamLeaveCalendar(input: {
  viewerId: string
  viewerRole: UserRole
  viewerScopeMode: AdminScopeMode
  from: string
  to: string
}): Promise<{
  from: string
  to: string
  holidays: HolidayItem[]
  leaves: Array<{
    leave_date: string
    user_id: string
    user_name: string
    leave_code: LeaveCode
    day_fraction: number
    half_slot: LeaveHalfSlot
    status: LeaveRequestStatus
  }>
}> {
  const pool = requirePgPool()
  const holidaysRes = await listHolidays({ from: input.from, to: input.to })

  const conditions = [
    `u.is_active = true`,
    `r.status IN ('approved', 'pending')`,
    `d.leave_date >= $1::date`,
    `d.leave_date <= $2::date`
  ]
  const params: unknown[] = [input.from, input.to]
  appendAssignedUserScopeCondition(
    conditions,
    params,
    'u.id',
    'u.admin_id',
    input.viewerId,
    input.viewerRole,
    input.viewerScopeMode
  )

  const res = await pool.query<{
    leave_date: string
    user_id: string
    user_name: string
    leave_code: LeaveCode
    day_fraction: string | number
    half_slot: LeaveHalfSlot
    status: LeaveRequestStatus
  }>(
    `SELECT
       d.leave_date::text AS leave_date,
       u.id AS user_id,
       u.name AS user_name,
       lt.code AS leave_code,
       d.day_fraction,
       d.half_slot,
       r.status
     FROM leave_request_days d
     INNER JOIN leave_requests r ON r.id = d.request_id
     INNER JOIN users u ON u.id = d.user_id
     INNER JOIN leave_types lt ON lt.id = r.leave_type_id
     WHERE ${conditions.join(' AND ')}
     ORDER BY d.leave_date ASC, u.name ASC`,
    params
  )

  return {
    from: input.from,
    to: input.to,
    holidays: holidaysRes.items,
    leaves: res.rows.map((r) => ({
      leave_date: r.leave_date.slice(0, 10),
      user_id: r.user_id,
      user_name: r.user_name,
      leave_code: r.leave_code,
      day_fraction: Number(r.day_fraction),
      half_slot: r.half_slot,
      status: r.status
    }))
  }
}

export async function listHolidays(input?: {
  from?: string
  to?: string
  year?: number
}): Promise<{ items: HolidayItem[] }> {
  const pool = requirePgPool()
  const conditions: string[] = []
  const params: unknown[] = []
  if (input?.from) {
    params.push(input.from)
    conditions.push(`holiday_date >= $${params.length}::date`)
  }
  if (input?.to) {
    params.push(input.to)
    conditions.push(`holiday_date <= $${params.length}::date`)
  }
  if (input?.year) {
    params.push(input.year)
    conditions.push(`EXTRACT(YEAR FROM holiday_date)::int = $${params.length}`)
  }
  const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''
  const res = await pool.query<{
    id: string
    holiday_date: string
    name: string
    created_at: Date | string
  }>(
    `SELECT id, holiday_date::text AS holiday_date, name, created_at
     FROM holidays
     ${whereSql}
     ORDER BY holiday_date ASC`,
    params
  )

  return {
    items: res.rows.map((r) => ({
      id: r.id,
      holiday_date: r.holiday_date.slice(0, 10),
      name: r.name,
      created_at: new Date(r.created_at).toISOString()
    }))
  }
}

function enumerateDatesRange(startDate: string, endDate: string): string[] {
  const start = parseDateOnlyUtc(startDate)
  const end = parseDateOnlyUtc(endDate)
  if (end.getTime() < start.getTime()) {
    throw new LeaveServiceError(400, 'end_date must be on or after start_date')
  }
  const days: string[] = []
  for (let ms = start.getTime(); ms <= end.getTime(); ms += 86_400_000) {
    days.push(new Date(ms).toISOString().slice(0, 10))
  }
  if (days.length > 31) {
    throw new LeaveServiceError(400, 'Holiday range cannot exceed 31 days')
  }
  return days
}

async function countLeaveRequestsSpanningDate(
  client: pg.PoolClient,
  dateStr: string
): Promise<{ affected_leave_requests: number; affected_users: number; user_ids: string[] }> {
  const res = await client.query<{ id: string; user_id: string }>(
    `SELECT id, user_id
     FROM leave_requests
     WHERE status IN ('approved', 'pending')
       AND start_date <= $1::date
       AND end_date >= $1::date`,
    [dateStr]
  )
  const userIds = Array.from(new Set(res.rows.map((r) => r.user_id)))
  return {
    affected_leave_requests: res.rows.length,
    affected_users: userIds.length,
    user_ids: userIds
  }
}

async function countLeaveRequestDaysOnDate(
  client: pg.PoolClient,
  dateStr: string
): Promise<{ affected_leave_requests: number; affected_users: number; user_ids: string[] }> {
  const res = await client.query<{ request_id: string; user_id: string }>(
    `SELECT DISTINCT d.request_id, d.user_id
     FROM leave_request_days d
     INNER JOIN leave_requests r ON r.id = d.request_id
     WHERE r.status IN ('approved', 'pending')
       AND d.leave_date = $1::date`,
    [dateStr]
  )
  const userIds = Array.from(new Set(res.rows.map((r) => r.user_id)))
  return {
    affected_leave_requests: res.rows.length,
    affected_users: userIds.length,
    user_ids: userIds
  }
}

export async function createHoliday(input: {
  holiday_date?: string
  start_date?: string
  end_date?: string
  skip_existing?: boolean
  name: string
  actorId: string
}): Promise<{ holiday?: HolidayItem; holidays?: HolidayItem[]; skipped_dates?: HolidayConflict[] }> {
  const pool = requirePgPool()
  const cleanName = input.name.trim()
  if (!cleanName) {
    throw new LeaveServiceError(400, 'Holiday name is required')
  }

  const hasSingle = input.holiday_date !== undefined
  const hasRange = input.start_date !== undefined || input.end_date !== undefined
  if (hasSingle && hasRange) {
    throw new LeaveServiceError(400, 'Provide either holiday_date or start_date/end_date, not both')
  }
  if (hasSingle && input.skip_existing === true) {
    throw new LeaveServiceError(400, 'skip_existing is only supported for date range creation')
  }
  if (!hasSingle && (!input.start_date || !input.end_date)) {
    throw new LeaveServiceError(400, 'Provide holiday_date or both start_date and end_date')
  }

  if (hasSingle) {
    parseDateOnlyUtc(input.holiday_date!)
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      const res = await client.query<{
        id: string
        holiday_date: string
        name: string
        created_at: Date | string
      }>(
        `INSERT INTO holidays (holiday_date, name, created_by)
         VALUES ($1::date, $2, $3)
         ON CONFLICT (holiday_date) DO NOTHING
         RETURNING id, holiday_date::text AS holiday_date, name, created_at`,
        [input.holiday_date, cleanName, input.actorId]
      )
      if (res.rows.length === 0) {
        const existingRes = await client.query<{ holiday_date: string; name: string }>(
          `SELECT holiday_date::text AS holiday_date, name
           FROM holidays
           WHERE holiday_date = $1::date`,
          [input.holiday_date]
        )
        const existingName = existingRes.rows[0]?.name
        const conflicts: HolidayConflict[] = [
          {
            date: input.holiday_date!,
            name: existingName ?? ''
          }
        ]
        throw new LeaveServiceError(
          409,
          existingName
            ? `A holiday already exists on ${input.holiday_date} (${existingName})`
            : `A holiday already exists on ${input.holiday_date}`,
          { conflicts }
        )
      }
      const row = res.rows[0]
      await recordAuditLog({
        actorId: input.actorId,
        action: 'holiday.create',
        targetType: 'holiday',
        targetId: row.id,
        metadata: {
          holiday_date: row.holiday_date.slice(0, 10)
        },
        client
      })
      const recipientIds = await getAllActiveUserIds(client, input.actorId)
      const notificationsToEmit = await createNotifications(client, recipientIds, {
        type: 'holiday_changed',
        title: 'Holiday added',
        message: `${row.name} (${row.holiday_date.slice(0, 10)}) was added to the holiday calendar.`,
        link: 'holidays',
        sender: null
      })
      await client.query('COMMIT')
      await emitAfterCommit(notificationsToEmit)
      return {
        holiday: {
          id: row.id,
          holiday_date: row.holiday_date.slice(0, 10),
          name: row.name,
          created_at: new Date(row.created_at).toISOString()
        }
      }
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {})
      throw err
    } finally {
      client.release()
    }
  }

  const dates = enumerateDatesRange(input.start_date!, input.end_date!)
  const skipExisting = input.skip_existing === true

  if (skipExisting) {
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      const insertRes = await client.query<{
        id: string
        holiday_date: string
        name: string
        created_at: Date | string
      }>(
        `INSERT INTO holidays (holiday_date, name, created_by)
         SELECT d::date, $2, $3
         FROM unnest($1::text[]) AS d
         ON CONFLICT (holiday_date) DO NOTHING
         RETURNING id, holiday_date::text AS holiday_date, name, created_at`,
        [dates, cleanName, input.actorId]
      )

      const insertedSet = new Set(insertRes.rows.map((r) => r.holiday_date.slice(0, 10)))
      const missingDates = dates.filter((d) => !insertedSet.has(d))
      let skippedDates: HolidayConflict[] = []
      if (missingDates.length > 0) {
        const skippedRes = await client.query<{ holiday_date: string; name: string }>(
          `SELECT holiday_date::text AS holiday_date, name
           FROM holidays
           WHERE holiday_date = ANY($1::date[])
           ORDER BY holiday_date ASC`,
          [missingDates]
        )
        skippedDates = skippedRes.rows.map((r) => ({
          date: r.holiday_date.slice(0, 10),
          name: r.name
        }))
      }

      if (insertRes.rows.length === 0) {
        await client.query('ROLLBACK')
        throw new LeaveServiceError(409, 'All dates already have holidays', {
          conflicts: skippedDates
        })
      }

      const items = insertRes.rows.map((row) => ({
        id: row.id,
        holiday_date: row.holiday_date.slice(0, 10),
        name: row.name,
        created_at: new Date(row.created_at).toISOString()
      }))

      await recordAuditLog({
        actorId: input.actorId,
        action: 'holiday.create',
        targetType: 'holiday',
        targetId: items[0].id,
        metadata: {
          count: items.length,
          start_date: dates[0],
          last_date: dates[dates.length - 1],
          skipped_count: skippedDates.length
        },
        client
      })
      const recipientIds = await getAllActiveUserIds(client, input.actorId)
      const notificationsToEmit = await createNotifications(client, recipientIds, {
        type: 'holiday_changed',
        title: 'Holidays added',
        message: `${items.length} holiday(s) were added (${items[0].holiday_date} to ${items[items.length - 1].holiday_date}).`,
        link: 'holidays',
        sender: null
      })
      await client.query('COMMIT')
      await emitAfterCommit(notificationsToEmit)
      return { holidays: items, skipped_dates: skippedDates }
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {})
      throw err
    } finally {
      client.release()
    }
  }

  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const existingRes = await client.query<{ holiday_date: string; name: string }>(
      `SELECT holiday_date::text AS holiday_date, name
       FROM holidays
       WHERE holiday_date = ANY($1::date[])
       ORDER BY holiday_date ASC`,
      [dates]
    )
    if (existingRes.rows.length > 0) {
      const conflicts: HolidayConflict[] = existingRes.rows.map((r) => ({
        date: r.holiday_date.slice(0, 10),
        name: r.name
      }))
      throw new LeaveServiceError(
        409,
        `Holidays already exist on: ${conflicts.map((c) => `${c.date} (${c.name})`).join(', ')}`,
        { conflicts }
      )
    }

    const insertRes = await client.query<{
      id: string
      holiday_date: string
      name: string
      created_at: Date | string
    }>(
      `INSERT INTO holidays (holiday_date, name, created_by)
       SELECT d::date, $2, $3
       FROM unnest($1::text[]) AS d
       RETURNING id, holiday_date::text AS holiday_date, name, created_at`,
      [dates, cleanName, input.actorId]
    )

    const items = insertRes.rows.map((row) => ({
      id: row.id,
      holiday_date: row.holiday_date.slice(0, 10),
      name: row.name,
      created_at: new Date(row.created_at).toISOString()
    }))

    await recordAuditLog({
      actorId: input.actorId,
      action: 'holiday.create',
      targetType: 'holiday',
      targetId: items[0].id,
      metadata: {
        count: items.length,
        start_date: dates[0],
        last_date: dates[dates.length - 1],
        skipped_count: 0
      },
      client
    })
    const recipientIds = await getAllActiveUserIds(client, input.actorId)
    const notificationsToEmit = await createNotifications(client, recipientIds, {
      type: 'holiday_changed',
      title: 'Holidays added',
      message: `${items.length} holiday(s) were added (${dates[0]} to ${dates[dates.length - 1]}).`,
      link: 'holidays',
      sender: null
    })
    await client.query('COMMIT')
    await emitAfterCommit(notificationsToEmit)
    return { holidays: items }
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    const pgCode = (err as { code?: string })?.code
    if (pgCode === '23505') {
      const conflictRes = await pool.query<{ holiday_date: string; name: string }>(
        `SELECT holiday_date::text AS holiday_date, name
         FROM holidays
         WHERE holiday_date = ANY($1::date[])
         ORDER BY holiday_date ASC`,
        [dates]
      )
      const conflicts: HolidayConflict[] = conflictRes.rows.map((r) => ({
        date: r.holiday_date.slice(0, 10),
        name: r.name
      }))
      throw new LeaveServiceError(
        409,
        `Holidays already exist on: ${conflicts.map((c) => `${c.date} (${c.name})`).join(', ')}`,
        { conflicts }
      )
    }
    throw err
  } finally {
    client.release()
  }
}

export interface HolidayImpactSummary {
  affected_leave_requests: number
  affected_users: number
  old_date_affected_leave_requests: number
  old_date_affected_users: number
  new_date_affected_leave_requests: number
  new_date_affected_users: number
}

export async function updateHoliday(input: {
  holidayId: string
  holiday_date: string
  name: string
  dry_run?: boolean
  actorId: string
}): Promise<
  HolidayImpactSummary & {
    dry_run?: boolean
    id?: string
    holiday?: HolidayItem
  }
> {
  const pool = requirePgPool()
  const cleanName = input.name.trim()
  if (!cleanName) {
    throw new LeaveServiceError(400, 'Holiday name is required')
  }
  parseDateOnlyUtc(input.holiday_date)

  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const existingRes = await client.query<{
      id: string
      holiday_date: string
      name: string
      created_at: Date | string
    }>(
      `SELECT id, holiday_date::text AS holiday_date, name, created_at
       FROM holidays
       WHERE id = $1
       FOR UPDATE`,
      [input.holidayId]
    )
    if (existingRes.rows.length === 0) {
      throw new LeaveServiceError(404, 'Holiday not found')
    }
    const existing = existingRes.rows[0]
    const oldDate = existing.holiday_date.slice(0, 10)
    const newDate = input.holiday_date
    const dateChanged = oldDate !== newDate

    if (dateChanged) {
      const dupRes = await client.query<{ id: string }>(
        `SELECT id FROM holidays WHERE holiday_date = $1::date AND id <> $2`,
        [newDate, input.holidayId]
      )
      if (dupRes.rows.length > 0) {
        throw new LeaveServiceError(409, `A holiday already exists on ${newDate}`)
      }
    }

    let oldImpact = { affected_leave_requests: 0, affected_users: 0, user_ids: [] as string[] }
    let newImpact = { affected_leave_requests: 0, affected_users: 0, user_ids: [] as string[] }
    if (dateChanged) {
      oldImpact = await countLeaveRequestsSpanningDate(client, oldDate)
      newImpact = await countLeaveRequestDaysOnDate(client, newDate)
    }

    const distinctUsers = new Set([...oldImpact.user_ids, ...newImpact.user_ids])
    const summary: HolidayImpactSummary = {
      affected_leave_requests:
        oldImpact.affected_leave_requests + newImpact.affected_leave_requests,
      affected_users: distinctUsers.size,
      old_date_affected_leave_requests: oldImpact.affected_leave_requests,
      old_date_affected_users: oldImpact.affected_users,
      new_date_affected_leave_requests: newImpact.affected_leave_requests,
      new_date_affected_users: newImpact.affected_users
    }

    if (input.dry_run) {
      await client.query('ROLLBACK')
      return {
        dry_run: true,
        id: input.holidayId,
        ...summary
      }
    }

    const updateRes = await client.query<{
      id: string
      holiday_date: string
      name: string
      created_at: Date | string
    }>(
      `UPDATE holidays
       SET holiday_date = $1::date, name = $2
       WHERE id = $3
       RETURNING id, holiday_date::text AS holiday_date, name, created_at`,
      [newDate, cleanName, input.holidayId]
    )
    const row = updateRes.rows[0]
    await recordAuditLog({
      actorId: input.actorId,
      action: 'holiday.update',
      targetType: 'holiday',
      targetId: row.id,
      metadata: {
        holiday_date: row.holiday_date.slice(0, 10),
        name: row.name
      },
      client
    })
    const recipientIds = await getAllActiveUserIds(client, input.actorId)
    const notificationsToEmit = await createNotifications(client, recipientIds, {
      type: 'holiday_changed',
      title: 'Holiday updated',
      message: `${row.name} (${row.holiday_date.slice(0, 10)}) was updated on the holiday calendar.`,
      link: 'holidays',
      sender: null
    })
    await client.query('COMMIT')
    await emitAfterCommit(notificationsToEmit)
    return {
      holiday: {
        id: row.id,
        holiday_date: row.holiday_date.slice(0, 10),
        name: row.name,
        created_at: new Date(row.created_at).toISOString()
      },
      ...summary
    }
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    throw err
  } finally {
    client.release()
  }
}

export async function deleteHoliday(input: {
  holidayId: string
  dry_run?: boolean
  actorId: string
}): Promise<{
  dry_run?: boolean
  deleted?: true
  id: string
  affected_leave_requests: number
  affected_users: number
}> {
  const pool = requirePgPool()
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const existingRes = await client.query<{ id: string; holiday_date: string }>(
      `SELECT id, holiday_date::text AS holiday_date
       FROM holidays
       WHERE id = $1
       FOR UPDATE`,
      [input.holidayId]
    )
    if (existingRes.rows.length === 0) {
      throw new LeaveServiceError(404, 'Holiday not found')
    }
    const holidayDate = existingRes.rows[0].holiday_date.slice(0, 10)
    const impact = await countLeaveRequestsSpanningDate(client, holidayDate)

    if (input.dry_run) {
      await client.query('ROLLBACK')
      return {
        dry_run: true,
        id: input.holidayId,
        affected_leave_requests: impact.affected_leave_requests,
        affected_users: impact.affected_users
      }
    }

    await client.query(`DELETE FROM holidays WHERE id = $1`, [input.holidayId])
    await recordAuditLog({
      actorId: input.actorId,
      action: 'holiday.delete',
      targetType: 'holiday',
      targetId: input.holidayId,
      metadata: {
        holiday_date: holidayDate
      },
      client
    })
    const recipientIds = await getAllActiveUserIds(client, input.actorId)
    const notificationsToEmit = await createNotifications(client, recipientIds, {
      type: 'holiday_changed',
      title: 'Holiday removed',
      message: `The holiday on ${holidayDate} was removed from the holiday calendar.`,
      link: 'holidays',
      sender: null
    })
    await client.query('COMMIT')
    await emitAfterCommit(notificationsToEmit)
    return {
      deleted: true,
      id: input.holidayId,
      affected_leave_requests: impact.affected_leave_requests,
      affected_users: impact.affected_users
    }
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    throw err
  } finally {
    client.release()
  }
}

export async function bulkDeleteHolidays(input: {
  holidayIds: string[]
  dry_run?: boolean
  actorId: string
}): Promise<{
  dry_run?: boolean
  deleted?: true
  count?: number
  deleted_count?: number
  affected_leave_requests: number
  affected_users: number
}> {
  const uniqueIds = Array.from(new Set(input.holidayIds))
  if (uniqueIds.length === 0) {
    throw new LeaveServiceError(400, 'At least one holiday ID is required')
  }
  const pool = requirePgPool()
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const existingRes = await client.query<{ id: string; holiday_date: string }>(
      `SELECT id, holiday_date::text AS holiday_date
       FROM holidays
       WHERE id = ANY($1::uuid[])
       ORDER BY holiday_date ASC
       FOR UPDATE`,
      [uniqueIds]
    )
    if (existingRes.rows.length === 0) {
      throw new LeaveServiceError(404, 'No matching holidays found')
    }
    const foundIds = existingRes.rows.map((r) => r.id)
    const dates = existingRes.rows.map((r) => r.holiday_date.slice(0, 10))

    const impactRes = await client.query<{ id: string; user_id: string }>(
      `SELECT id, user_id
       FROM leave_requests
       WHERE status IN ('approved', 'pending')
         AND EXISTS (
           SELECT 1
           FROM unnest($1::date[]) AS d
           WHERE leave_requests.start_date <= d
             AND leave_requests.end_date >= d
         )`,
      [dates]
    )
    const affectedLeaveRequests = impactRes.rows.length
    const affectedUsers = new Set(impactRes.rows.map((r) => r.user_id)).size

    if (input.dry_run) {
      await client.query('ROLLBACK')
      return {
        dry_run: true,
        count: foundIds.length,
        affected_leave_requests: affectedLeaveRequests,
        affected_users: affectedUsers
      }
    }

    await client.query(`DELETE FROM holidays WHERE id = ANY($1::uuid[])`, [foundIds])
    await recordAuditLog({
      actorId: input.actorId,
      action: 'holiday.delete',
      targetType: 'holiday',
      targetId: foundIds[0],
      metadata: {
        count: foundIds.length,
        first_date: dates[0],
        last_date: dates[dates.length - 1]
      },
      client
    })
    const recipientIds = await getAllActiveUserIds(client, input.actorId)
    const notificationsToEmit = await createNotifications(client, recipientIds, {
      type: 'holiday_changed',
      title: 'Holidays removed',
      message: `${foundIds.length} holiday(s) were removed from the holiday calendar.`,
      link: 'holidays',
      sender: null
    })
    await client.query('COMMIT')
    await emitAfterCommit(notificationsToEmit)
    return {
      deleted: true,
      deleted_count: foundIds.length,
      affected_leave_requests: affectedLeaveRequests,
      affected_users: affectedUsers
    }
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    throw err
  } finally {
    client.release()
  }
}
