// server/src/services/announcementService.ts
// Slimmed Company Announcements: title, message, up to 3 file attachments, immediate org-wide visibility,
// unread tracking, and immediate notification to all active users except creator.

import crypto from 'node:crypto'
import type pg from 'pg'
import {
  getAnnouncementAttachmentMaxCount,
  getAnnouncementSignedUrlTtlSeconds
} from '../config.js'
import { getPool } from '../db.js'
import type { AnnouncementAudienceType, UserRole } from '../types.js'
import { logError } from '../utils/logger.js'
import {
  AnnouncementAttachmentError,
  type ValidatedAttachmentFile,
  buildAnnouncementStoragePath,
  getAnnouncementStorage,
  validateAnnouncementAttachment
} from './announcementStorage.js'
import { recordAuditLog } from './auditService.js'
import {
  NotificationServiceError,
  type NotificationRow,
  createNotifications,
  emitAfterCommit,
  resolveSendRecipients
} from './notificationService.js'
import { escapeLikePattern } from './scopeService.js'

export class AnnouncementServiceError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
    this.name = 'AnnouncementServiceError'
  }
}

export interface AttachmentUploadInput {
  buffer: Buffer
  originalname: string
}

export interface AnnouncementAttachmentItem {
  id: string
  file_name: string
  content_type: string
  size_bytes: number
  position: number
  created_at: string
}

export interface VisibleAnnouncementListItem {
  id: string
  title: string
  body: string
  created_by: string | null
  creator_name: string
  created_at: string
  updated_at: string
  is_read: boolean
  attachments: AnnouncementAttachmentItem[]
}

export interface DashboardAnnouncementItem {
  id: string
  title: string
  created_at: string
  is_read: boolean
}

export interface ManageAnnouncementItem {
  id: string
  title: string
  audience_type: AnnouncementAudienceType
  audience_label: string
  read_count: number
  attachment_count: number
  created_by: string | null
  creator_name: string
  creator_role: UserRole | null
  created_at: string
  updated_at: string
}

const AUDIENCE_LABELS: Record<AnnouncementAudienceType, string> = {
  all: 'Everyone',
  my_team: 'My team',
  users: 'Selected users'
}

export interface ManageAnnouncementDetail extends ManageAnnouncementItem {
  body: string
  attachments: AnnouncementAttachmentItem[]
}

function requirePgPool(): pg.Pool {
  const pool = getPool()
  if (!pool) {
    throw new AnnouncementServiceError(503, 'Announcements require PostgreSQL')
  }
  return pool
}

/**
 * Visibility predicate: active user sees 'all', creator's active team sees 'my_team',
 * and listed active users see 'users'. Shared across list, detail, unread-count, dashboard,
 * mark-read, read-all, and attachment signed URLs.
 */
export function buildAnnouncementVisibilitySql(
  viewerParamRef: string,
  announcementAlias = 'a'
): string {
  return `(
    EXISTS (
      SELECT 1 FROM users vr
      WHERE vr.id = ${viewerParamRef}::uuid
        AND vr.is_active = true
    )
    AND (
      ${announcementAlias}.audience_type = 'all'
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
        ${announcementAlias}.audience_type = 'users'
        AND EXISTS (
          SELECT 1 FROM announcement_audience_users aau
          WHERE aau.announcement_id = ${announcementAlias}.id
            AND aau.user_id = ${viewerParamRef}::uuid
        )
      )
    )
  )`
}

async function loadAttachmentsMap(
  queryable: pg.Pool | pg.PoolClient,
  announcementIds: string[]
): Promise<Map<string, AnnouncementAttachmentItem[]>> {
  const map = new Map<string, AnnouncementAttachmentItem[]>()
  if (announcementIds.length === 0) return map

  const res = await queryable.query<
    AnnouncementAttachmentItem & { announcement_id: string }
  >(
    `SELECT id, announcement_id, file_name, content_type, size_bytes, position,
            created_at::text AS created_at
     FROM announcement_attachments
     WHERE announcement_id = ANY($1::uuid[])
     ORDER BY position ASC, created_at ASC, id ASC`,
    [announcementIds]
  )
  for (const row of res.rows) {
    const list = map.get(row.announcement_id) ?? []
    list.push({
      id: row.id,
      file_name: row.file_name,
      content_type: row.content_type,
      size_bytes: Number(row.size_bytes),
      position: Number(row.position),
      created_at: row.created_at
    })
    map.set(row.announcement_id, list)
  }
  return map
}

function validateNewFiles(files: AttachmentUploadInput[] | undefined): ValidatedAttachmentFile[] {
  const list = files ?? []
  const maxCount = getAnnouncementAttachmentMaxCount()
  if (list.length > maxCount) {
    throw new AnnouncementServiceError(400, `Maximum ${maxCount} attachments allowed per announcement`)
  }
  try {
    return list.map((f) => validateAnnouncementAttachment(f.buffer, f.originalname))
  } catch (err) {
    if (err instanceof AnnouncementAttachmentError) {
      throw new AnnouncementServiceError(err.status, err.message)
    }
    throw err
  }
}

async function uploadValidatedFiles(
  announcementId: string,
  files: ValidatedAttachmentFile[]
): Promise<Array<{ id: string; storagePath: string; file: ValidatedAttachmentFile }>> {
  const storage = getAnnouncementStorage()
  const uploaded: Array<{ id: string; storagePath: string; file: ValidatedAttachmentFile }> = []
  try {
    for (const file of files) {
      const attachmentId = crypto.randomUUID()
      const storagePath = buildAnnouncementStoragePath(announcementId, attachmentId, file.ext)
      await storage.upload(storagePath, file.buffer, file.contentType)
      uploaded.push({ id: attachmentId, storagePath, file })
    }
    return uploaded
  } catch (err) {
    await Promise.all(
      uploaded.map((item) =>
        storage.delete(item.storagePath).catch((delErr) => {
          logError('announcements', 'Failed to roll back uploaded attachment', delErr)
        })
      )
    )
    throw err
  }
}

async function deleteStoragePathsBestEffort(paths: string[]): Promise<void> {
  if (paths.length === 0) return
  const storage = getAnnouncementStorage()
  await Promise.all(
    paths.map((p) =>
      storage.delete(p).catch((err) => {
        logError('announcements', 'Failed to delete attachment from storage', err)
      })
    )
  )
}

export async function listVisibleAnnouncements(input: {
  viewerId: string
  page: number
  pageSize: number
  unreadOnly?: boolean
  search?: string
}): Promise<{
  items: VisibleAnnouncementListItem[]
  total: number
  page: number
  pageSize: number
}> {
  const pool = requirePgPool()
  const offset = (input.page - 1) * input.pageSize
  const vis = buildAnnouncementVisibilitySql('$1')
  const cleanSearch = input.search?.trim() ? input.search.trim().slice(0, 100) : ''
  const searchPattern = cleanSearch
    ? `%${escapeLikePattern(cleanSearch.toLowerCase())}%`
    : null

  const whereUnread = input.unreadOnly
    ? 'AND NOT EXISTS (SELECT 1 FROM announcement_reads r WHERE r.announcement_id = a.id AND r.user_id = $1::uuid)'
    : ''
  const whereSearch = `AND ($2::text IS NULL OR LOWER(a.title) LIKE $2 ESCAPE '\\' OR LOWER(a.body) LIKE $2 ESCAPE '\\')`

  const countRes = await pool.query<{ total: number }>(
    `SELECT COUNT(*)::int AS total
     FROM announcements a
     WHERE ${vis}
       ${whereUnread}
       ${whereSearch}`,
    [input.viewerId, searchPattern]
  )
  const total = Number(countRes.rows[0]?.total ?? 0)

  const res = await pool.query<Omit<VisibleAnnouncementListItem, 'attachments'>>(
    `SELECT
       a.id,
       a.title,
       a.body,
       a.created_by,
       COALESCE(u.name, 'System') AS creator_name,
       a.created_at::text AS created_at,
       a.updated_at::text AS updated_at,
       EXISTS (
         SELECT 1 FROM announcement_reads r
         WHERE r.announcement_id = a.id AND r.user_id = $1::uuid
       ) AS is_read
     FROM announcements a
     LEFT JOIN users u ON u.id = a.created_by
     WHERE ${vis}
       ${whereUnread}
       ${whereSearch}
     ORDER BY a.created_at DESC, a.id DESC
     LIMIT $3 OFFSET $4`,
    [input.viewerId, searchPattern, input.pageSize, offset]
  )

  const attachmentsMap = await loadAttachmentsMap(
    pool,
    res.rows.map((r) => r.id)
  )

  return {
    items: res.rows.map((row) => ({
      ...row,
      attachments: attachmentsMap.get(row.id) ?? []
    })),
    total,
    page: input.page,
    pageSize: input.pageSize
  }
}

export async function getAnnouncementUnreadCount(
  viewerId: string
): Promise<{ unread_count: number }> {
  const pool = requirePgPool()
  const vis = buildAnnouncementVisibilitySql('$1')
  const res = await pool.query<{ unread_count: number }>(
    `SELECT COUNT(*)::int AS unread_count
     FROM announcements a
     WHERE ${vis}
       AND NOT EXISTS (
         SELECT 1 FROM announcement_reads r
         WHERE r.announcement_id = a.id AND r.user_id = $1::uuid
       )`,
    [viewerId]
  )
  return { unread_count: Number(res.rows[0]?.unread_count ?? 0) }
}

export async function getAnnouncementDashboard(
  viewerId: string
): Promise<{ items: DashboardAnnouncementItem[] }> {
  const pool = requirePgPool()
  const vis = buildAnnouncementVisibilitySql('$1')
  const res = await pool.query<DashboardAnnouncementItem>(
    `SELECT
       a.id,
       a.title,
       a.created_at::text AS created_at,
       EXISTS (
         SELECT 1 FROM announcement_reads r
         WHERE r.announcement_id = a.id AND r.user_id = $1::uuid
       ) AS is_read
     FROM announcements a
     WHERE ${vis}
     ORDER BY a.created_at DESC, a.id DESC
     LIMIT 5`,
    [viewerId]
  )
  return { items: res.rows }
}

export async function getVisibleAnnouncementById(input: {
  viewerId: string
  announcementId: string
}): Promise<VisibleAnnouncementListItem> {
  const pool = requirePgPool()
  const vis = buildAnnouncementVisibilitySql('$1')
  const res = await pool.query<Omit<VisibleAnnouncementListItem, 'attachments'>>(
    `SELECT
       a.id,
       a.title,
       a.body,
       a.created_by,
       COALESCE(u.name, 'System') AS creator_name,
       a.created_at::text AS created_at,
       a.updated_at::text AS updated_at,
       EXISTS (
         SELECT 1 FROM announcement_reads r
         WHERE r.announcement_id = a.id AND r.user_id = $1::uuid
       ) AS is_read
     FROM announcements a
     LEFT JOIN users u ON u.id = a.created_by
     WHERE a.id = $2::uuid
       AND ${vis}`,
    [input.viewerId, input.announcementId]
  )
  if (res.rows.length === 0) {
    throw new AnnouncementServiceError(404, 'Announcement not found')
  }
  const attachmentsMap = await loadAttachmentsMap(pool, [input.announcementId])
  return {
    ...res.rows[0],
    attachments: attachmentsMap.get(input.announcementId) ?? []
  }
}

export async function markAnnouncementRead(input: {
  viewerId: string
  announcementId: string
}): Promise<{ read: true }> {
  const pool = requirePgPool()
  const vis = buildAnnouncementVisibilitySql('$1')
  const res = await pool.query(
    `INSERT INTO announcement_reads (announcement_id, user_id)
     SELECT a.id, $1::uuid
     FROM announcements a
     WHERE a.id = $2::uuid
       AND ${vis}
     ON CONFLICT (announcement_id, user_id) DO NOTHING
     RETURNING announcement_id`,
    [input.viewerId, input.announcementId]
  )
  if (res.rows.length === 0) {
    // Either already read or not visible/existing
    const existsRes = await pool.query(
      `SELECT 1 FROM announcements a WHERE a.id = $2::uuid AND ${vis}`,
      [input.viewerId, input.announcementId]
    )
    if (existsRes.rows.length === 0) {
      throw new AnnouncementServiceError(404, 'Announcement not found')
    }
  }
  return { read: true }
}

export async function markAllAnnouncementsRead(
  viewerId: string
): Promise<{ marked_count: number }> {
  const pool = requirePgPool()
  const vis = buildAnnouncementVisibilitySql('$1')
  const res = await pool.query(
    `INSERT INTO announcement_reads (announcement_id, user_id)
     SELECT a.id, $1::uuid
     FROM announcements a
     WHERE ${vis}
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
  if (input.actorRole !== 'admin' && input.actorRole !== 'super_admin') {
    throw new AnnouncementServiceError(403, 'Forbidden')
  }
  const pool = requirePgPool()
  const offset = (input.page - 1) * input.pageSize
  const effectiveMine = input.actorRole === 'admin' || input.scope === 'mine'
  const whereClause = effectiveMine ? 'WHERE a.created_by = $1::uuid' : ''
  const countParams: unknown[] = effectiveMine ? [input.actorId] : []

  const countRes = await pool.query<{ total: number }>(
    `SELECT COUNT(*)::int AS total FROM announcements a ${whereClause}`,
    countParams
  )
  const total = Number(countRes.rows[0]?.total ?? 0)

  const listParams: unknown[] = effectiveMine
    ? [input.actorId, input.pageSize, offset]
    : [input.pageSize, offset]
  const limitOffsetSql = effectiveMine ? 'LIMIT $2 OFFSET $3' : 'LIMIT $1 OFFSET $2'

  const res = await pool.query<Omit<ManageAnnouncementItem, 'audience_label'>>(
    `SELECT
       a.id,
       a.title,
       a.audience_type,
       (SELECT COUNT(*)::int FROM announcement_reads r WHERE r.announcement_id = a.id) AS read_count,
       (SELECT COUNT(*)::int FROM announcement_attachments att WHERE att.announcement_id = a.id) AS attachment_count,
       a.created_by,
       COALESCE(u.name, 'System') AS creator_name,
       u.role AS creator_role,
       a.created_at::text AS created_at,
       a.updated_at::text AS updated_at
     FROM announcements a
     LEFT JOIN users u ON u.id = a.created_by
     ${whereClause}
     ORDER BY a.created_at DESC, a.id DESC
     ${limitOffsetSql}`,
    listParams
  )

  return {
    items: res.rows.map((r) => ({
      ...r,
      audience_label: AUDIENCE_LABELS[r.audience_type] ?? r.audience_type,
      read_count: Number(r.read_count ?? 0),
      attachment_count: Number(r.attachment_count ?? 0)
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
  if (input.actorRole !== 'admin' && input.actorRole !== 'super_admin') {
    throw new AnnouncementServiceError(403, 'Forbidden')
  }
  const pool = requirePgPool()
  const res = await pool.query<Omit<ManageAnnouncementDetail, 'attachments' | 'audience_label'>>(
    `SELECT
       a.id,
       a.title,
       a.body,
       a.audience_type,
       (SELECT COUNT(*)::int FROM announcement_reads r WHERE r.announcement_id = a.id) AS read_count,
       (SELECT COUNT(*)::int FROM announcement_attachments att WHERE att.announcement_id = a.id) AS attachment_count,
       a.created_by,
       COALESCE(u.name, 'System') AS creator_name,
       u.role AS creator_role,
       a.created_at::text AS created_at,
       a.updated_at::text AS updated_at
     FROM announcements a
     LEFT JOIN users u ON u.id = a.created_by
     WHERE a.id = $1::uuid`,
    [input.announcementId]
  )
  if (res.rows.length === 0) {
    throw new AnnouncementServiceError(404, 'Announcement not found')
  }
  const row = res.rows[0]
  if (input.actorRole === 'admin' && row.created_by !== input.actorId) {
    throw new AnnouncementServiceError(403, 'Forbidden')
  }
  const attachmentsMap = await loadAttachmentsMap(pool, [input.announcementId])
  return {
    ...row,
    audience_label: AUDIENCE_LABELS[row.audience_type] ?? row.audience_type,
    read_count: Number(row.read_count ?? 0),
    attachment_count: Number(row.attachment_count ?? 0),
    attachments: attachmentsMap.get(input.announcementId) ?? []
  }
}

export async function createAnnouncement(input: {
  actorId: string
  actorRole: UserRole
  title: string
  body: string
  audience_type?: AnnouncementAudienceType
  selected_user_ids?: string[]
  files?: AttachmentUploadInput[]
}): Promise<{ announcement: ManageAnnouncementDetail }> {
  if (input.actorRole !== 'admin' && input.actorRole !== 'super_admin') {
    throw new AnnouncementServiceError(403, 'Forbidden')
  }
  const audienceType: AnnouncementAudienceType = input.audience_type ?? 'all'
  if (audienceType === 'my_team' && input.actorRole !== 'admin') {
    throw new AnnouncementServiceError(400, 'my_team audience is only available for admins')
  }
  if (
    audienceType === 'users' &&
    (!input.selected_user_ids || input.selected_user_ids.length === 0)
  ) {
    throw new AnnouncementServiceError(400, 'selected_user_ids is required when audience_type is users')
  }

  const cleanTitle = input.title.trim().slice(0, 150)
  const cleanBody = input.body.trim().slice(0, 5000)
  if (!cleanTitle || !cleanBody) {
    throw new AnnouncementServiceError(400, 'Title and body are required')
  }

  const validatedFiles = validateNewFiles(input.files)
  const announcementId = crypto.randomUUID()
  const uploaded = await uploadValidatedFiles(announcementId, validatedFiles)

  const pool = requirePgPool()
  const client = await pool.connect()
  let createdNotifications: NotificationRow[] = []

  try {
    await client.query('BEGIN')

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
        throw new AnnouncementServiceError(err.status, err.message)
      }
      throw err
    }

    if (audienceType === 'users' && resolved.recipientIds.length === 0) {
      throw new AnnouncementServiceError(400, 'Select at least one active recipient')
    }

    await client.query(
      `INSERT INTO announcements (id, title, body, audience_type, created_by, updated_by)
       VALUES ($1::uuid, $2, $3, $4, $5::uuid, $5::uuid)`,
      [announcementId, cleanTitle, cleanBody, audienceType, input.actorId]
    )

    if (audienceType === 'users') {
      await client.query(
        `INSERT INTO announcement_audience_users (announcement_id, user_id)
         SELECT $1::uuid, uid
         FROM UNNEST($2::uuid[]) AS uid
         ON CONFLICT (announcement_id, user_id) DO NOTHING`,
        [announcementId, resolved.recipientIds]
      )
    }

    for (let idx = 0; idx < uploaded.length; idx++) {
      const item = uploaded[idx]
      await client.query(
        `INSERT INTO announcement_attachments (
           id, announcement_id, file_name, content_type, size_bytes, storage_path, position
         ) VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6, $7)`,
        [
          item.id,
          announcementId,
          item.file.fileName,
          item.file.contentType,
          item.file.sizeBytes,
          item.storagePath,
          idx
        ]
      )
    }

    // Notify only resolved audience (which already excludes creator)
    const actorRes = await client.query<{ name: string }>(
      `SELECT name FROM users WHERE id = $1::uuid`,
      [input.actorId]
    )
    const actorName = actorRes.rows[0]?.name ?? 'Admin'
    createdNotifications = await createNotifications(client, resolved.recipientIds, {
      type: 'announcement',
      title: 'New announcement',
      message: cleanTitle,
      link: 'announcements',
      sender: { id: input.actorId, name: actorName }
    })

    await recordAuditLog({
      actorId: input.actorId,
      action: 'announcement.create',
      targetType: 'announcement',
      targetId: announcementId,
      metadata: {
        actor_role: input.actorRole,
        audience_type: audienceType,
        attachment_count: uploaded.length
      },
      client
    })

    await client.query('COMMIT')
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    await deleteStoragePathsBestEffort(uploaded.map((u) => u.storagePath))
    throw err
  } finally {
    client.release()
  }

  await emitAfterCommit(createdNotifications)
  return {
    announcement: await getManagedAnnouncementById({
      actorId: input.actorId,
      actorRole: input.actorRole,
      announcementId
    })
  }
}

export async function updateAnnouncement(input: {
  announcementId: string
  actorId: string
  actorRole: UserRole
  title?: string
  body?: string
  keep_attachment_ids?: string[]
  files?: AttachmentUploadInput[]
}): Promise<{ announcement: ManageAnnouncementDetail }> {
  if (input.actorRole !== 'admin' && input.actorRole !== 'super_admin') {
    throw new AnnouncementServiceError(403, 'Forbidden')
  }

  const validatedNewFiles = validateNewFiles(input.files)
  const pool = requirePgPool()
  const preCheck = await pool.query<{ id: string; created_by: string | null }>(
    `SELECT id, created_by FROM announcements WHERE id = $1::uuid`,
    [input.announcementId]
  )
  if (preCheck.rows.length === 0) {
    throw new AnnouncementServiceError(404, 'Announcement not found')
  }
  if (input.actorRole === 'admin' && preCheck.rows[0].created_by !== input.actorId) {
    throw new AnnouncementServiceError(403, 'Forbidden')
  }

  const uploaded = await uploadValidatedFiles(input.announcementId, validatedNewFiles)
  const client = await pool.connect()
  let pathsToDeleteAfterCommit: string[] = []

  try {
    await client.query('BEGIN')

    const existingRes = await client.query<{
      id: string
      title: string
      body: string
      created_by: string | null
    }>(
      `SELECT id, title, body, created_by
       FROM announcements
       WHERE id = $1::uuid
       FOR UPDATE`,
      [input.announcementId]
    )
    if (existingRes.rows.length === 0) {
      throw new AnnouncementServiceError(404, 'Announcement not found')
    }
    const existing = existingRes.rows[0]
    if (input.actorRole === 'admin' && existing.created_by !== input.actorId) {
      throw new AnnouncementServiceError(403, 'Forbidden')
    }

    const existingAttRes = await client.query<{ id: string; storage_path: string }>(
      `SELECT id, storage_path
       FROM announcement_attachments
       WHERE announcement_id = $1::uuid
       ORDER BY position ASC, created_at ASC, id ASC
       FOR UPDATE`,
      [input.announcementId]
    )

    const keepSet =
      input.keep_attachment_ids !== undefined
        ? new Set(input.keep_attachment_ids)
        : new Set(existingAttRes.rows.map((r) => r.id))

    const keptRows = existingAttRes.rows.filter((r) => keepSet.has(r.id))
    const removedRows = existingAttRes.rows.filter((r) => !keepSet.has(r.id))
    const maxCount = getAnnouncementAttachmentMaxCount()
    if (keptRows.length + uploaded.length > maxCount) {
      throw new AnnouncementServiceError(
        400,
        `Maximum ${maxCount} attachments allowed per announcement`
      )
    }

    const nextTitle = input.title !== undefined ? input.title.trim().slice(0, 150) : existing.title
    const nextBody = input.body !== undefined ? input.body.trim().slice(0, 5000) : existing.body
    if (!nextTitle || !nextBody) {
      throw new AnnouncementServiceError(400, 'Title and body are required')
    }

    await client.query(
      `UPDATE announcements
       SET title = $2, body = $3, updated_by = $4::uuid, updated_at = now()
       WHERE id = $1::uuid`,
      [input.announcementId, nextTitle, nextBody, input.actorId]
    )

    if (removedRows.length > 0) {
      await client.query(
        `DELETE FROM announcement_attachments
         WHERE announcement_id = $1::uuid AND id = ANY($2::uuid[])`,
        [input.announcementId, removedRows.map((r) => r.id)]
      )
      pathsToDeleteAfterCommit = removedRows.map((r) => r.storage_path)
    }

    for (let idx = 0; idx < keptRows.length; idx++) {
      await client.query(
        `UPDATE announcement_attachments SET position = $2 WHERE id = $1::uuid`,
        [keptRows[idx].id, idx]
      )
    }

    for (let idx = 0; idx < uploaded.length; idx++) {
      const item = uploaded[idx]
      await client.query(
        `INSERT INTO announcement_attachments (
           id, announcement_id, file_name, content_type, size_bytes, storage_path, position
         ) VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6, $7)`,
        [
          item.id,
          input.announcementId,
          item.file.fileName,
          item.file.contentType,
          item.file.sizeBytes,
          item.storagePath,
          keptRows.length + idx
        ]
      )
    }

    await recordAuditLog({
      actorId: input.actorId,
      action: 'announcement.update',
      targetType: 'announcement',
      targetId: existing.id,
      metadata: {
        actor_role: input.actorRole,
        attachment_count: keptRows.length + uploaded.length
      },
      client
    })

    await client.query('COMMIT')
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    await deleteStoragePathsBestEffort(uploaded.map((u) => u.storagePath))
    throw err
  } finally {
    client.release()
  }

  await deleteStoragePathsBestEffort(pathsToDeleteAfterCommit)

  return {
    announcement: await getManagedAnnouncementById({
      actorId: input.actorId,
      actorRole: input.actorRole,
      announcementId: input.announcementId
    })
  }
}

export async function deleteAnnouncement(input: {
  announcementId: string
  actorId: string
  actorRole: UserRole
}): Promise<{ deleted: true }> {
  if (input.actorRole !== 'admin' && input.actorRole !== 'super_admin') {
    throw new AnnouncementServiceError(403, 'Forbidden')
  }
  const pool = requirePgPool()
  const client = await pool.connect()
  let storagePaths: string[] = []

  try {
    await client.query('BEGIN')
    const existingRes = await client.query<{ id: string; created_by: string | null }>(
      `SELECT id, created_by FROM announcements WHERE id = $1::uuid FOR UPDATE`,
      [input.announcementId]
    )
    if (existingRes.rows.length === 0) {
      throw new AnnouncementServiceError(404, 'Announcement not found')
    }
    const existing = existingRes.rows[0]
    if (input.actorRole === 'admin' && existing.created_by !== input.actorId) {
      throw new AnnouncementServiceError(403, 'Forbidden')
    }

    const attRes = await client.query<{ storage_path: string }>(
      `SELECT storage_path FROM announcement_attachments WHERE announcement_id = $1::uuid`,
      [input.announcementId]
    )
    storagePaths = attRes.rows.map((r) => r.storage_path)

    await client.query(`DELETE FROM announcements WHERE id = $1::uuid`, [input.announcementId])

    await recordAuditLog({
      actorId: input.actorId,
      action: 'announcement.delete',
      targetType: 'announcement',
      targetId: existing.id,
      metadata: {
        actor_role: input.actorRole,
        deleted_attachment_count: storagePaths.length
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

  await deleteStoragePathsBestEffort(storagePaths)
  return { deleted: true }
}

export async function getAnnouncementAttachmentSignedUrl(input: {
  viewerId: string
  announcementId: string
  attachmentId: string
}): Promise<{
  url: string
  expires_in_seconds: number
  file_name: string
  content_type: string
  size_bytes: number
}> {
  const pool = requirePgPool()
  const vis = buildAnnouncementVisibilitySql('$1')
  const res = await pool.query<{
    file_name: string
    content_type: string
    size_bytes: number
    storage_path: string
  }>(
    `SELECT att.file_name, att.content_type, att.size_bytes, att.storage_path
     FROM announcement_attachments att
     JOIN announcements a ON a.id = att.announcement_id
     WHERE att.id = $3::uuid
       AND att.announcement_id = $2::uuid
       AND ${vis}
     LIMIT 1`,
    [input.viewerId, input.announcementId, input.attachmentId]
  )
  if (res.rows.length === 0) {
    throw new AnnouncementServiceError(404, 'Attachment not found')
  }
  const row = res.rows[0]
  const ttl = getAnnouncementSignedUrlTtlSeconds()
  const url = await getAnnouncementStorage().createSignedUrl(row.storage_path, ttl, row.file_name)
  return {
    url,
    expires_in_seconds: ttl,
    file_name: row.file_name,
    content_type: row.content_type,
    size_bytes: Number(row.size_bytes)
  }
}
