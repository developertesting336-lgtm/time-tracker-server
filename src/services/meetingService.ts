// server/src/services/meetingService.ts
// Scheduled Google Meet meetings: secret meet_url released only via joinMeeting using PostgreSQL clock (now()).

import crypto from 'node:crypto'
import type pg from 'pg'
import { getPool } from '../db.js'
import { isValidMeetUrl, type MeetingAudienceType, type UserRole } from '../types.js'
import { recordAuditLog } from './auditService.js'
import { createMeetLink } from './meetService.js'
import {
  NotificationServiceError,
  type NotificationRow,
  createNotifications,
  emitAfterCommit,
  resolveSendRecipients
} from './notificationService.js'
import { escapeLikePattern } from './scopeService.js'

export class MeetingServiceError extends Error {
  status: number
  code?: string
  opens_at?: string
  server_now?: string
  constructor(
    status: number,
    message: string,
    extra?: { code?: string; opens_at?: string; server_now?: string }
  ) {
    super(message)
    this.status = status
    this.name = 'MeetingServiceError'
    this.code = extra?.code
    this.opens_at = extra?.opens_at
    this.server_now = extra?.server_now
  }
}

export type MeetingStatus = 'scheduled' | 'cancelled'

export interface MeetingListItem {
  id: string
  title: string
  description: string
  start_at: string
  end_at: string
  audience_type: MeetingAudienceType
  audience_label: string
  status: MeetingStatus
  created_by: string
  organizer_name: string
  can_join: boolean
  created_at: string
  updated_at: string
}

export interface MeetingDetailItem extends MeetingListItem {}

export interface ManagedMeetingDetail extends MeetingDetailItem {
  meet_url: string
  selected_user_ids: string[]
}

const AUDIENCE_LABELS: Record<MeetingAudienceType, string> = {
  all: 'Everyone',
  my_team: 'My team',
  users: 'Selected users'
}

const MAX_DURATION_MS = 12 * 60 * 60 * 1000
const MAX_FUTURE_MS = 366 * 24 * 60 * 60 * 1000

function requirePgPool(): pg.Pool {
  const pool = getPool()
  if (!pool) {
    throw new MeetingServiceError(503, 'Meetings require PostgreSQL')
  }
  return pool
}

function formatMeetingNotificationTime(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  return `${d.toISOString().slice(0, 16).replace('T', ' ')} UTC`
}

/**
 * Shared SQL visibility predicate: active user sees 'all', creator's active team sees 'my_team',
 * listed active users see 'users', and creator / super_admin always see.
 */
export function buildMeetingVisibilitySql(
  viewerParamRef: string,
  viewerRoleParamRef: string,
  meetingAlias = 'm'
): string {
  return `(
    EXISTS (
      SELECT 1 FROM users vr
      WHERE vr.id = ${viewerParamRef}::uuid
        AND vr.is_active = true
    )
    AND (
      ${viewerRoleParamRef}::text = 'super_admin'
      OR ${meetingAlias}.created_by = ${viewerParamRef}::uuid
      OR ${meetingAlias}.audience_type = 'all'
      OR (
        ${meetingAlias}.audience_type = 'my_team'
        AND EXISTS (
          SELECT 1 FROM users vr
          WHERE vr.id = ${viewerParamRef}::uuid
            AND vr.is_active = true
            AND vr.admin_id = ${meetingAlias}.created_by
        )
      )
      OR (
        ${meetingAlias}.audience_type = 'users'
        AND EXISTS (
          SELECT 1 FROM meeting_audience_users mau
          WHERE mau.meeting_id = ${meetingAlias}.id
            AND mau.user_id = ${viewerParamRef}::uuid
        )
      )
    )
  )`
}

async function getDbNowIso(queryable: pg.Pool | pg.PoolClient): Promise<{ iso: string; ms: number }> {
  const res = await queryable.query<{ now_iso: string }>(`SELECT now()::text AS now_iso`)
  const iso = res.rows[0].now_iso
  return { iso, ms: new Date(iso).getTime() }
}

function validateMeetingWindow(
  startIso: string,
  endIso: string,
  dbNowMs: number,
  options: { requireStartInFuture: boolean }
): void {
  const startMs = new Date(startIso).getTime()
  const endMs = new Date(endIso).getTime()
  if (Number.isNaN(startMs) || Number.isNaN(endMs)) {
    throw new MeetingServiceError(400, 'Invalid meeting timestamps')
  }
  if (endMs <= startMs) {
    throw new MeetingServiceError(400, 'end_at must be after start_at')
  }
  if (endMs - startMs > MAX_DURATION_MS) {
    throw new MeetingServiceError(400, 'Meeting duration cannot exceed 12 hours')
  }
  if (options.requireStartInFuture) {
    if (startMs <= dbNowMs) {
      throw new MeetingServiceError(400, 'start_at must be in the future')
    }
    if (startMs > dbNowMs + MAX_FUTURE_MS) {
      throw new MeetingServiceError(400, 'start_at must be within 1 year')
    }
  }
}

async function resolveExistingMeetingAudienceIds(
  client: pg.PoolClient,
  meeting: { id: string; audience_type: MeetingAudienceType; created_by: string },
  excludeUserId: string
): Promise<string[]> {
  if (meeting.audience_type === 'all') {
    const res = await client.query<{ id: string }>(
      `SELECT id FROM users WHERE is_active = true AND id <> $1::uuid`,
      [excludeUserId]
    )
    return res.rows.map((r) => r.id)
  }
  if (meeting.audience_type === 'my_team') {
    const res = await client.query<{ id: string }>(
      `SELECT id FROM users WHERE is_active = true AND admin_id = $1::uuid AND id <> $2::uuid`,
      [meeting.created_by, excludeUserId]
    )
    return res.rows.map((r) => r.id)
  }
  const res = await client.query<{ id: string }>(
    `SELECT u.id
     FROM meeting_audience_users mau
     JOIN users u ON u.id = mau.user_id
     WHERE mau.meeting_id = $1::uuid
       AND u.is_active = true
       AND u.id <> $2::uuid`,
    [meeting.id, excludeUserId]
  )
  return res.rows.map((r) => r.id)
}

export async function listMeetings(input: {
  viewerId: string
  viewerRole: UserRole
  tab: 'upcoming' | 'past'
  page: number
  pageSize: number
  search?: string
}): Promise<{
  items: MeetingListItem[]
  total: number
  page: number
  pageSize: number
  server_now: string
}> {
  const pool = requirePgPool()
  const offset = (input.page - 1) * input.pageSize
  const vis = buildMeetingVisibilitySql('$1', '$2')
  const cleanSearch = input.search?.trim() ? input.search.trim().slice(0, 100) : ''
  const searchPattern = cleanSearch
    ? `%${escapeLikePattern(cleanSearch.toLowerCase())}%`
    : null

  const tabCondition =
    input.tab === 'upcoming'
      ? `m.status = 'scheduled' AND m.end_at >= now()`
      : `(m.status = 'cancelled' OR m.end_at < now())`
  const orderSql =
    input.tab === 'upcoming' ? `ORDER BY m.start_at ASC, m.id ASC` : `ORDER BY m.start_at DESC, m.id DESC`
  const whereSearch = `AND ($3::text IS NULL OR LOWER(m.title) LIKE $3 ESCAPE '\\' OR LOWER(m.description) LIKE $3 ESCAPE '\\')`

  const countRes = await pool.query<{ total: number; server_now: string }>(
    `SELECT COUNT(*)::int AS total, now()::text AS server_now
     FROM meetings m
     WHERE ${vis}
       AND ${tabCondition}
       ${whereSearch}`,
    [input.viewerId, input.viewerRole, searchPattern]
  )
  const total = Number(countRes.rows[0]?.total ?? 0)
  const serverNow = countRes.rows[0]?.server_now ?? new Date().toISOString()

  const res = await pool.query<Omit<MeetingListItem, 'audience_label'>>(
    `SELECT
       m.id,
       m.title,
       m.description,
       m.start_at::text AS start_at,
       m.end_at::text AS end_at,
       m.audience_type,
       m.status,
       m.created_by,
       COALESCE(u.name, 'System') AS organizer_name,
       (m.status = 'scheduled' AND now() >= m.start_at AND now() <= m.end_at) AS can_join,
       m.created_at::text AS created_at,
       m.updated_at::text AS updated_at
     FROM meetings m
     LEFT JOIN users u ON u.id = m.created_by
     WHERE ${vis}
       AND ${tabCondition}
       ${whereSearch}
     ${orderSql}
     LIMIT $4 OFFSET $5`,
    [input.viewerId, input.viewerRole, searchPattern, input.pageSize, offset]
  )

  return {
    items: res.rows.map((r) => ({
      ...r,
      audience_label: AUDIENCE_LABELS[r.audience_type] ?? r.audience_type,
      can_join: Boolean(r.can_join)
    })),
    total,
    page: input.page,
    pageSize: input.pageSize,
    server_now: serverNow
  }
}

export async function getMeetingById(input: {
  viewerId: string
  viewerRole: UserRole
  meetingId: string
}): Promise<{ meeting: MeetingDetailItem; server_now: string }> {
  const pool = requirePgPool()
  const vis = buildMeetingVisibilitySql('$1', '$2')
  const res = await pool.query<
    Omit<MeetingDetailItem, 'audience_label'> & { server_now: string }
  >(
    `SELECT
       m.id,
       m.title,
       m.description,
       m.start_at::text AS start_at,
       m.end_at::text AS end_at,
       m.audience_type,
       m.status,
       m.created_by,
       COALESCE(u.name, 'System') AS organizer_name,
       (m.status = 'scheduled' AND now() >= m.start_at AND now() <= m.end_at) AS can_join,
       m.created_at::text AS created_at,
       m.updated_at::text AS updated_at,
       now()::text AS server_now
     FROM meetings m
     LEFT JOIN users u ON u.id = m.created_by
     WHERE m.id = $3::uuid
       AND ${vis}`,
    [input.viewerId, input.viewerRole, input.meetingId]
  )
  if (res.rows.length === 0) {
    throw new MeetingServiceError(404, 'Meeting not found')
  }
  const { server_now, ...row } = res.rows[0]
  return {
    meeting: {
      ...row,
      audience_label: AUDIENCE_LABELS[row.audience_type] ?? row.audience_type,
      can_join: Boolean(row.can_join)
    },
    server_now
  }
}

export async function getManagedMeetingById(input: {
  actorId: string
  actorRole: UserRole
  meetingId: string
}): Promise<{ meeting: ManagedMeetingDetail; server_now: string }> {
  if (input.actorRole !== 'admin' && input.actorRole !== 'super_admin') {
    throw new MeetingServiceError(403, 'Forbidden')
  }
  const pool = requirePgPool()
  const res = await pool.query<
    Omit<ManagedMeetingDetail, 'audience_label' | 'selected_user_ids'> & { server_now: string }
  >(
    `SELECT
       m.id,
       m.title,
       m.description,
       m.meet_url,
       m.start_at::text AS start_at,
       m.end_at::text AS end_at,
       m.audience_type,
       m.status,
       m.created_by,
       COALESCE(u.name, 'System') AS organizer_name,
       (m.status = 'scheduled' AND now() >= m.start_at AND now() <= m.end_at) AS can_join,
       m.created_at::text AS created_at,
       m.updated_at::text AS updated_at,
       now()::text AS server_now
     FROM meetings m
     LEFT JOIN users u ON u.id = m.created_by
     WHERE m.id = $1::uuid`,
    [input.meetingId]
  )
  if (res.rows.length === 0) {
    throw new MeetingServiceError(404, 'Meeting not found')
  }
  const { server_now, ...row } = res.rows[0]
  if (input.actorRole === 'admin' && row.created_by !== input.actorId) {
    throw new MeetingServiceError(403, 'Forbidden')
  }

  let selectedUserIds: string[] = []
  if (row.audience_type === 'users') {
    const audRes = await pool.query<{ user_id: string }>(
      `SELECT user_id FROM meeting_audience_users WHERE meeting_id = $1::uuid`,
      [input.meetingId]
    )
    selectedUserIds = audRes.rows.map((r) => r.user_id)
  }

  return {
    meeting: {
      ...row,
      audience_label: AUDIENCE_LABELS[row.audience_type] ?? row.audience_type,
      can_join: Boolean(row.can_join),
      selected_user_ids: selectedUserIds
    },
    server_now
  }
}

export async function createMeeting(input: {
  actorId: string
  actorRole: UserRole
  title: string
  description: string
  meet_link_mode?: 'auto' | 'manual'
  meet_url?: string
  start_at: string
  end_at: string
  audience_type?: MeetingAudienceType
  selected_user_ids?: string[]
}): Promise<{ meeting: ManagedMeetingDetail; server_now: string }> {
  if (input.actorRole !== 'admin' && input.actorRole !== 'super_admin') {
    throw new MeetingServiceError(403, 'Forbidden')
  }
  const audienceType: MeetingAudienceType = input.audience_type ?? 'all'
  if (audienceType === 'my_team' && input.actorRole !== 'admin') {
    throw new MeetingServiceError(400, 'my_team audience is only available for admins')
  }
  if (
    audienceType === 'users' &&
    (!input.selected_user_ids || input.selected_user_ids.length === 0)
  ) {
    throw new MeetingServiceError(400, 'selected_user_ids is required when audience_type is users')
  }

  const cleanTitle = input.title.trim().slice(0, 150)
  const cleanDescription = input.description.trim().slice(0, 2000)
  if (!cleanTitle) {
    throw new MeetingServiceError(400, 'Title is required')
  }

  const pool = requirePgPool()
  const preCheckNow = await getDbNowIso(pool)
  validateMeetingWindow(input.start_at, input.end_at, preCheckNow.ms, {
    requireStartInFuture: true
  })

  const preClient = await pool.connect()
  try {
    let preResolved: { recipientIds: string[]; excludedCount: number }
    try {
      preResolved = await resolveSendRecipients(preClient, {
        senderId: input.actorId,
        senderRole: input.actorRole,
        audience: audienceType,
        userIds: input.selected_user_ids
      })
    } catch (err) {
      if (err instanceof NotificationServiceError) {
        throw new MeetingServiceError(err.status, err.message)
      }
      throw err
    }

    if (audienceType === 'users' && preResolved.recipientIds.length === 0) {
      throw new MeetingServiceError(400, 'Select at least one active recipient')
    }
  } finally {
    preClient.release()
  }

  const meetLinkMode = input.meet_link_mode ?? 'auto'
  if (meetLinkMode === 'manual') {
    if (!input.meet_url || !isValidMeetUrl(input.meet_url)) {
      throw new MeetingServiceError(400, 'Meet URL must be https://meet.google.com/xxx-xxxx-xxx')
    }
  } else if (input.meet_url !== undefined) {
    throw new MeetingServiceError(400, 'meet_url cannot be provided when generating automatically')
  }

  let generatedMeetUrl: string
  if (meetLinkMode === 'manual') {
    generatedMeetUrl = input.meet_url!.trim()
  } else {
    try {
      generatedMeetUrl = await createMeetLink()
    } catch (err) {
      console.error(
        '[meetingService] Failed to create Google Meet link:',
        err instanceof Error ? err.message : String(err)
      )
      throw new MeetingServiceError(502, 'Could not generate Google Meet link. Please try again.')
    }
  }

  const client = await pool.connect()
  const meetingId = crypto.randomUUID()
  let createdNotifications: NotificationRow[] = []

  try {
    await client.query('BEGIN')
    const dbNow = await getDbNowIso(client)
    validateMeetingWindow(input.start_at, input.end_at, dbNow.ms, { requireStartInFuture: true })

    let resolved: { recipientIds: string[]; excludedCount: number }
    try {
      resolved = await resolveSendRecipients(client, {
        senderId: input.actorId,
        senderRole: input.actorRole,
        audience: audienceType,
        userIds: input.selected_user_ids
      })
    } catch (err) {
      if (err instanceof NotificationServiceError) {
        throw new MeetingServiceError(err.status, err.message)
      }
      throw err
    }

    if (audienceType === 'users' && resolved.recipientIds.length === 0) {
      throw new MeetingServiceError(400, 'Select at least one active recipient')
    }

    await client.query(
      `INSERT INTO meetings (
         id, title, description, meet_url, start_at, end_at, audience_type, created_by, updated_by
       ) VALUES ($1::uuid, $2, $3, $4, $5::timestamptz, $6::timestamptz, $7, $8::uuid, $8::uuid)`,
      [
        meetingId,
        cleanTitle,
        cleanDescription,
        generatedMeetUrl,
        input.start_at,
        input.end_at,
        audienceType,
        input.actorId
      ]
    )

    if (audienceType === 'users') {
      await client.query(
        `INSERT INTO meeting_audience_users (meeting_id, user_id)
         SELECT $1::uuid, uid
         FROM UNNEST($2::uuid[]) AS uid
         ON CONFLICT (meeting_id, user_id) DO NOTHING`,
        [meetingId, resolved.recipientIds]
      )
    }

    const actorRes = await client.query<{ name: string }>(
      `SELECT name FROM users WHERE id = $1::uuid`,
      [input.actorId]
    )
    const actorName = actorRes.rows[0]?.name ?? 'Organizer'
    const startLabel = formatMeetingNotificationTime(input.start_at)
    createdNotifications = await createNotifications(client, resolved.recipientIds, {
      type: 'meeting',
      title: cleanTitle,
      message: `${startLabel} — Open Meetings to join`,
      link: 'meetings',
      sender: { id: input.actorId, name: actorName }
    })

    await recordAuditLog({
      actorId: input.actorId,
      action: 'meeting.create',
      targetType: 'meeting',
      targetId: meetingId,
      metadata: {
        meeting_id: meetingId,
        audience_type: audienceType,
        actor_role: input.actorRole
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

  await emitAfterCommit(createdNotifications)
  return getManagedMeetingById({
    actorId: input.actorId,
    actorRole: input.actorRole,
    meetingId
  })
}

export async function updateMeeting(input: {
  meetingId: string
  actorId: string
  actorRole: UserRole
  title?: string
  description?: string
  meet_link_mode?: 'keep' | 'auto' | 'manual'
  meet_url?: string
  start_at?: string
  end_at?: string
}): Promise<{ meeting: ManagedMeetingDetail; server_now: string }> {
  if (input.actorRole !== 'admin' && input.actorRole !== 'super_admin') {
    throw new MeetingServiceError(403, 'Forbidden')
  }

  const meetLinkMode = input.meet_link_mode ?? 'keep'
  if (meetLinkMode === 'manual') {
    if (!input.meet_url || !isValidMeetUrl(input.meet_url)) {
      throw new MeetingServiceError(400, 'Meet URL must be https://meet.google.com/xxx-xxxx-xxx')
    }
  } else if (input.meet_url !== undefined) {
    throw new MeetingServiceError(400, 'meet_url can only be provided when meet_link_mode is manual')
  }

  const pool = requirePgPool()
  let regeneratedMeetUrl: string | null = null
  if (meetLinkMode === 'auto') {
    const preCheck = await pool.query<{ status: MeetingStatus; created_by: string }>(
      `SELECT status, created_by FROM meetings WHERE id = $1::uuid`,
      [input.meetingId]
    )
    if (preCheck.rows.length === 0) {
      throw new MeetingServiceError(404, 'Meeting not found')
    }
    if (input.actorRole === 'admin' && preCheck.rows[0].created_by !== input.actorId) {
      throw new MeetingServiceError(403, 'Forbidden')
    }
    if (preCheck.rows[0].status === 'cancelled') {
      throw new MeetingServiceError(400, 'Cancelled meetings cannot be edited')
    }
    try {
      regeneratedMeetUrl = await createMeetLink()
    } catch (err) {
      console.error(
        '[meetingService] Failed to create Google Meet link:',
        err instanceof Error ? err.message : String(err)
      )
      throw new MeetingServiceError(502, 'Could not generate Google Meet link. Please try again.')
    }
  }

  const client = await pool.connect()
  let rescheduledNotifications: NotificationRow[] = []

  try {
    await client.query('BEGIN')
    const dbNow = await getDbNowIso(client)

    const existingRes = await client.query<{
      id: string
      title: string
      description: string
      meet_url: string
      start_at: string
      end_at: string
      audience_type: MeetingAudienceType
      status: MeetingStatus
      created_by: string
    }>(
      `SELECT id, title, description, meet_url, start_at::text AS start_at, end_at::text AS end_at,
              audience_type, status, created_by
       FROM meetings
       WHERE id = $1::uuid
       FOR UPDATE`,
      [input.meetingId]
    )
    if (existingRes.rows.length === 0) {
      throw new MeetingServiceError(404, 'Meeting not found')
    }
    const existing = existingRes.rows[0]
    if (input.actorRole === 'admin' && existing.created_by !== input.actorId) {
      throw new MeetingServiceError(403, 'Forbidden')
    }
    if (existing.status === 'cancelled') {
      throw new MeetingServiceError(400, 'Cancelled meetings cannot be edited')
    }

    const existingStartMs = new Date(existing.start_at).getTime()
    const startChanged =
      input.start_at !== undefined && new Date(input.start_at).getTime() !== existingStartMs
    const endChanged =
      input.end_at !== undefined &&
      new Date(input.end_at).getTime() !== new Date(existing.end_at).getTime()

    if (startChanged && dbNow.ms >= existingStartMs) {
      throw new MeetingServiceError(400, 'Cannot change start_at after meeting has started')
    }

    const nextTitle = input.title !== undefined ? input.title.trim().slice(0, 150) : existing.title
    const nextDescription =
      input.description !== undefined
        ? input.description.trim().slice(0, 2000)
        : existing.description
    const nextStart = input.start_at ?? existing.start_at
    const nextEnd = input.end_at ?? existing.end_at

    if (!nextTitle) {
      throw new MeetingServiceError(400, 'Title is required')
    }

    validateMeetingWindow(nextStart, nextEnd, dbNow.ms, {
      requireStartInFuture: startChanged
    })

    const nextMeetUrl =
      meetLinkMode === 'manual'
        ? input.meet_url!.trim()
        : meetLinkMode === 'auto'
          ? regeneratedMeetUrl!
          : existing.meet_url

    await client.query(
      `UPDATE meetings
       SET title = $2,
           description = $3,
           meet_url = $4,
           start_at = $5::timestamptz,
           end_at = $6::timestamptz,
           updated_by = $7::uuid,
           updated_at = now()
       WHERE id = $1::uuid`,
      [input.meetingId, nextTitle, nextDescription, nextMeetUrl, nextStart, nextEnd, input.actorId]
    )

    if (startChanged || endChanged) {
      const recipientIds = await resolveExistingMeetingAudienceIds(client, existing, input.actorId)
      const actorRes = await client.query<{ name: string }>(
        `SELECT name FROM users WHERE id = $1::uuid`,
        [input.actorId]
      )
      const actorName = actorRes.rows[0]?.name ?? 'Organizer'
      const startLabel = formatMeetingNotificationTime(nextStart)
      rescheduledNotifications = await createNotifications(client, recipientIds, {
        type: 'meeting',
        title: `${nextTitle} (Rescheduled)`,
        message: `${startLabel} — Open Meetings to join`,
        link: 'meetings',
        sender: { id: input.actorId, name: actorName }
      })
    }

    await recordAuditLog({
      actorId: input.actorId,
      action: 'meeting.update',
      targetType: 'meeting',
      targetId: existing.id,
      metadata: {
        meeting_id: existing.id,
        audience_type: existing.audience_type,
        actor_role: input.actorRole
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

  await emitAfterCommit(rescheduledNotifications)
  return getManagedMeetingById({
    actorId: input.actorId,
    actorRole: input.actorRole,
    meetingId: input.meetingId
  })
}

export async function cancelMeeting(input: {
  meetingId: string
  actorId: string
  actorRole: UserRole
}): Promise<{ cancelled: true }> {
  if (input.actorRole !== 'admin' && input.actorRole !== 'super_admin') {
    throw new MeetingServiceError(403, 'Forbidden')
  }

  const pool = requirePgPool()
  const client = await pool.connect()
  let cancelNotifications: NotificationRow[] = []

  try {
    await client.query('BEGIN')
    const existingRes = await client.query<{
      id: string
      title: string
      audience_type: MeetingAudienceType
      status: MeetingStatus
      created_by: string
    }>(
      `SELECT id, title, audience_type, status, created_by
       FROM meetings
       WHERE id = $1::uuid
       FOR UPDATE`,
      [input.meetingId]
    )
    if (existingRes.rows.length === 0) {
      throw new MeetingServiceError(404, 'Meeting not found')
    }
    const existing = existingRes.rows[0]
    if (input.actorRole === 'admin' && existing.created_by !== input.actorId) {
      throw new MeetingServiceError(403, 'Forbidden')
    }
    if (existing.status === 'cancelled') {
      throw new MeetingServiceError(400, 'Meeting is already cancelled')
    }

    await client.query(
      `UPDATE meetings
       SET status = 'cancelled', updated_by = $2::uuid, updated_at = now()
       WHERE id = $1::uuid`,
      [input.meetingId, input.actorId]
    )

    const recipientIds = await resolveExistingMeetingAudienceIds(client, existing, input.actorId)
    const actorRes = await client.query<{ name: string }>(
      `SELECT name FROM users WHERE id = $1::uuid`,
      [input.actorId]
    )
    const actorName = actorRes.rows[0]?.name ?? 'Organizer'
    cancelNotifications = await createNotifications(client, recipientIds, {
      type: 'meeting',
      title: `${existing.title} (Cancelled)`,
      message: 'This meeting has been cancelled.',
      link: 'meetings',
      sender: { id: input.actorId, name: actorName }
    })

    await recordAuditLog({
      actorId: input.actorId,
      action: 'meeting.cancel',
      targetType: 'meeting',
      targetId: existing.id,
      metadata: {
        meeting_id: existing.id,
        audience_type: existing.audience_type,
        actor_role: input.actorRole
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

  await emitAfterCommit(cancelNotifications)
  return { cancelled: true }
}

export async function deleteMeeting(input: {
  meetingId: string
  actorId: string
  actorRole: UserRole
}): Promise<{ deleted: true }> {
  if (input.actorRole !== 'admin' && input.actorRole !== 'super_admin') {
    throw new MeetingServiceError(403, 'Forbidden')
  }

  const pool = requirePgPool()
  const client = await pool.connect()

  try {
    await client.query('BEGIN')
    const existingRes = await client.query<{
      id: string
      audience_type: MeetingAudienceType
      status: MeetingStatus
      created_by: string
      has_ended: boolean
    }>(
      `SELECT id, audience_type, status, created_by, (end_at <= now()) AS has_ended
       FROM meetings
       WHERE id = $1::uuid
       FOR UPDATE`,
      [input.meetingId]
    )
    if (existingRes.rows.length === 0) {
      throw new MeetingServiceError(404, 'Meeting not found')
    }
    const existing = existingRes.rows[0]
    if (input.actorRole === 'admin' && existing.created_by !== input.actorId) {
      throw new MeetingServiceError(403, 'Forbidden')
    }
    if (existing.status !== 'cancelled' && !existing.has_ended) {
      throw new MeetingServiceError(409, 'Cancel this meeting before deleting it')
    }

    await client.query(`DELETE FROM meeting_audience_users WHERE meeting_id = $1::uuid`, [
      input.meetingId
    ])
    await client.query(`DELETE FROM meetings WHERE id = $1::uuid`, [input.meetingId])

    await recordAuditLog({
      actorId: input.actorId,
      action: 'meeting.delete',
      targetType: 'meeting',
      targetId: existing.id,
      metadata: {
        meeting_id: existing.id,
        audience_type: existing.audience_type,
        actor_role: input.actorRole,
        previous_status: existing.status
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

  return { deleted: true }
}

/**
 * The ONLY endpoint that releases meet_url to participants.
 * Gate uses the PostgreSQL database clock (SELECT now()), never Node/client time.
 */
export async function joinMeeting(input: {
  viewerId: string
  viewerRole: UserRole
  meetingId: string
}): Promise<{ meet_url: string }> {
  const pool = requirePgPool()
  const vis = buildMeetingVisibilitySql('$1', '$2')
  const res = await pool.query<{
    id: string
    meet_url: string
    audience_type: MeetingAudienceType
    status: MeetingStatus
    start_at: string
    end_at: string
    server_now: string
    is_before_start: boolean
    is_after_end: boolean
  }>(
    `SELECT
       m.id,
       m.meet_url,
       m.audience_type,
       m.status,
       m.start_at::text AS start_at,
       m.end_at::text AS end_at,
       now()::text AS server_now,
       (now() < m.start_at) AS is_before_start,
       (now() > m.end_at) AS is_after_end
     FROM meetings m
     WHERE m.id = $3::uuid
       AND ${vis}
     LIMIT 1`,
    [input.viewerId, input.viewerRole, input.meetingId]
  )

  if (res.rows.length === 0) {
    throw new MeetingServiceError(404, 'Meeting not found')
  }

  const row = res.rows[0]
  if (row.status === 'cancelled') {
    throw new MeetingServiceError(403, 'cancelled', { code: 'cancelled' })
  }
  if (row.is_before_start) {
    throw new MeetingServiceError(403, 'not_open_yet', {
      code: 'not_open_yet',
      opens_at: row.start_at,
      server_now: row.server_now
    })
  }
  if (row.is_after_end) {
    throw new MeetingServiceError(403, 'meeting_ended', { code: 'meeting_ended' })
  }

  await recordAuditLog({
    actorId: input.viewerId,
    action: 'meeting.join',
    targetType: 'meeting',
    targetId: row.id,
    metadata: {
      meeting_id: row.id,
      audience_type: row.audience_type,
      actor_role: input.viewerRole
    }
  })

  return { meet_url: row.meet_url }
}
