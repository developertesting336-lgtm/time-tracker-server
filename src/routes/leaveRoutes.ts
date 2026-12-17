// server/src/routes/leaveRoutes.ts
// Online-only Leave & Holiday Management endpoints.

import { Router, Response } from 'express'
import { z } from 'zod'
import { isUsingMemoryFallback } from '../db.js'
import { AuthenticatedRequest, requireAuth, requireRole } from '../middleware/auth.js'
import {
  LeaveServiceError,
  adjustLeaveBalance,
  allocateYearlyLeave,
  applyLeave,
  approveLeave,
  bulkDeleteHolidays,
  cancelLeave,
  createHoliday,
  deleteHoliday,
  getMyLeaveBalances,
  getPaginatedTeamBalances,
  getTeamLeaveCalendar,
  listHolidays,
  listLeaveTypesAndPolicies,
  listMyLeaveRequests,
  listTeamLeaveBalances,
  listTeamLeaveRequests,
  previewLeave,
  rejectLeave,
  rolloverLeaveYear,
  updateHoliday,
  updateLeavePolicy
} from '../services/leaveService.js'
import {
  AdjustLeaveBalanceSchema,
  AllocateYearlyLeaveSchema,
  ApplyLeaveSchema,
  BulkDeleteHolidaysSchema,
  CreateHolidaySchema,
  LeaveCalendarQuerySchema,
  LeaveListQuerySchema,
  ReviewLeaveSchema,
  RolloverLeaveYearSchema,
  TeamBalancesQuerySchema,
  UpdateHolidaySchema,
  UpdateLeavePolicySchema
} from '../types.js'

export const leaveRouter = Router()
const UuidSchema = z.string().uuid('Invalid UUID')

function handleLeaveError(res: Response, label: string, err: unknown): void {
  if (err instanceof LeaveServiceError) {
    const body: Record<string, unknown> = {}
    if (err.details?.conflicts !== undefined) {
      body.conflicts = err.details.conflicts
    }
    body.error = err.message
    res.status(err.status).json(body)
    return
  }
  console.error(`[leaveRoutes] ${label} error:`, err instanceof Error ? err.message : String(err))
  res.status(500).json({ error: 'Leave management request failed' })
}

function guardPostgres(res: Response): boolean {
  if (isUsingMemoryFallback()) {
    res.status(503).json({ error: 'Leave management requires PostgreSQL' })
    return false
  }
  return true
}

leaveRouter.get('/leave/types', requireAuth, async (_req: AuthenticatedRequest, res: Response) => {
  if (!guardPostgres(res)) return
  try {
    res.json(await listLeaveTypesAndPolicies())
  } catch (err) {
    handleLeaveError(res, 'GET /leave/types', err)
  }
})

leaveRouter.put(
  '/leave/policies/:typeId',
  requireAuth,
  requireRole('super_admin', 'admin'),
  async (req: AuthenticatedRequest, res: Response) => {
    if (!guardPostgres(res)) return
    const idCheck = UuidSchema.safeParse(req.params.typeId)
    if (!idCheck.success) {
      res.status(400).json({ error: 'Invalid leave type ID' })
      return
    }
    const parsed = UpdateLeavePolicySchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid policy payload' })
      return
    }
    try {
      res.json(
        await updateLeavePolicy({
          leaveTypeId: idCheck.data,
          ...parsed.data,
          actorId: req.user!.id
        })
      )
    } catch (err) {
      handleLeaveError(res, 'PUT /leave/policies/:typeId', err)
    }
  }
)

leaveRouter.get(
  '/leave/balances/mine',
  requireAuth,
  async (req: AuthenticatedRequest, res: Response) => {
    if (!guardPostgres(res)) return
    const yearRaw = req.query.year ? Number(req.query.year) : undefined
    if (yearRaw !== undefined && (!Number.isInteger(yearRaw) || yearRaw < 2000 || yearRaw > 2100)) {
      res.status(400).json({ error: 'Invalid year' })
      return
    }
    try {
      res.json(await getMyLeaveBalances({ userId: req.user!.id, year: yearRaw }))
    } catch (err) {
      handleLeaveError(res, 'GET /leave/balances/mine', err)
    }
  }
)

leaveRouter.get(
  '/leave/balances',
  requireAuth,
  requireRole('super_admin', 'admin', 'manager'),
  async (req: AuthenticatedRequest, res: Response) => {
    if (!guardPostgres(res)) return
    const parsed = LeaveListQuerySchema.safeParse(req.query)
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid query' })
      return
    }
    try {
      res.json(
        await listTeamLeaveBalances({
          viewerId: req.user!.id,
          viewerRole: req.user!.role,
          viewerScopeMode: req.user!.scope_mode ?? 'all',
          year: parsed.data.year,
          userId: parsed.data.user_id
        })
      )
    } catch (err) {
      handleLeaveError(res, 'GET /leave/balances', err)
    }
  }
)

leaveRouter.get(
  '/leave/team-balances',
  requireAuth,
  requireRole('super_admin', 'admin', 'manager'),
  async (req: AuthenticatedRequest, res: Response) => {
    if (!guardPostgres(res)) return
    const parsed = TeamBalancesQuerySchema.safeParse(req.query)
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid query' })
      return
    }
    try {
      res.json(
        await getPaginatedTeamBalances({
          viewerId: req.user!.id,
          viewerRole: req.user!.role,
          viewerScopeMode: req.user!.scope_mode ?? 'all',
          year: parsed.data.year,
          search: parsed.data.search,
          page: parsed.data.page,
          pageSize: parsed.data.page_size
        })
      )
    } catch (err) {
      handleLeaveError(res, 'GET /leave/team-balances', err)
    }
  }
)

leaveRouter.post(
  '/leave/balances/allocate',
  requireAuth,
  requireRole('super_admin', 'admin'),
  async (req: AuthenticatedRequest, res: Response) => {
    if (!guardPostgres(res)) return
    const parsed = AllocateYearlyLeaveSchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid allocation body' })
      return
    }
    try {
      res.json(
        await allocateYearlyLeave({
          year: parsed.data.year,
          leaveTypeId: parsed.data.leave_type_id,
          userIds: parsed.data.user_ids,
          allocated: parsed.data.allocated,
          dryRun: parsed.data.dry_run,
          overwriteExisting: parsed.data.overwrite_existing,
          actorId: req.user!.id,
          actorRole: req.user!.role,
          actorScopeMode: req.user!.scope_mode ?? 'all'
        })
      )
    } catch (err) {
      handleLeaveError(res, 'POST /leave/balances/allocate', err)
    }
  }
)

leaveRouter.post(
  '/leave/balances/adjust',
  requireAuth,
  requireRole('super_admin', 'admin'),
  async (req: AuthenticatedRequest, res: Response) => {
    if (!guardPostgres(res)) return
    const parsed = AdjustLeaveBalanceSchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid adjustment body' })
      return
    }
    try {
      res.json(
        await adjustLeaveBalance({
          userId: parsed.data.user_id,
          leaveTypeId: parsed.data.leave_type_id,
          year: parsed.data.year,
          adjustmentDelta: parsed.data.adjustment_delta,
          adjustmentNote: parsed.data.adjustment_note,
          force: parsed.data.force,
          actorId: req.user!.id,
          actorRole: req.user!.role,
          actorScopeMode: req.user!.scope_mode ?? 'all'
        })
      )
    } catch (err) {
      handleLeaveError(res, 'POST /leave/balances/adjust', err)
    }
  }
)

leaveRouter.post(
  '/leave/balances/rollover',
  requireAuth,
  requireRole('super_admin', 'admin'),
  async (req: AuthenticatedRequest, res: Response) => {
    if (!guardPostgres(res)) return
    const parsed = RolloverLeaveYearSchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid rollover body' })
      return
    }
    try {
      res.json(
        await rolloverLeaveYear({
          fromYear: parsed.data.from_year,
          toYear: parsed.data.to_year,
          userIds: parsed.data.user_ids,
          actorId: req.user!.id,
          actorRole: req.user!.role,
          actorScopeMode: req.user!.scope_mode ?? 'all'
        })
      )
    } catch (err) {
      handleLeaveError(res, 'POST /leave/balances/rollover', err)
    }
  }
)

leaveRouter.get(
  '/leave/requests/mine',
  requireAuth,
  async (req: AuthenticatedRequest, res: Response) => {
    if (!guardPostgres(res)) return
    const parsed = LeaveListQuerySchema.safeParse(req.query)
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid query' })
      return
    }
    try {
      res.json(
        await listMyLeaveRequests({
          userId: req.user!.id,
          status: parsed.data.status,
          year: parsed.data.year,
          limit: parsed.data.limit,
          offset: parsed.data.offset
        })
      )
    } catch (err) {
      handleLeaveError(res, 'GET /leave/requests/mine', err)
    }
  }
)

leaveRouter.post(
  '/leave/preview',
  requireAuth,
  async (req: AuthenticatedRequest, res: Response) => {
    if (!guardPostgres(res)) return
    const parsed = ApplyLeaveSchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid preview request' })
      return
    }
    try {
      res.json(
        await previewLeave({
          userId: req.user!.id,
          leaveTypeId: parsed.data.leave_type_id,
          startDate: parsed.data.start_date,
          endDate: parsed.data.end_date,
          startHalf: parsed.data.start_half,
          endHalf: parsed.data.end_half
        })
      )
    } catch (err) {
      handleLeaveError(res, 'POST /leave/preview', err)
    }
  }
)

leaveRouter.post(
  '/leave/requests',
  requireAuth,
  async (req: AuthenticatedRequest, res: Response) => {
    if (!guardPostgres(res)) return
    const parsed = ApplyLeaveSchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid leave request' })
      return
    }
    try {
      const result = await applyLeave({
        userId: req.user!.id,
        leaveTypeId: parsed.data.leave_type_id,
        startDate: parsed.data.start_date,
        endDate: parsed.data.end_date,
        startHalf: parsed.data.start_half,
        endHalf: parsed.data.end_half,
        reason: parsed.data.reason
      })
      res.status(201).json(result)
    } catch (err) {
      handleLeaveError(res, 'POST /leave/requests', err)
    }
  }
)

leaveRouter.get(
  '/leave/requests',
  requireAuth,
  requireRole('super_admin', 'admin', 'manager'),
  async (req: AuthenticatedRequest, res: Response) => {
    if (!guardPostgres(res)) return
    const parsed = LeaveListQuerySchema.safeParse(req.query)
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid query' })
      return
    }
    try {
      res.json(
        await listTeamLeaveRequests({
          viewerId: req.user!.id,
          viewerRole: req.user!.role,
          viewerScopeMode: req.user!.scope_mode ?? 'all',
          status: parsed.data.status,
          userId: parsed.data.user_id,
          year: parsed.data.year,
          limit: parsed.data.limit,
          offset: parsed.data.offset
        })
      )
    } catch (err) {
      handleLeaveError(res, 'GET /leave/requests', err)
    }
  }
)

leaveRouter.post(
  '/leave/requests/:id/approve',
  requireAuth,
  requireRole('super_admin', 'admin'),
  async (req: AuthenticatedRequest, res: Response) => {
    if (!guardPostgres(res)) return
    const idCheck = UuidSchema.safeParse(req.params.id)
    if (!idCheck.success) {
      res.status(400).json({ error: 'Invalid request ID' })
      return
    }
    const parsed = ReviewLeaveSchema.safeParse(req.body ?? {})
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid review note' })
      return
    }
    try {
      res.json(
        await approveLeave({
          requestId: idCheck.data,
          actorId: req.user!.id,
          actorRole: req.user!.role,
          actorScopeMode: req.user!.scope_mode ?? 'all',
          note: parsed.data.note
        })
      )
    } catch (err) {
      handleLeaveError(res, 'POST /leave/requests/:id/approve', err)
    }
  }
)

leaveRouter.post(
  '/leave/requests/:id/reject',
  requireAuth,
  requireRole('super_admin', 'admin'),
  async (req: AuthenticatedRequest, res: Response) => {
    if (!guardPostgres(res)) return
    const idCheck = UuidSchema.safeParse(req.params.id)
    if (!idCheck.success) {
      res.status(400).json({ error: 'Invalid request ID' })
      return
    }
    const parsed = ReviewLeaveSchema.safeParse(req.body ?? {})
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid review note' })
      return
    }
    try {
      res.json(
        await rejectLeave({
          requestId: idCheck.data,
          actorId: req.user!.id,
          actorRole: req.user!.role,
          actorScopeMode: req.user!.scope_mode ?? 'all',
          note: parsed.data.note
        })
      )
    } catch (err) {
      handleLeaveError(res, 'POST /leave/requests/:id/reject', err)
    }
  }
)

leaveRouter.post(
  '/leave/requests/:id/cancel',
  requireAuth,
  async (req: AuthenticatedRequest, res: Response) => {
    if (!guardPostgres(res)) return
    const idCheck = UuidSchema.safeParse(req.params.id)
    if (!idCheck.success) {
      res.status(400).json({ error: 'Invalid request ID' })
      return
    }
    try {
      res.json(
        await cancelLeave({
          requestId: idCheck.data,
          actorId: req.user!.id,
          actorRole: req.user!.role,
          actorScopeMode: req.user!.scope_mode ?? 'all'
        })
      )
    } catch (err) {
      handleLeaveError(res, 'POST /leave/requests/:id/cancel', err)
    }
  }
)

leaveRouter.get(
  '/leave/calendar',
  requireAuth,
  requireRole('super_admin', 'admin', 'manager'),
  async (req: AuthenticatedRequest, res: Response) => {
    if (!guardPostgres(res)) return
    const parsed = LeaveCalendarQuerySchema.safeParse(req.query)
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid calendar range' })
      return
    }
    try {
      res.json(
        await getTeamLeaveCalendar({
          viewerId: req.user!.id,
          viewerRole: req.user!.role,
          viewerScopeMode: req.user!.scope_mode ?? 'all',
          from: parsed.data.from,
          to: parsed.data.to
        })
      )
    } catch (err) {
      handleLeaveError(res, 'GET /leave/calendar', err)
    }
  }
)

leaveRouter.get('/holidays', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  if (!guardPostgres(res)) return
  const yearRaw = req.query.year ? Number(req.query.year) : undefined
  if (yearRaw !== undefined && (!Number.isInteger(yearRaw) || yearRaw < 2000 || yearRaw > 2100)) {
    res.status(400).json({ error: 'Invalid year' })
    return
  }
  try {
    res.json(await listHolidays({ year: yearRaw }))
  } catch (err) {
    handleLeaveError(res, 'GET /holidays', err)
  }
})

leaveRouter.post(
  '/holidays',
  requireAuth,
  requireRole('super_admin', 'admin'),
  async (req: AuthenticatedRequest, res: Response) => {
    if (!guardPostgres(res)) return
    const parsed = CreateHolidaySchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid holiday payload' })
      return
    }
    try {
      res.status(201).json(
        await createHoliday({
          holiday_date: parsed.data.holiday_date,
          start_date: parsed.data.start_date,
          end_date: parsed.data.end_date,
          skip_existing: parsed.data.skip_existing,
          name: parsed.data.name,
          actorId: req.user!.id
        })
      )
    } catch (err) {
      handleLeaveError(res, 'POST /holidays', err)
    }
  }
)

leaveRouter.patch(
  '/holidays/:id',
  requireAuth,
  requireRole('super_admin', 'admin'),
  async (req: AuthenticatedRequest, res: Response) => {
    if (!guardPostgres(res)) return
    const idCheck = UuidSchema.safeParse(req.params.id)
    if (!idCheck.success) {
      res.status(400).json({ error: 'Invalid holiday ID' })
      return
    }
    const parsed = UpdateHolidaySchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid holiday payload' })
      return
    }
    try {
      res.json(
        await updateHoliday({
          holidayId: idCheck.data,
          holiday_date: parsed.data.holiday_date,
          name: parsed.data.name,
          dry_run: parsed.data.dry_run,
          actorId: req.user!.id
        })
      )
    } catch (err) {
      handleLeaveError(res, 'PATCH /holidays/:id', err)
    }
  }
)

leaveRouter.delete(
  '/holidays/:id',
  requireAuth,
  requireRole('super_admin', 'admin'),
  async (req: AuthenticatedRequest, res: Response) => {
    if (!guardPostgres(res)) return
    const idCheck = UuidSchema.safeParse(req.params.id)
    if (!idCheck.success) {
      res.status(400).json({ error: 'Invalid holiday ID' })
      return
    }
    const dryRun = req.query.dry_run === 'true'
    try {
      res.json(
        await deleteHoliday({
          holidayId: idCheck.data,
          dry_run: dryRun,
          actorId: req.user!.id
        })
      )
    } catch (err) {
      handleLeaveError(res, 'DELETE /holidays/:id', err)
    }
  }
)

leaveRouter.post(
  '/holidays/bulk-delete',
  requireAuth,
  requireRole('super_admin', 'admin'),
  async (req: AuthenticatedRequest, res: Response) => {
    if (!guardPostgres(res)) return
    const parsed = BulkDeleteHolidaysSchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid bulk delete payload' })
      return
    }
    try {
      res.json(
        await bulkDeleteHolidays({
          holidayIds: parsed.data.holiday_ids,
          dry_run: parsed.data.dry_run,
          actorId: req.user!.id
        })
      )
    } catch (err) {
      handleLeaveError(res, 'POST /holidays/bulk-delete', err)
    }
  }
)
