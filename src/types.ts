// server/src/types.ts
// Zod schemas and TypeScript models for the Time Tracker sync server.

import { z } from 'zod'
import { isValidTimeZone } from './utils/timezone.js'

export const RegisterDeviceSchema = z.object({
  device_name: z.string().min(1, 'device_name is required'),
  platform: z.string().optional(),
  hostname: z.string().optional()
})

export type RegisterDeviceInput = z.infer<typeof RegisterDeviceSchema>

export const ActivitySegmentWireSchema = z.object({
  id: z.string().uuid(),
  entry_id: z.string().uuid().nullable().optional(),
  app_name: z.string(),
  window_title: z.string(),
  started_at: z.string().datetime({ message: 'started_at must be an ISO 8601 string' }),
  ended_at: z.string().datetime({ message: 'ended_at must be an ISO 8601 string' })
})

export type ActivitySegmentWire = z.infer<typeof ActivitySegmentWireSchema>

export const TimeEntryWireSchema = z
  .object({
    id: z.string().uuid(),
    project_id: z.string().nullable().optional(),
    task_id: z.string().uuid().nullable().optional(),
    started_at: z.string().datetime({ message: 'started_at must be an ISO 8601 string' }),
    ended_at: z
      .string()
      .datetime({ message: 'ended_at must be an ISO 8601 string' })
      .nullable()
      .optional()
      .default(null),
    duration_ms: z
      .number()
      .int()
      .nonnegative()
      .nullable()
      .optional()
      .transform((v) => v ?? 0),
    accumulated_ms: z.number().int().nonnegative().optional().default(0),
    status: z.string().optional().default('stopped'),
    pause_reason: z.string().nullable().optional(),
    idle_seconds: z.number().int().nonnegative().optional().default(0),
    updated_at: z.string().datetime({ message: 'updated_at must be an ISO 8601 string' }),
    activity_segments: z.array(ActivitySegmentWireSchema).optional(),
    segments: z.array(ActivitySegmentWireSchema).optional()
  })
  .transform((data) => ({
    ...data,
    activity_segments: data.activity_segments ?? data.segments ?? []
  }))

export type TimeEntryWire = z.infer<typeof TimeEntryWireSchema>

export const InputBucketWireSchema = z.object({
  id: z.string().min(1, 'id is required'),
  entry_id: z.string().uuid('entry_id must be a valid UUID'),
  bucket_start: z.string().datetime({ message: 'bucket_start must be an ISO 8601 string' }),
  key_count: z.number().int().nonnegative(),
  click_count: z.number().int().nonnegative(),
  mouse_active_seconds: z.number().int().min(0).max(3600)
})

export type InputBucketWire = z.infer<typeof InputBucketWireSchema>

export const TaskSessionWireSchema = z.object({
  id: z.string().uuid(),
  task_id: z.string().uuid(),
  time_entry_id: z.string().uuid().nullable().optional().default(null),
  started_at: z.string().datetime({ message: 'started_at must be an ISO 8601 string' }),
  ended_at: z.string().datetime({ message: 'ended_at must be an ISO 8601 string' }),
  active_seconds: z.number().int().nonnegative()
})

export type TaskSessionWire = z.infer<typeof TaskSessionWireSchema>

export const SyncPushSchema = z.object({
  entries: z.array(TimeEntryWireSchema).max(200, 'Batch size exceeds maximum limit of 200'),
  input_buckets: z
    .array(InputBucketWireSchema)
    .max(500, 'input_buckets batch size exceeds maximum limit of 500')
    .optional(),
  task_sessions: z
    .array(TaskSessionWireSchema)
    .max(500, 'task_sessions batch size exceeds maximum limit of 500')
    .optional()
})

export type SyncPushInput = z.infer<typeof SyncPushSchema>

export type UserRole = 'super_admin' | 'admin' | 'manager' | 'user'
export type UserStatus = 'active' | 'blocked'
export type AdminScopeMode = 'all' | 'assigned'
export type TaskStatus = 'pending' | 'in_progress' | 'completed'

export const TaskStatusSchema = z.enum(['pending', 'in_progress', 'completed'])

// Existing /api/users create/update schema intentionally excludes 'super_admin'
// TODO(remove-after-release): remove 'employee' -> 'user' compatibility alias
export const UserRoleSchema = z
  .enum(['admin', 'manager', 'user', 'employee'])
  .transform((r): 'admin' | 'manager' | 'user' => (r === 'employee' ? 'user' : r))

export const LoginSchema = z.object({
  email: z.string().email('Valid email is required'),
  password: z.string().min(1, 'Password is required'),
  device: z.object({
    name: z.string().min(1, 'device.name is required'),
    platform: z.string().optional(),
    hostname: z.string().optional()
  })
})

export const WebLoginSchema = z.object({
  email: z.string().email('Valid email is required'),
  password: z.string().min(1, 'Password is required')
})

export const RefreshSchema = z.object({
  refresh_token: z.string().min(1, 'refresh_token is required')
})

export const LogoutSchema = z.object({
  refresh_token: z.string().min(1).optional()
})

export const ChangePasswordSchema = z.object({
  current_password: z.string().min(1, 'current_password is required'),
  new_password: z.string().min(12, 'new_password must be at least 12 characters')
})

export const CreateUserSchema = z.object({
  email: z.string().email('Valid email is required'),
  name: z.string().min(1, 'name is required'),
  role: UserRoleSchema,
  temporary_password: z
    .union([
      z.string().min(12, 'temporary_password must be at least 12 characters'),
      z.literal('')
    ])
    .optional()
})

export const UpdateUserSchema = z.object({
  name: z.string().min(1, 'name cannot be empty').optional(),
  role: UserRoleSchema.optional(),
  is_active: z.boolean().optional()
})

export const ResetPasswordSchema = z
  .object({
    temporary_password: z
      .string()
      .min(12, 'temporary_password must be at least 12 characters')
      .optional(),
    use_default_password: z.boolean().optional()
  })
  .refine(
    (d) =>
      d.use_default_password === true ||
      (typeof d.temporary_password === 'string' && d.temporary_password.length >= 12),
    { message: 'Provide temporary_password (min 12 chars) or use_default_password: true' }
  )

export const UuidSchema = z.string().uuid('Invalid UUID')

export const CreateScreenshotRequestSchema = z.object({
  user_id: z.string().uuid('user_id must be a valid UUID')
})

export const FailScreenshotRequestSchema = z.object({
  reason: z.enum([
    'locked_or_asleep',
    'capture_failed',
    'capture_timeout',
    'upload_timeout',
    'capture_empty',
    'upload_rejected',
    'entry_not_synced'
  ]),
  detail: z
    .object({
      status: z.number().int().min(100).max(599),
      code: z.string().trim().min(1).max(60)
    })
    .optional()
})

export const ListScreenshotsQuerySchema = z.object({
  entry_id: z.string().uuid('entry_id must be a valid UUID').optional(),
  user_id: z.string().uuid('user_id must be a valid UUID').optional(),
  from: z.string().optional(),
  to: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(200).optional().default(50),
  offset: z.coerce.number().int().min(0).optional().default(0)
})

export const UpdateScreenshotSettingsSchema = z.object({
  enabled: z.boolean(),
  interval_minutes: z.number().int().min(5).max(60).optional()
})

export const ReportsQuerySchema = z.object({
  from: z.string().optional(),
  to: z.string().optional(),
  tz: z.string().trim().min(1).max(64).optional().default('UTC'),
  project_id: z.string().min(1).max(64).optional(),
  user_id: z.string().uuid('user_id must be a valid UUID').optional(),
  limit: z.coerce.number().int().min(1).max(200).optional().default(50),
  offset: z.coerce.number().int().min(0).optional().default(0)
})

export const CreateProjectSchema = z.object({
  name: z.string().trim().min(1, 'Project name is required').max(100, 'Project name must be at most 100 characters')
})

export const UpdateProjectSchema = z.object({
  name: z.string().trim().min(1, 'Project name cannot be empty').max(100, 'Project name must be at most 100 characters').optional()
})

export const AddProjectMemberSchema = z.object({
  user_id: z.string().uuid('Invalid user_id'),
  role_in_project: z.enum(['member', 'manager']).optional().default('member')
})

const HH_MM_REGEX = /^([01]\d|2[0-3]):[0-5]\d$/

export const UpdateAttendanceScheduleSchema = z
  .object({
    start_time: z.string().regex(HH_MM_REGEX, 'start_time must be HH:MM (00:00â€“23:59)'),
    end_time: z.string().regex(HH_MM_REGEX, 'end_time must be HH:MM (00:00â€“23:59)'),
    grace_minutes: z.number().int().min(0, 'grace_minutes must be 0â€“120').max(120, 'grace_minutes must be 0â€“120'),
    working_days: z
      .array(z.number().int().min(1).max(7))
      .min(1, 'At least one working day is required')
      .max(7, 'working_days can have at most 7 days')
      .refine((days) => new Set(days).size === days.length, {
        message: 'working_days must not contain duplicates'
      }),
    timezone: z
      .string()
      .trim()
      .min(1, 'timezone is required')
      .refine((tz) => isValidTimeZone(tz), {
        message: 'Invalid IANA timezone'
      }),
    standard_daily_minutes: z
      .number()
      .int()
      .min(30, 'standard_daily_minutes must be 30â€“1440')
      .max(1440, 'standard_daily_minutes must be 30â€“1440'),
    min_entry_seconds: z
      .number()
      .int()
      .min(0, 'min_entry_seconds must be 0â€“3600')
      .max(3600, 'min_entry_seconds must be 0â€“3600')
  })
  .refine((d) => d.start_time < d.end_time, {
    message: 'start_time must be before end_time',
    path: ['end_time']
  })

export type UpdateAttendanceScheduleInput = z.infer<typeof UpdateAttendanceScheduleSchema>

export const ActivityCategorySchema = z.enum(['productive', 'neutral', 'unproductive'])
export type ActivityCategory = z.infer<typeof ActivityCategorySchema>

export const UpsertActivityCategorySchema = z.object({
  target_type: z.literal('app').default('app'),
  target_value: z.string().trim().min(1, 'App name is required').max(255, 'App name is too long'),
  category: ActivityCategorySchema
})

export type UpsertActivityCategoryInput = z.infer<typeof UpsertActivityCategorySchema>

export const AnomalyTypeSchema = z.enum([
  'hours_spike',
  'hours_drop',
  'after_hours_burst',
  'low_input_long_session',
  'unproductive_spike',
  'work_on_leave'
])
export type AnomalyType = z.infer<typeof AnomalyTypeSchema>

export const ExplainAnomalyBodySchema = z.object({
  user_id: z.string().uuid('Invalid user_id'),
  date: z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/, 'Invalid date (expected YYYY-MM-DD)'),
  anomaly_type: AnomalyTypeSchema
})
export type ExplainAnomalyInput = z.infer<typeof ExplainAnomalyBodySchema>

export const NlAnalyticsQuestionBodySchema = z.object({
  question: z
    .string()
    .trim()
    .min(1, 'Question is required')
    .max(300, 'Question cannot exceed 300 characters')
})

export const NlPeriodSchema = z.enum([
  'today',
  'yesterday',
  'this_week',
  'last_week',
  'this_month',
  'last_month',
  'last_7_days',
  'last_30_days'
])
export type NlPeriod = z.infer<typeof NlPeriodSchema>

export const NlScopeSchema = z.enum(['in_app', 'off_topic'])
export type NlScope = z.infer<typeof NlScopeSchema>

export const NlMetricSchema = z.enum([
  'tracked_hours',
  'overtime',
  'late_days',
  'absences',
  'days_present',
  'utilization',
  'productive_time',
  'unproductive_time',
  'app_duration',
  'active_users',
  'unsupported'
])
export type NlMetric = z.infer<typeof NlMetricSchema>

export const NlGroupBySchema = z.enum(['user', 'app', 'project', 'none'])
export type NlGroupBy = z.infer<typeof NlGroupBySchema>

export const NlPlanSchema = z
  .object({
    scope: NlScopeSchema,
    metric: NlMetricSchema.default('unsupported'),
    group_by: NlGroupBySchema.default('none'),
    period: NlPeriodSchema.default('this_month'),
    sort: z.enum(['desc', 'asc']).default('desc'),
    limit: z.number().int().min(1).max(20).default(5),
    q: z.string().trim().max(60).optional()
  })
  .strict()
export type NlPlan = z.infer<typeof NlPlanSchema>

export const ManagementReportQuerySchema = z.object({
  from: z.string().trim().optional(),
  to: z.string().trim().optional()
})
export type ManagementReportQuery = z.infer<typeof ManagementReportQuerySchema>

export const LeaveCodeSchema = z.enum(['casual', 'sick', 'paid', 'unpaid'])
export type LeaveCode = z.infer<typeof LeaveCodeSchema>

export const LeaveHalfSlotSchema = z.enum(['full', 'first_half', 'second_half'])
export type LeaveHalfSlot = z.infer<typeof LeaveHalfSlotSchema>

export const LeaveRequestStatusSchema = z.enum(['pending', 'approved', 'rejected', 'cancelled'])
export type LeaveRequestStatus = z.infer<typeof LeaveRequestStatusSchema>

const DateOnlyStringSchema = z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/, 'Invalid date (expected YYYY-MM-DD)')

export const ApplyLeaveSchema = z
  .object({
    leave_type_id: z.string().uuid('Invalid leave_type_id'),
    start_date: DateOnlyStringSchema,
    end_date: DateOnlyStringSchema,
    start_half: LeaveHalfSlotSchema.default('full'),
    end_half: LeaveHalfSlotSchema.default('full'),
    reason: z.string().trim().max(500, 'Reason cannot exceed 500 characters').default('')
  })
  .refine((d) => d.start_date <= d.end_date, {
    message: 'start_date cannot be after end_date',
    path: ['end_date']
  })

export const ReviewLeaveSchema = z.object({
  note: z.string().trim().max(500, 'Review note cannot exceed 500 characters').optional()
})

export const UpdateLeavePolicySchema = z.object({
  yearly_quota: z.number().min(0).max(365).multipleOf(0.5),
  allow_half_day: z.boolean(),
  max_consecutive_days: z.number().int().min(1).max(365).nullable(),
  min_notice_days: z.number().int().min(0).max(365),
  carry_forward_max: z.number().min(0).max(365).multipleOf(0.5),
  reason_required: z.boolean()
})

export const AllocateYearlyLeaveSchema = z.object({
  year: z.number().int().min(2000).max(2100),
  leave_type_id: z.string().uuid().optional(),
  user_ids: z.array(z.string().uuid()).max(500).optional(),
  allocated: z.number().min(0).max(365).multipleOf(0.5).optional(),
  dry_run: z.boolean().default(false),
  overwrite_existing: z.boolean().default(false)
})

export const AdjustLeaveBalanceSchema = z.object({
  user_id: z.string().uuid('Invalid user_id'),
  leave_type_id: z.string().uuid('Invalid leave_type_id'),
  year: z.number().int().min(2000).max(2100),
  adjustment_delta: z.number().min(-365).max(365).multipleOf(0.5),
  adjustment_note: z
    .string()
    .trim()
    .max(200, 'Adjustment note cannot exceed 200 characters')
    .optional(),
  force: z.boolean().default(false)
})

export const RolloverLeaveYearSchema = z
  .object({
    from_year: z.number().int().min(2000).max(2099),
    to_year: z.number().int().min(2001).max(2100),
    user_ids: z.array(z.string().uuid()).max(500).optional()
  })
  .refine((d) => d.to_year === d.from_year + 1, {
    message: 'to_year must equal from_year + 1',
    path: ['to_year']
  })

export const CreateHolidaySchema = z
  .object({
    holiday_date: DateOnlyStringSchema.optional(),
    start_date: DateOnlyStringSchema.optional(),
    end_date: DateOnlyStringSchema.optional(),
    skip_existing: z.boolean().optional(),
    name: z.string().trim().min(1, 'Holiday name is required').max(120)
  })
  .superRefine((val, ctx) => {
    const hasSingle = val.holiday_date !== undefined
    const hasStart = val.start_date !== undefined
    const hasEnd = val.end_date !== undefined
    const hasRange = hasStart || hasEnd

    if (hasSingle && hasRange) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Provide either holiday_date or start_date/end_date, not both'
      })
      return
    }
    if (hasSingle && val.skip_existing === true) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'skip_existing is only supported for date range creation',
        path: ['skip_existing']
      })
      return
    }
    if (!hasSingle && (!hasStart || !hasEnd)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Provide holiday_date or both start_date and end_date'
      })
      return
    }
    if (hasStart && hasEnd) {
      if (val.end_date! < val.start_date!) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'end_date must be on or after start_date',
          path: ['end_date']
        })
        return
      }
      const startMs = Date.parse(`${val.start_date!}T00:00:00Z`)
      const endMs = Date.parse(`${val.end_date!}T00:00:00Z`)
      const days = Math.round((endMs - startMs) / 86_400_000) + 1
      if (days > 31) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Holiday range cannot exceed 31 days',
          path: ['end_date']
        })
      }
    }
  })

export const UpdateHolidaySchema = z.object({
  holiday_date: DateOnlyStringSchema,
  name: z.string().trim().min(1, 'Holiday name is required').max(120),
  dry_run: z.boolean().optional().default(false)
})

export const BulkDeleteHolidaysSchema = z.object({
  holiday_ids: z.array(z.string().uuid('Invalid holiday ID')).min(1).max(100),
  dry_run: z.boolean().optional().default(false)
})

export const LeaveListQuerySchema = z.object({
  status: LeaveRequestStatusSchema.optional(),
  user_id: z.string().uuid().optional(),
  year: z.coerce.number().int().min(2000).max(2100).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  offset: z.coerce.number().int().min(0).default(0)
})

export const TeamBalancesQuerySchema = z.object({
  year: z.coerce.number().int().min(2000).max(2100).optional(),
  search: z.string().trim().max(100).optional(),
  page: z.coerce.number().int().min(1).default(1),
  page_size: z.coerce.number().int().min(1).max(50).default(10)
})

export const LeaveCalendarQuerySchema = z.object({
  from: DateOnlyStringSchema,
  to: DateOnlyStringSchema
})

export interface UserRecord {
  id: string
  email: string
  name: string
  password_hash: string | null
  uses_default_password?: boolean
  role: UserRole
  is_active: boolean
  must_change_password: boolean
  failed_login_count: number
  locked_until: Date | null
  status?: UserStatus
  blocked_at?: Date | null
  blocked_by?: string | null
  cascade_blocked_by?: string | null
  admin_id?: string | null
  scope_mode?: AdminScopeMode
  created_at: Date
  updated_at: Date
}

export interface RefreshTokenRecord {
  id: string
  user_id: string
  device_id: string
  token_hash: string
  expires_at: Date
  revoked_at: Date | null
  revoked_age_ms?: number | null
  replaced_by: string | null
  created_at: Date
}

export const NOTIFICATION_LINKS = ['leave', 'holidays', 'notifications', 'announcements', 'meetings'] as const
export const NotificationLinkSchema = z.enum(NOTIFICATION_LINKS)
export type NotificationLink = z.infer<typeof NotificationLinkSchema>

export const NOTIFICATION_AUDIENCES = ['all', 'my_team', 'users'] as const
export const ANNOUNCEMENT_AUDIENCE_TYPES = ['all', 'my_team', 'users'] as const
export const AnnouncementAudienceTypeSchema = z.enum(ANNOUNCEMENT_AUDIENCE_TYPES)
export type AnnouncementAudienceType = z.infer<typeof AnnouncementAudienceTypeSchema>

export const CreateAnnouncementSchema = z
  .object({
    title: z.string().trim().min(1, 'Title is required').max(150, 'Title max 150 characters'),
    body: z.string().trim().min(1, 'Body is required').max(5000, 'Body max 5000 characters'),
    audience_type: AnnouncementAudienceTypeSchema.default('all'),
    selected_user_ids: z
      .array(z.string().uuid('Invalid user ID'))
      .max(500, 'Max 500 selected users')
      .optional()
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.audience_type === 'users') {
      if (!val.selected_user_ids || val.selected_user_ids.length === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'selected_user_ids is required when audience_type is users',
          path: ['selected_user_ids']
        })
      }
    }
  })

export const UpdateAnnouncementSchema = z
  .object({
    title: z.string().trim().min(1, 'Title is required').max(150, 'Title max 150 characters').optional(),
    body: z.string().trim().min(1, 'Body is required').max(5000, 'Body max 5000 characters').optional(),
    keep_attachment_ids: z
      .array(z.string().uuid('Invalid attachment ID'))
      .max(3, 'Max 3 attachments')
      .optional()
  })
  .strict()

export const AnnouncementListQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(50).default(20),
  unreadOnly: z
    .enum(['true', 'false'])
    .optional()
    .transform((v) => v === 'true'),
  search: z
    .string()
    .trim()
    .max(100, 'Search max 100 characters')
    .optional()
    .transform((v) => (v && v.length > 0 ? v : undefined))
})

export const AnnouncementManageQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(50).default(20),
  scope: z.enum(['mine', 'all']).optional()
})

export const NotificationAudienceSchema = z.enum(['all', 'my_team', 'users'])
export type NotificationAudience = z.infer<typeof NotificationAudienceSchema>

export const NOTIFICATION_SEND_TYPES = ['general', 'meeting', 'announcement'] as const
export const NotificationSendTypeSchema = z.enum(NOTIFICATION_SEND_TYPES)
export type NotificationSendType = z.infer<typeof NotificationSendTypeSchema>

export const SendNotificationSchema = z
  .object({
    title: z.string().trim().min(1, 'Title is required').max(100, 'Title max 100 characters'),
    message: z.string().trim().min(1, 'Message is required').max(500, 'Message max 500 characters'),
    link: NotificationLinkSchema.nullable().optional(),
    audience: NotificationAudienceSchema,
    type: NotificationSendTypeSchema.optional().default('general'),
    user_ids: z.array(z.string().uuid('Invalid user ID')).max(200, 'Max 200 recipients').optional()
  })
  .superRefine((val, ctx) => {
    if (val.audience === 'users') {
      if (!val.user_ids || val.user_ids.length === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'user_ids is required when audience is users',
          path: ['user_ids']
        })
      }
    }
  })

export const NotificationListQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(50).default(20),
  cursor: z.string().trim().min(1).max(300).optional(),
  unread_only: z
    .enum(['true', 'false'])
    .optional()
    .transform((v) => v === 'true'),
  search: z
    .string()
    .trim()
    .max(100, 'Search max 100 characters')
    .optional()
    .transform((v) => (v && v.length > 0 ? v : undefined))
})

export const NotificationRecipientsQuerySchema = z.object({
  search: z.string().trim().max(100).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
  cursor: z.string().trim().min(1).max(300).optional()
})

const MEET_PATH_RE = /^\/[a-z]{3}-[a-z]{4}-[a-z]{3}$/

export function isValidMeetUrl(raw: string): boolean {
  const trimmed = raw.trim()
  if (!trimmed.startsWith('https://meet.google.com/')) return false
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return false
  }
  if (parsed.protocol !== 'https:') return false
  if (parsed.hostname !== 'meet.google.com') return false
  if (parsed.port !== '' || parsed.username !== '' || parsed.password !== '') return false
  if (parsed.hash !== '') return false
  if (!MEET_PATH_RE.test(parsed.pathname)) return false
  if (parsed.search) {
    const lowerSearch = parsed.search.toLowerCase()
    if (
      lowerSearch.includes('@') ||
      lowerSearch.includes('%40') ||
      lowerSearch.includes('://') ||
      lowerSearch.includes('redirect') ||
      lowerSearch.includes('url=') ||
      lowerSearch.includes('next=')
    ) {
      return false
    }
  }
  return true
}

export const MeetUrlSchema = z
  .string()
  .trim()
  .max(500, 'Meet URL is too long')
  .refine(isValidMeetUrl, 'Meet URL must be https://meet.google.com/xxx-xxxx-xxx')

export const MEETING_AUDIENCE_TYPES = ['all', 'my_team', 'users'] as const
export const MeetingAudienceTypeSchema = z.enum(MEETING_AUDIENCE_TYPES)
export type MeetingAudienceType = z.infer<typeof MeetingAudienceTypeSchema>

export const CreateMeetingSchema = z
  .object({
    title: z.string().trim().min(1, 'Title is required').max(150, 'Title max 150 characters'),
    description: z
      .string()
      .trim()
      .max(2000, 'Description max 2000 characters')
      .optional()
      .default(''),
    meet_link_mode: z.enum(['auto', 'manual']).default('auto'),
    meet_url: MeetUrlSchema.optional(),
    start_at: z.string().datetime({ offset: true, message: 'Invalid start_at ISO timestamp' }),
    end_at: z.string().datetime({ offset: true, message: 'Invalid end_at ISO timestamp' }),
    audience_type: MeetingAudienceTypeSchema.default('all'),
    selected_user_ids: z
      .array(z.string().uuid('Invalid user ID'))
      .max(500, 'Max 500 selected users')
      .optional()
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.meet_link_mode === 'manual' && !val.meet_url) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Meet URL is required when entering manually',
        path: ['meet_url']
      })
    }
    if (val.meet_link_mode === 'auto' && val.meet_url !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'meet_url cannot be provided when generating automatically',
        path: ['meet_url']
      })
    }
    if (val.audience_type === 'users') {
      if (!val.selected_user_ids || val.selected_user_ids.length === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'selected_user_ids is required when audience_type is users',
          path: ['selected_user_ids']
        })
      }
    }
  })

export const UpdateMeetingSchema = z
  .object({
    title: z.string().trim().min(1, 'Title is required').max(150, 'Title max 150 characters').optional(),
    description: z.string().trim().max(2000, 'Description max 2000 characters').optional(),
    meet_link_mode: z.enum(['keep', 'auto', 'manual']).default('keep'),
    meet_url: MeetUrlSchema.optional(),
    start_at: z
      .string()
      .datetime({ offset: true, message: 'Invalid start_at ISO timestamp' })
      .optional(),
    end_at: z
      .string()
      .datetime({ offset: true, message: 'Invalid end_at ISO timestamp' })
      .optional()
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.meet_link_mode === 'manual' && !val.meet_url) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Meet URL is required when entering manually',
        path: ['meet_url']
      })
    }
    if (val.meet_link_mode !== 'manual' && val.meet_url !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'meet_url can only be provided when meet_link_mode is manual',
        path: ['meet_url']
      })
    }
  })

export const MeetingListQuerySchema = z.object({
  tab: z.enum(['upcoming', 'past']).default('upcoming'),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(50).default(20),
  search: z
    .string()
    .trim()
    .max(100, 'Search max 100 characters')
    .optional()
    .transform((v) => (v && v.length > 0 ? v : undefined))
})

export interface DeviceRecord {
  id: string
  user_id: string | null
  device_name: string
  platform: string | null
  hostname: string | null
  token_hash: string
  revoked_at: Date | null
  created_at: Date
  last_seen_at: Date | null
}
