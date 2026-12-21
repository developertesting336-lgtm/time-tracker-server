// server/src/services/announcementService.ts
// Company Announcements: visibility predicate, CRUD, read tracking, important notifications, and due scheduler.

import type pg from 'pg'
import { getPool } from '../db.js'
import type {
  AnnouncementAudienceType,
  AnnouncementCategory,
  UserRole
} from '../types.js'
import { logError, logInfo } from '../utils/logger.js'
import { recordAuditLog } from './auditService.js'
import {
  type NotificationRow,
  createNotifications,
  emitAfterCommit
} from './notificationService.js'

export class AnnouncementServiceError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
    this.name = 'AnnouncementServiceError'
  }
}

export const ANNOUNCEMENT_CATEGORY_LABELS: Record<AnnouncementCategory, string> = {
  general: 'General',
  policy: 'Policy',
  event: 'Event',
  hr: 'HR',
  achievement: 'Achievement',
  maintenance: 'Maintenance'
}

const AUDIENCE_LABELS: Record<AnnouncementAudienceType, string> = {
  everyone: 'Everyone',
  my_team: 'My team',
  selected: 'Selected users'
}

export interface VisibleAnnouncementListItem {
  id: string
  title: string
  body: string
  category: AnnouncementCategory
  is_pinned: boolean
  is_important: boolean
  audience_type: AnnouncementAudienceType
  publish_at: string
  created_by: string | null
  creator_name: string
  is_read: boolean
}

export interface DashboardAnnouncementItem {
  id: string
  title: string
  category: AnnouncementCategory
  is_pinned: boolean
  is_important: boolean
  publish_at: string
  is_read: boolean
}

export interface ManageAnnouncementItem {
  id: string
  title: string
  category: AnnouncementCategory
  is_pinned: boolean
  is_important: boolean
  audience_type: AnnouncementAudienceType
  audience_label: string
  audience_size: number
  read_count: number
  status: 'scheduled' | 'published'
  publish_at: string
  created_by: string | null
  creator_name: string
  creator_role: UserRole | null
  created_at: string
  updated_at: string
}

export interface ManageAnnouncementDetail extends ManageAnnouncementItem {
  body: string
  selected_user_ids: string[]
}

function requirePgPool(): pg.Pool {
  const pool = getPool()
  if (!pool) {
    throw new AnnouncementServiceError(503, 'Announcements require PostgreSQL')
  }
  return pool
}

/**
 * Single shared SQL visibility predicate for readers (any active user in audience where publish_at <= now()).
 * Used by list, detail, unread count, mark read, mark all read, and dashboard so they cannot drift.
 */
export function buildAnnouncementVisibilitySql(
  announcementAlias: string,
  viewerParamRef: string
): string {
  return `(
    ${announcementAlias}.publish_at <= now()
    AND EXISTS (
      SELECT 1 FROM users vr
      WHERE vr.id = ${viewerParamRef}::uuid
        AND vr.is_active = true
    )
    AND (
      ${announcementAlias}.audience_type = 'everyone'
      OR (
        ${announcementAlias}.audience_type = 'my_team'
        AND EXISTS (
          SELECT 1 FROM users vr
          WHERE vr.id = ${viewerParamRef}::uuid
            AND vr.is_active = true
            AND vr.admin_id = ${announcementAlias}.created_by
        )
      )
      OR (
        ${announcementAlias}.audience_type = 'selected'
        AND EXISTS (
          SELECT 1 FROM announcement_audience_users aau
          WHERE aau.announcement_id = ${announcementAlias}.id
            AND aau.user_id = ${viewerParamRef}::uuid
        )
      )
    )
  )`
}

function assertAudienceAllowedForRole(
  actorRole: UserRole,
  audienceType: AnnouncementAudienceType
): void {
  if (actorRole === 'super_admin' && audienceType === 'my_team') {
    throw new AnnouncementServiceError(400, 'super_admin cannot use my_team audience')
  }
}

async function validateSelectedUsersActive(
  client: pg.PoolClient,
  selectedUserIds: string[]
): Promise<string[]> {
  const uniqueIds = Array.from(new Set(selectedUserIds))
  if (uniqueIds.length === 0) {
    throw new AnnouncementServiceError(400, 'At least one active user must be selected')
  }
  const res = await client.query<{ id: string }>(
    `SELECT id FROM users WHERE id = ANY($1::uuid[]) AND is_active = true`,
    [uniqueIds]
  )
  if (res.rows.length !== uniqueIds.length) {
    throw new AnnouncementServiceError(400, 'One or more selected users are invalid or inactive')
  }
  return uniqueIds
}

async function resolveNotificationRecipientsForAnnouncement(
  client: pg.PoolClient,
  params: {
    announcementId: string
    audienceType: AnnouncementAudienceType
    createdBy: string | null
  }
): Promise<string[]> {
  const excludeId = params.createdBy
  if (params.audienceType === 'everyone') {
    const res = excludeId
      ? await client.query<{ id: string }>(
          `SELECT id FROM users WHERE is_active = true AND id <> $1::uuid`,
          [excludeId]
        )
      : await client.query<{ id: string }>(`SELECT id FROM users WHERE is_active = true`)
    return res.rows.map((r) => r.id)
  }

  if (params.audienceType === 'my_team') {
    if (!params.createdBy) return []
    const res = await client.query<{ id: string }>(
      `SELECT id
       FROM users
       WHERE is_active = true
         AND admin_id = $1::uuid
         AND id <> $1::uuid`,
      [params.createdBy]
    )
    return res.rows.map((r) => r.id)
  }

  // selected
  const res = excludeId
    ? await client.query<{ id: string }>(
        `SELECT u.id
         FROM announcement_audience_users aau
         INNER JOIN users u ON u.id = aau.user_id
         WHERE aau.announcement_id = $1::uuid
           AND u.is_active = true
           AND u.id <> $2::uuid`,
        [params.announcementId, excludeId]
      )
    : await client.query<{ id: string }>(
        `SELECT u.id
         FROM announcement_audience_users aau
         INNER JOIN users u ON u.id = aau.user_id
         WHERE aau.announcement_id = $1::uuid
           AND u.is_active = true`,
        [params.announcementId]
      )
  return res.rows.map((r) => r.id)
}

function truncateNotificationTitle(title: string): string {
  const trimmed = title.trim()
  return trimmed.length > 100 ? trimmed.slice(0, 100) : trimmed
}

async function insertAnnouncementNotificationsInTx(
  client: pg.PoolClient,
  ann: {
    id: string
    title: string
    category: AnnouncementCategory
    audience_type: AnnouncementAudienceType
    created_by: string | null
  }
): Promise<NotificationRow[]> {
  const recipientIds = await resolveNotificationRecipientsForAnnouncement(client, {
    announcementId: ann.id,
    audienceType: ann.audience_type,
    createdBy: ann.created_by
  })
  if (recipientIds.length === 0) return []

  return createNotifications(client, recipientIds, {
    type: 'announcement_published',
    title: truncateNotificationTitle(ann.title),
    message: ANNOUNCEMENT_CATEGORY_LABELS[ann.category],
    link: 'announcements',
    sender: null
  })
}

export async function previewAnnouncementAudience(input: {
  actorId: string
  actorRole: UserRole
  audienceType: AnnouncementAudienceType
  selectedUserIds?: string[]
}): Promise<{ audience_size: number }> {
  const pool = requirePgPool()
  assertAudienceAllowedForRole(input.actorRole, input.audienceType)

  if (input.audienceType === 'everyone') {
    const res = await pool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM users WHERE is_active = true`
    )
    return { audience_size: Number(res.rows[0]?.cnt ?? 0) }
  }

  if (input.audienceType === 'my_team') {
    const res = await pool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM users WHERE is_active = true AND admin_id = $1::uuid`,
      [input.actorId]
    )
    return { audience_size: Number(res.rows[0]?.cnt ?? 0) }
  }

  const client = await pool.connect()
  try {
    const uniqueIds = await validateSelectedUsersActive(client, input.selectedUserIds ?? [])
    return { audience_size: uniqueIds.length }
  } finally {
    client.release()
  }
}

export async function listVisibleAnnouncements(input: {
  viewerId: string
  page: number
  pageSize: number
  category?: AnnouncementCategory
  unreadOnly?: boolean
}): Promise<{
  items: VisibleAnnouncementListItem[]
  total: number
  page: number
  pageSize: number
}> {
  const pool = requirePgPool()
  const params: unknown[] = [input.viewerId]
  const conditions: string[] = [buildAnnouncementVisibilitySql('a', '$1')]

  if (input.category) {
    params.push(input.category)
    conditions.push(`a.category = $${params.length}`)
  }
  if (input.unreadOnly) {
    conditions.push(`ar.read_at IS NULL`)
  }
  const whereSql = conditions.join(' AND ')

  const countRes = await pool.query<{ cnt: string }>(
    `SELECT COUNT(*)::text AS cnt
     FROM announcements a
     LEFT JOIN announcement_reads ar
       ON ar.announcement_id = a.id AND ar.user_id = $1::uuid
     WHERE ${whereSql}`,
    params
  )
  const total = Number(countRes.rows[0]?.cnt ?? 0)

  const offset = (input.page - 1) * input.pageSize
  const listParams = [...params, input.pageSize, offset]
  const res = await pool.query<{
    id: string
    title: string
    body: string
    category: AnnouncementCategory
    is_pinned: boolean
    is_important: boolean
    audience_type: AnnouncementAudienceType
    publish_at: Date | string
    created_by: string | null
    creator_name: string | null
    is_read: boolean
  }>(
    `SELECT
       a.id, a.title, a.body, a.category, a.is_pinned, a.is_important,
       a.audience_type, a.publish_at, a.created_by,
       COALESCE(u.name, 'Unknown') AS creator_name,
       (ar.read_at IS NOT NULL) AS is_read
     FROM announcements a
     LEFT JOIN users u ON u.id = a.created_by
     LEFT JOIN announcement_reads ar
       ON ar.announcement_id = a.id AND ar.user_id = $1::uuid
     WHERE ${whereSql}
     ORDER BY a.is_pinned DESC, a.publish_at DESC, a.id DESC
     LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
    listParams
  )

  return {
    items: res.rows.map((r) => ({
      id: r.id,
      title: r.title,
      body: r.body,
      category: r.category,
      is_pinned: Boolean(r.is_pinned),
      is_important: Boolean(r.is_important),
      audience_type: r.audience_type,
      publish_at: new Date(r.publish_at).toISOString(),
      created_by: r.created_by,
      creator_name: r.creator_name ?? 'Unknown',
      is_read: Boolean(r.is_read)
    })),
    total,
    page: input.page,
    pageSize: input.pageSize
  }
}

export async function getAnnouncementUnreadCount(viewerId: string): Promise<{ unread_count: number }> {
  const pool = requirePgPool()
  const res = await pool.query<{ cnt: string }>(
    `SELECT COUNT(*)::text AS cnt
     FROM announcements a
     LEFT JOIN announcement_reads ar
       ON ar.announcement_id = a.id AND ar.user_id = $1::uuid
     WHERE ${buildAnnouncementVisibilitySql('a', '$1')}
       AND ar.read_at IS NULL`,
    [viewerId]
  )
  return { unread_count: Number(res.rows[0]?.cnt ?? 0) }
}

export async function getAnnouncementDashboard(viewerId: string): Promise<{
  pinned: DashboardAnnouncementItem[]
  unread: DashboardAnnouncementItem[]
}> {
  const pool = requirePgPool()
  const vis = buildAnnouncementVisibilitySql('a', '$1')

  const pinnedRes = await pool.query<{
    id: string
    title: string
    category: AnnouncementCategory
    is_pinned: boolean
    is_important: boolean
    publish_at: Date | string
    is_read: boolean
  }>(
    `SELECT
       a.id, a.title, a.category, a.is_pinned, a.is_important, a.publish_at,
       (ar.read_at IS NOT NULL) AS is_read
     FROM announcements a
     LEFT JOIN announcement_reads ar
       ON ar.announcement_id = a.id AND ar.user_id = $1::uuid
     WHERE ${vis} AND a.is_pinned = true
     ORDER BY a.publish_at DESC, a.id DESC
     LIMIT 3`,
    [viewerId]
  )

  const unreadRes = await pool.query<{
    id: string
    title: string
    category: AnnouncementCategory
    is_pinned: boolean
    is_important: boolean
    publish_at: Date | string
    is_read: boolean
  }>(
    `SELECT
       a.id, a.title, a.category, a.is_pinned, a.is_important, a.publish_at,
       false AS is_read
     FROM announcements a
     LEFT JOIN announcement_reads ar
       ON ar.announcement_id = a.id AND ar.user_id = $1::uuid
     WHERE ${vis} AND ar.read_at IS NULL
     ORDER BY a.is_pinned DESC, a.publish_at DESC, a.id DESC
     LIMIT 3`,
    [viewerId]
  )

  const mapItem = (r: {
    id: string
    title: string
    category: AnnouncementCategory
    is_pinned: boolean
    is_important: boolean
    publish_at: Date | string
    is_read: boolean
  }): DashboardAnnouncementItem => ({
    id: r.id,
    title: r.title,
    category: r.category,
    is_pinned: Boolean(r.is_pinned),
    is_important: Boolean(r.is_important),
    publish_at: new Date(r.publish_at).toISOString(),
    is_read: Boolean(r.is_read)
  })

  return {
    pinned: pinnedRes.rows.map(mapItem),
    unread: unreadRes.rows.map(mapItem)
  }
}

export async function getVisibleAnnouncementById(
  viewerId: string,
  announcementId: string
): Promise<VisibleAnnouncementListItem> {
  const pool = requirePgPool()
  const res = await pool.query<{
    id: string
    title: string
    body: string
    category: AnnouncementCategory
    is_pinned: boolean
    is_important: boolean
    audience_type: AnnouncementAudienceType
    publish_at: Date | string
    created_by: string | null
    creator_name: string | null
    is_read: boolean
  }>(
    `SELECT
       a.id, a.title, a.body, a.category, a.is_pinned, a.is_important,
       a.audience_type, a.publish_at, a.created_by,
       COALESCE(u.name, 'Unknown') AS creator_name,
       (ar.read_at IS NOT NULL) AS is_read
     FROM announcements a
     LEFT JOIN users u ON u.id = a.created_by
     LEFT JOIN announcement_reads ar
       ON ar.announcement_id = a.id AND ar.user_id = $1::uuid
     WHERE a.id = $2::uuid
       AND ${buildAnnouncementVisibilitySql('a', '$1')}`,
    [viewerId, announcementId]
  )
  if (res.rows.length === 0) {
    throw new AnnouncementServiceError(404, 'Announcement not found')
  }
  const r = res.rows[0]
  return {
    id: r.id,
    title: r.title,
    body: r.body,
    category: r.category,
    is_pinned: Boolean(r.is_pinned),
    is_important: Boolean(r.is_important),
    audience_type: r.audience_type,
    publish_at: new Date(r.publish_at).toISOString(),
    created_by: r.created_by,
    creator_name: r.creator_name ?? 'Unknown',
    is_read: Boolean(r.is_read)
  }
}

export async function markAnnouncementRead(
  viewerId: string,
  announcementId: string
): Promise<{ read: true }> {
  const pool = requirePgPool()
  const visRes = await pool.query<{ id: string }>(
    `SELECT a.id
     FROM announcements a
     WHERE a.id = $2::uuid
       AND ${buildAnnouncementVisibilitySql('a', '$1')}`,
    [viewerId, announcementId]
  )
  if (visRes.rows.length === 0) {
    throw new AnnouncementServiceError(404, 'Announcement not found')
  }
  await pool.query(
    `INSERT INTO announcement_reads (announcement_id, user_id)
     VALUES ($1::uuid, $2::uuid)
     ON CONFLICT (announcement_id, user_id) DO NOTHING`,
    [announcementId, viewerId]
  )
  return { read: true }
}

export async function markAllAnnouncementsRead(viewerId: string): Promise<{ marked_count: number }> {
  const pool = requirePgPool()
  const res = await pool.query<{ announcement_id: string }>(
    `INSERT INTO announcement_reads (announcement_id, user_id)
     SELECT a.id, $1::uuid
     FROM announcements a
     LEFT JOIN announcement_reads ar
       ON ar.announcement_id = a.id AND ar.user_id = $1::uuid
     WHERE ${buildAnnouncementVisibilitySql('a', '$1')}
       AND ar.read_at IS NULL
     ON CONFLICT (announcement_id, user_id) DO NOTHING
     RETURNING announcement_id`,
    [viewerId]
  )
  return { marked_count: res.rows.length }
}

export async function listManagedAnnouncements(input: {
  actorId: string
  actorRole: UserRole
  page: number
  pageSize: number
  scope?: 'mine' | 'all'
}): Promise<{
  items: ManageAnnouncementItem[]
  total: number
  page: number
  pageSize: number
}> {
  const pool = requirePgPool()
  const effectiveScope =
    input.actorRole === 'super_admin' ? (input.scope ?? 'all') : 'mine'

  const params: unknown[] = []
  const conditions: string[] = []
  if (effectiveScope === 'mine') {
    params.push(input.actorId)
    conditions.push(`a.created_by = $${params.length}::uuid`)
  }
  const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''

  const countRes = await pool.query<{ cnt: string }>(
    `SELECT COUNT(*)::text AS cnt FROM announcements a ${whereSql}`,
    params
  )
  const total = Number(countRes.rows[0]?.cnt ?? 0)

  const offset = (input.page - 1) * input.pageSize
  const listParams = [...params, input.pageSize, offset]

  const res = await pool.query<{
    id: string
    title: string
    category: AnnouncementCategory
    is_pinned: boolean
    is_important: boolean
    audience_type: AnnouncementAudienceType
    publish_at: Date | string
    is_published: boolean
    created_by: string | null
    creator_name: string | null
    creator_role: UserRole | null
    created_at: Date | string
    updated_at: Date | string
    audience_size: string
    read_count: string
  }>(
    `SELECT
       a.id, a.title, a.category, a.is_pinned, a.is_important, a.audience_type,
       a.publish_at, (a.publish_at <= now()) AS is_published,
       a.created_by,
       COALESCE(cu.name, 'Unknown') AS creator_name,
       cu.role AS creator_role,
       a.created_at, a.updated_at,
       (
         CASE
           WHEN a.audience_type = 'everyone' THEN (
             SELECT COUNT(*) FROM users u WHERE u.is_active = true
           )
           WHEN a.audience_type = 'my_team' THEN (
             SELECT COUNT(*) FROM users u WHERE u.is_active = true AND u.admin_id = a.created_by
           )
           ELSE (
             SELECT COUNT(*)
             FROM announcement_audience_users aau
             INNER JOIN users u ON u.id = aau.user_id
             WHERE aau.announcement_id = a.id AND u.is_active = true
           )
         END
       )::text AS audience_size,
       (
         SELECT COUNT(*)
         FROM announcement_reads ar
         INNER JOIN users u ON u.id = ar.user_id AND u.is_active = true
         WHERE ar.announcement_id = a.id
           AND (
             a.audience_type = 'everyone'
             OR (a.audience_type = 'my_team' AND u.admin_id = a.created_by)
             OR (
               a.audience_type = 'selected'
               AND EXISTS (
                 SELECT 1 FROM announcement_audience_users aau
                 WHERE aau.announcement_id = a.id AND aau.user_id = u.id
               )
             )
           )
       )::text AS read_count
     FROM announcements a
     LEFT JOIN users cu ON cu.id = a.created_by
     ${whereSql}
     ORDER BY a.is_pinned DESC, a.publish_at DESC, a.id DESC
     LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
    listParams
  )

  return {
    items: res.rows.map((r) => ({
      id: r.id,
      title: r.title,
      category: r.category,
      is_pinned: Boolean(r.is_pinned),
      is_important: Boolean(r.is_important),
      audience_type: r.audience_type,
      audience_label: AUDIENCE_LABELS[r.audience_type],
      audience_size: Number(r.audience_size ?? 0),
      read_count: Number(r.read_count ?? 0),
      status: r.is_published ? 'published' : 'scheduled',
      publish_at: new Date(r.publish_at).toISOString(),
      created_by: r.created_by,
      creator_name: r.creator_name ?? 'Unknown',
      creator_role: r.creator_role ?? null,
      created_at: new Date(r.created_at).toISOString(),
      updated_at: new Date(r.updated_at).toISOString()
    })),
    total,
    page: input.page,
    pageSize: input.pageSize
  }
}

export async function getManagedAnnouncementById(input: {
  actorId: string
  actorRole: UserRole
  announcementId: string
}): Promise<ManageAnnouncementDetail> {
  const pool = requirePgPool()
  const res = await pool.query<{
    id: string
    title: string
    body: string
    category: AnnouncementCategory
    is_pinned: boolean
    is_important: boolean
    audience_type: AnnouncementAudienceType
    publish_at: Date | string
    is_published: boolean
    created_by: string | null
    creator_name: string | null
    creator_role: UserRole | null
    created_at: Date | string
    updated_at: Date | string
    audience_size: string
    read_count: string
  }>(
    `SELECT
       a.id, a.title, a.body, a.category, a.is_pinned, a.is_important, a.audience_type,
       a.publish_at, (a.publish_at <= now()) AS is_published,
       a.created_by,
       COALESCE(cu.name, 'Unknown') AS creator_name,
       cu.role AS creator_role,
       a.created_at, a.updated_at,
       (
         CASE
           WHEN a.audience_type = 'everyone' THEN (
             SELECT COUNT(*) FROM users u WHERE u.is_active = true
           )
           WHEN a.audience_type = 'my_team' THEN (
             SELECT COUNT(*) FROM users u WHERE u.is_active = true AND u.admin_id = a.created_by
           )
           ELSE (
             SELECT COUNT(*)
             FROM announcement_audience_users aau
             INNER JOIN users u ON u.id = aau.user_id
             WHERE aau.announcement_id = a.id AND u.is_active = true
           )
         END
       )::text AS audience_size,
       (
         SELECT COUNT(*)
         FROM announcement_reads ar
         INNER JOIN users u ON u.id = ar.user_id AND u.is_active = true
         WHERE ar.announcement_id = a.id
       )::text AS read_count
     FROM announcements a
     LEFT JOIN users cu ON cu.id = a.created_by
     WHERE a.id = $1::uuid`,
    [input.announcementId]
  )
  if (res.rows.length === 0) {
    throw new AnnouncementServiceError(404, 'Announcement not found')
  }
  const r = res.rows[0]
  if (input.actorRole !== 'super_admin' && r.created_by !== input.actorId) {
    throw new AnnouncementServiceError(403, 'Forbidden: you can only manage your own announcements')
  }

  let selectedUserIds: string[] = []
  if (r.audience_type === 'selected') {
    const selRes = await pool.query<{ user_id: string }>(
      `SELECT user_id FROM announcement_audience_users WHERE announcement_id = $1::uuid`,
      [r.id]
    )
    selectedUserIds = selRes.rows.map((x) => x.user_id)
  }

  return {
    id: r.id,
    title: r.title,
    body: r.body,
    category: r.category,
    is_pinned: Boolean(r.is_pinned),
    is_important: Boolean(r.is_important),
    audience_type: r.audience_type,
    audience_label: AUDIENCE_LABELS[r.audience_type],
    audience_size: Number(r.audience_size ?? 0),
    read_count: Number(r.read_count ?? 0),
    status: r.is_published ? 'published' : 'scheduled',
    publish_at: new Date(r.publish_at).toISOString(),
    created_by: r.created_by,
    creator_name: r.creator_name ?? 'Unknown',
    creator_role: r.creator_role ?? null,
    created_at: new Date(r.created_at).toISOString(),
    updated_at: new Date(r.updated_at).toISOString(),
    selected_user_ids: selectedUserIds
  }
}

export async function createAnnouncement(input: {
  actorId: string
  actorRole: UserRole
  title: string
  body: string
  category: AnnouncementCategory
  is_pinned: boolean
  is_important: boolean
  audience_type: AnnouncementAudienceType
  selected_user_ids?: string[]
  publish_at?: string | null
}): Promise<{ announcement: ManageAnnouncementDetail }> {
  const pool = requirePgPool()
  assertAudienceAllowedForRole(input.actorRole, input.audience_type)

  const client = await pool.connect()
  let createdId = ''
  let notificationsToEmit: NotificationRow[] = []

  try {
    await client.query('BEGIN')

    let uniqueSelectedIds: string[] = []
    if (input.audience_type === 'selected') {
      uniqueSelectedIds = await validateSelectedUsersActive(client, input.selected_user_ids ?? [])
    }

    if (input.publish_at) {
      const clockRes = await client.query<{ too_old: boolean; too_far: boolean }>(
        `SELECT
           ($1::timestamptz < now() - interval '1 minute') AS too_old,
           ($1::timestamptz > now() + interval '366 days') AS too_far`,
        [input.publish_at]
      )
      if (clockRes.rows[0]?.too_old) {
        throw new AnnouncementServiceError(400, 'publish_at cannot be in the past')
      }
      if (clockRes.rows[0]?.too_far) {
        throw new AnnouncementServiceError(400, 'publish_at cannot be more than 1 year in the future')
      }
    }

    const insRes = await client.query<{
      id: string
      title: string
      category: AnnouncementCategory
      is_important: boolean
      audience_type: AnnouncementAudienceType
      created_by: string | null
      is_due: boolean
    }>(
      `INSERT INTO announcements (
         title, body, category, is_pinned, is_important, audience_type, publish_at, created_by, updated_by
       ) VALUES (
         $1, $2, $3, $4, $5, $6, COALESCE($7::timestamptz, now()), $8::uuid, $8::uuid
       )
       RETURNING id, title, category, is_important, audience_type, created_by, (publish_at <= now()) AS is_due`,
      [
        input.title,
        input.body,
        input.category,
        input.is_pinned,
        input.is_important,
        input.audience_type,
        input.publish_at ?? null,
        input.actorId
      ]
    )
    const row = insRes.rows[0]
    createdId = row.id

    if (input.audience_type === 'selected' && uniqueSelectedIds.length > 0) {
      await client.query(
        `INSERT INTO announcement_audience_users (announcement_id, user_id)
         SELECT $1::uuid, x FROM unnest($2::uuid[]) AS x`,
        [createdId, uniqueSelectedIds]
      )
    }

    if (row.is_important && row.is_due) {
      const claimRes = await client.query<{ id: string }>(
        `UPDATE announcements
         SET notified_at = now()
         WHERE id = $1::uuid AND notified_at IS NULL
         RETURNING id`,
        [createdId]
      )
      if (claimRes.rows.length > 0) {
        notificationsToEmit = await insertAnnouncementNotificationsInTx(client, {
          id: row.id,
          title: row.title,
          category: row.category,
          audience_type: row.audience_type,
          created_by: row.created_by
        })
      }
    }

    await recordAuditLog({
      actorId: input.actorId,
      action: 'announcement.create',
      targetType: 'announcement',
      targetId: createdId,
      metadata: {
        category: input.category,
        audience_type: input.audience_type,
        actor_role: input.actorRole,
        is_pinned: input.is_pinned,
        is_important: input.is_important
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

  await emitAfterCommit(notificationsToEmit)
  return {
    announcement: await getManagedAnnouncementById({
      actorId: input.actorId,
      actorRole: input.actorRole,
      announcementId: createdId
    })
  }
}

export async function updateAnnouncement(input: {
  actorId: string
  actorRole: UserRole
  announcementId: string
  title?: string
  body?: string
  category?: AnnouncementCategory
  is_pinned?: boolean
  is_important?: boolean
  audience_type?: AnnouncementAudienceType
  selected_user_ids?: string[]
  publish_at?: string | null
}): Promise<{ announcement: ManageAnnouncementDetail }> {
  const pool = requirePgPool()
  const client = await pool.connect()

  try {
    await client.query('BEGIN')

    const lockRes = await client.query<{
      id: string
      title: string
      body: string
      category: AnnouncementCategory
      is_pinned: boolean
      is_important: boolean
      audience_type: AnnouncementAudienceType
      publish_at: Date | string
      is_published: boolean
      created_by: string | null
    }>(
      `SELECT
         id, title, body, category, is_pinned, is_important, audience_type,
         publish_at, (publish_at <= now()) AS is_published, created_by
       FROM announcements
       WHERE id = $1::uuid
       FOR UPDATE`,
      [input.announcementId]
    )
    if (lockRes.rows.length === 0) {
      throw new AnnouncementServiceError(404, 'Announcement not found')
    }
    const existing = lockRes.rows[0]

    if (input.actorRole !== 'super_admin' && existing.created_by !== input.actorId) {
      throw new AnnouncementServiceError(403, 'Forbidden: you can only edit your own announcements')
    }

    const nextAudienceType = input.audience_type ?? existing.audience_type
    if (input.audience_type !== undefined) {
      assertAudienceAllowedForRole(input.actorRole, input.audience_type)
    }

    let uniqueSelectedIds: string[] | null = null
    if (nextAudienceType === 'selected') {
      if (input.selected_user_ids !== undefined) {
        uniqueSelectedIds = await validateSelectedUsersActive(client, input.selected_user_ids)
      } else if (existing.audience_type !== 'selected') {
        throw new AnnouncementServiceError(400, 'selected_user_ids is required when audience_type is selected')
      }
    }

    let nextPublishAtSqlParam: string | null | undefined = undefined
    if (input.publish_at !== undefined) {
      if (existing.is_published) {
        if (input.publish_at === null) {
          throw new AnnouncementServiceError(400, 'Cannot change publish_at after announcement is published')
        }
        const diffRes = await client.query<{ differs: boolean }>(
          `SELECT ($1::timestamptz IS DISTINCT FROM $2::timestamptz) AS differs`,
          [input.publish_at, existing.publish_at]
        )
        if (diffRes.rows[0]?.differs) {
          throw new AnnouncementServiceError(400, 'Cannot change publish_at after announcement is published')
        }
      } else if (input.publish_at !== null) {
        const clockRes = await client.query<{ too_old: boolean; too_far: boolean }>(
          `SELECT
             ($1::timestamptz < now() - interval '1 minute') AS too_old,
             ($1::timestamptz > now() + interval '366 days') AS too_far`,
          [input.publish_at]
        )
        if (clockRes.rows[0]?.too_old) {
          throw new AnnouncementServiceError(400, 'publish_at cannot be in the past')
        }
        if (clockRes.rows[0]?.too_far) {
          throw new AnnouncementServiceError(400, 'publish_at cannot be more than 1 year in the future')
        }
        nextPublishAtSqlParam = input.publish_at
      } else {
        // Switching scheduled -> publish now
        nextPublishAtSqlParam = null
      }
    }

    const nextCategory = input.category ?? existing.category
    await client.query(
      `UPDATE announcements
       SET title = $2,
           body = $3,
           category = $4,
           is_pinned = $5,
           is_important = $6,
           audience_type = $7,
           publish_at = CASE
             WHEN $8::boolean = false THEN publish_at
             ELSE COALESCE($9::timestamptz, now())
           END,
           updated_by = $10::uuid,
           updated_at = now()
       WHERE id = $1::uuid`,
      [
        existing.id,
        input.title ?? existing.title,
        input.body ?? existing.body,
        nextCategory,
        input.is_pinned ?? existing.is_pinned,
        input.is_important ?? existing.is_important,
        nextAudienceType,
        input.publish_at !== undefined && !existing.is_published,
        nextPublishAtSqlParam ?? null,
        input.actorId
      ]
    )

    if (nextAudienceType !== 'selected') {
      await client.query(`DELETE FROM announcement_audience_users WHERE announcement_id = $1::uuid`, [
        existing.id
      ])
    } else if (uniqueSelectedIds !== null) {
      await client.query(`DELETE FROM announcement_audience_users WHERE announcement_id = $1::uuid`, [
        existing.id
      ])
      if (uniqueSelectedIds.length > 0) {
        await client.query(
          `INSERT INTO announcement_audience_users (announcement_id, user_id)
           SELECT $1::uuid, x FROM unnest($2::uuid[]) AS x`,
          [existing.id, uniqueSelectedIds]
        )
      }
    }

    await recordAuditLog({
      actorId: input.actorId,
      action: 'announcement.update',
      targetType: 'announcement',
      targetId: existing.id,
      metadata: {
        category: nextCategory,
        audience_type: nextAudienceType,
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

  return {
    announcement: await getManagedAnnouncementById({
      actorId: input.actorId,
      actorRole: input.actorRole,
      announcementId: input.announcementId
    })
  }
}

export async function deleteAnnouncement(input: {
  actorId: string
  actorRole: UserRole
  announcementId: string
}): Promise<{ deleted: true }> {
  const pool = requirePgPool()
  const client = await pool.connect()

  try {
    await client.query('BEGIN')
    const lockRes = await client.query<{
      id: string
      created_by: string | null
      category: AnnouncementCategory
    }>(
      `SELECT id, created_by, category FROM announcements WHERE id = $1::uuid FOR UPDATE`,
      [input.announcementId]
    )
    if (lockRes.rows.length === 0) {
      throw new AnnouncementServiceError(404, 'Announcement not found')
    }
    const existing = lockRes.rows[0]
    if (input.actorRole !== 'super_admin' && existing.created_by !== input.actorId) {
      throw new AnnouncementServiceError(403, 'Forbidden: you can only delete your own announcements')
    }

    await client.query(`DELETE FROM announcements WHERE id = $1::uuid`, [existing.id])

    await recordAuditLog({
      actorId: input.actorId,
      action: 'announcement.delete',
      targetType: 'announcement',
      targetId: existing.id,
      metadata: {
        category: existing.category,
        actor_role: input.actorRole
      },
      client
    })

    await client.query('COMMIT')
    return { deleted: true }
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    throw err
  } finally {
    client.release()
  }
}

let isDeliveringDue = false

export async function deliverDueAnnouncements(): Promise<{
  delivered_announcements: number
  notifications_created: number
}> {
  const pool = getPool()
  if (!pool || isDeliveringDue) {
    return { delivered_announcements: 0, notifications_created: 0 }
  }
  isDeliveringDue = true

  const client = await pool.connect()
  const allNotifications: NotificationRow[] = []
  let deliveredCount = 0

  try {
    await client.query('BEGIN')
    const dueRes = await client.query<{
      id: string
      title: string
      category: AnnouncementCategory
      audience_type: AnnouncementAudienceType
      created_by: string | null
    }>(
      `SELECT id, title, category, audience_type, created_by
       FROM announcements
       WHERE is_important = true
         AND notified_at IS NULL
         AND publish_at <= now()
       ORDER BY publish_at ASC
       FOR UPDATE SKIP LOCKED`
    )

    for (const row of dueRes.rows) {
      await client.query(`UPDATE announcements SET notified_at = now() WHERE id = $1::uuid`, [
        row.id
      ])
      const rows = await insertAnnouncementNotificationsInTx(client, row)
      allNotifications.push(...rows)
      deliveredCount += 1
    }

    await client.query('COMMIT')
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    logError('announcements', 'deliverDueAnnouncements failed', err)
    return { delivered_announcements: 0, notifications_created: 0 }
  } finally {
    client.release()
    isDeliveringDue = false
  }

  if (allNotifications.length > 0) {
    await emitAfterCommit(allNotifications)
  }
  if (deliveredCount > 0) {
    logInfo('announcements', `Delivered ${deliveredCount} due announcement(s)`)
  }
  return {
    delivered_announcements: deliveredCount,
    notifications_created: allNotifications.length
  }
}

export function startAnnouncementScheduler(intervalMs = 60_000): () => void {
  const runSafe = (): void => {
    void deliverDueAnnouncements().catch((err) => {
      logError('announcements', 'Announcement scheduler tick failed', err)
    })
  }
  runSafe()
  const timer = setInterval(runSafe, intervalMs)
  timer.unref?.()
  return () => {
    clearInterval(timer)
  }
}
