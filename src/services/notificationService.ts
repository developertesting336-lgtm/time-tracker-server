// server/src/services/notificationService.ts
// Notification persistence, keyset pagination, audience resolution, and post-commit Socket.IO emission.

import type pg from 'pg'
import { getPool, isUsingMemoryFallback } from '../db.js'
import { emitToUserRoom } from '../socket.js'
import type { NotificationAudience, NotificationLink, UserRole } from '../types.js'
import { logError, logInfo } from '../utils/logger.js'
import { recordAuditLog } from './auditService.js'
import { canViewOrReviewLeaveRequest } from './leaveService.js'
import { escapeLikePattern } from './scopeService.js'

export class NotificationServiceError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
    this.name = 'NotificationServiceError'
  }
}

export type NotificationUserRole = 'user' | 'admin' | 'super_admin'

export interface NotificationRow {
  id: string
  user_id: string
  type: string
  title: string
  message: string
  link: NotificationLink | null
  sender_id: string | null
  sender_name: string | null
  created_at: string // raw Postgres created_at::text (preserves microseconds)
  read_at: string | null
}

export interface CreateNotificationsInput {
  type: string
  title: string
  message: string
  link?: NotificationLink | null
  sender?: { id: string; name: string } | null
}

function requirePgPool(): pg.Pool {
  if (isUsingMemoryFallback()) {
    throw new NotificationServiceError(503, 'Notifications require PostgreSQL')
  }
  const pool = getPool()
  if (!pool) {
    throw new NotificationServiceError(503, 'Database pool is unavailable')
  }
  return pool
}

function encodeCursor(obj: Record<string, string>): string {
  return Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url')
}

function decodeCursor<T extends Record<string, string>>(cursor: string): T | null {
  try {
    const raw = Buffer.from(cursor, 'base64url').toString('utf8')
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    return parsed as T
  } catch {
    return null
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Inserts one notification row per active, deduplicated recipient inside the caller's transaction.
 * Never opens its own transaction and never emits sockets.
 */
export async function createNotifications(
  client: pg.PoolClient,
  recipientIds: string[],
  input: CreateNotificationsInput
): Promise<NotificationRow[]> {
  const uniqueIds = Array.from(new Set(recipientIds.filter((id) => UUID_RE.test(id))))
  if (uniqueIds.length === 0) return []

  const cleanTitle = input.title.trim().slice(0, 100)
  const cleanMessage = input.message.trim().slice(0, 500)
  if (!cleanTitle || !cleanMessage) {
    throw new NotificationServiceError(400, 'Notification title and message are required')
  }

  const res = await client.query<NotificationRow>(
    `INSERT INTO notifications (user_id, type, title, message, link, sender_id, sender_name)
     SELECT u.id, $2::text, $3::text, $4::text, $5::text, $6::uuid, $7::text
     FROM users u
     WHERE u.id = ANY($1::uuid[])
       AND u.is_active = true
     RETURNING id, user_id, type, title, message, link, sender_id, sender_name,
               created_at::text AS created_at, read_at::text AS read_at`,
    [
      uniqueIds,
      input.type,
      cleanTitle,
      cleanMessage,
      input.link ?? null,
      input.sender?.id ?? null,
      input.sender?.name ?? null
    ]
  )
  return res.rows
}

/**
 * Emits `notification:new` events to each recipient's `user:{id}` room after DB commit.
 * Uses one grouped query for unread counts. Never throws on emit/DB errors.
 */
export async function emitAfterCommit(rows: NotificationRow[]): Promise<void> {
  if (rows.length === 0) return
  try {
    const pool = getPool()
    if (!pool || isUsingMemoryFallback()) return

    const userIds = Array.from(new Set(rows.map((r) => r.user_id)))
    const countRes = await pool.query<{ user_id: string; unread_count: number }>(
      `SELECT user_id, COUNT(*)::int AS unread_count
       FROM notifications
       WHERE user_id = ANY($1::uuid[])
         AND read_at IS NULL
       GROUP BY user_id`,
      [userIds]
    )
    const countMap = new Map<string, number>(
      countRes.rows.map((r) => [r.user_id, Number(r.unread_count)])
    )

    for (const row of rows) {
      emitToUserRoom(row.user_id, 'notification:new', {
        id: row.id,
        type: row.type,
        title: row.title,
        message: row.message,
        link: row.link,
        sender_name: row.sender_name,
        created_at: row.created_at,
        unread_count: countMap.get(row.user_id) ?? 1
      })
    }
  } catch (err) {
    logError('notifications', 'emitAfterCommit failed', err)
  }
}

export async function getLeaveAppliedApproverIds(
  client: pg.PoolClient,
  applicantId: string
): Promise<string[]> {
  const res = await client.query<{
    id: string
    approver_role: UserRole
    applicant_role: UserRole
  }>(
    `SELECT DISTINCT a.id, a.role AS approver_role, applicant.role AS applicant_role
     FROM users a
     CROSS JOIN (SELECT role, admin_id FROM users WHERE id = $1::uuid) applicant
     WHERE a.is_active = true
       AND a.id <> $1::uuid
       AND (
         a.role = 'super_admin'
         OR (
           applicant.role <> 'admin'
           AND (
             (a.role = 'admin' AND a.scope_mode = 'all')
             OR a.id = applicant.admin_id
           )
         )
       )`,
    [applicantId]
  )
  return res.rows
    .filter((r) => canViewOrReviewLeaveRequest(r.approver_role, r.applicant_role))
    .map((r) => r.id)
}

export async function getAllActiveUserIds(
  client: pg.PoolClient,
  excludeUserId?: string
): Promise<string[]> {
  const res = excludeUserId
    ? await client.query<{ id: string }>(
      `SELECT id FROM users WHERE is_active = true AND id <> $1::uuid`,
      [excludeUserId]
    )
    : await client.query<{ id: string }>(`SELECT id FROM users WHERE is_active = true`)
  return res.rows.map((r) => r.id)
}

export async function listNotifications(input: {
  userId: string
  limit: number
  cursor?: string
  unreadOnly?: boolean
  search?: string
}): Promise<{ items: NotificationRow[]; next_cursor: string | null }> {
  const pool = requirePgPool()
  const cleanSearch = input.search?.trim() ? input.search.trim().slice(0, 100) : ''
  const searchPattern = cleanSearch
    ? `%${escapeLikePattern(cleanSearch.toLowerCase())}%`
    : null

  let cursorCreatedAt: string | null = null
  let cursorId: string | null = null

  if (input.cursor) {
    const parsed = decodeCursor<{ created_at?: string; id?: string; search?: string }>(input.cursor)
    if (
      !parsed?.created_at ||
      !parsed?.id ||
      !UUID_RE.test(parsed.id) ||
      (parsed.search ?? '') !== cleanSearch
    ) {
      throw new NotificationServiceError(400, 'Invalid pagination cursor')
    }
    cursorCreatedAt = parsed.created_at
    cursorId = parsed.id
  }

  const limitPlusOne = input.limit + 1
  const res = await pool.query<NotificationRow>(
    `SELECT id, user_id, type, title, message, link, sender_id, sender_name,
            created_at::text AS created_at, read_at::text AS read_at
     FROM notifications
     WHERE user_id = $1::uuid
       AND ($2::boolean = false OR read_at IS NULL)
       AND (
         $3::text IS NULL
         OR LOWER(title) LIKE $3 ESCAPE '\\'
         OR LOWER(message) LIKE $3 ESCAPE '\\'
       )
       AND (
         $4::timestamptz IS NULL
         OR (created_at, id) < ($4::timestamptz, $5::uuid)
       )
     ORDER BY created_at DESC, id DESC
     LIMIT $6`,
    [
      input.userId,
      Boolean(input.unreadOnly),
      searchPattern,
      cursorCreatedAt,
      cursorId,
      limitPlusOne
    ]
  )

  const hasMore = res.rows.length > input.limit
  const items = hasMore ? res.rows.slice(0, input.limit) : res.rows
  const last = items[items.length - 1]
  const nextCursor =
    hasMore && last
      ? encodeCursor({ created_at: last.created_at, id: last.id, search: cleanSearch })
      : null

  return { items, next_cursor: nextCursor }
}

export async function getUnreadCount(userId: string): Promise<{ unread_count: number }> {
  const pool = requirePgPool()
  const res = await pool.query<{ unread_count: number }>(
    `SELECT COUNT(*)::int AS unread_count
     FROM notifications
     WHERE user_id = $1::uuid
       AND read_at IS NULL`,
    [userId]
  )
  return { unread_count: Number(res.rows[0]?.unread_count ?? 0) }
}

export async function markNotificationRead(input: {
  userId: string
  notificationId: string
}): Promise<{ notification: NotificationRow; unread_count: number }> {
  const pool = requirePgPool()
  const res = await pool.query<NotificationRow>(
    `UPDATE notifications
     SET read_at = COALESCE(read_at, NOW())
     WHERE id = $1::uuid
       AND user_id = $2::uuid
     RETURNING id, user_id, type, title, message, link, sender_id, sender_name,
               created_at::text AS created_at, read_at::text AS read_at`,
    [input.notificationId, input.userId]
  )
  if (res.rows.length === 0) {
    throw new NotificationServiceError(404, 'Notification not found')
  }
  const { unread_count } = await getUnreadCount(input.userId)
  return { notification: res.rows[0], unread_count }
}

export async function markAllNotificationsRead(
  userId: string
): Promise<{ updated_count: number; unread_count: number }> {
  const pool = requirePgPool()
  const res = await pool.query<{ id: string }>(
    `UPDATE notifications
     SET read_at = NOW()
     WHERE user_id = $1::uuid
       AND read_at IS NULL
     RETURNING id`,
    [userId]
  )
  emitToUserRoom(userId, 'notification:read_all', { unread_count: 0 })
  return { updated_count: res.rows.length, unread_count: 0 }
}

export async function resolveSendRecipients(
  client: pg.PoolClient,
  input: {
    senderId: string
    senderRole: NotificationUserRole
    audience: NotificationAudience
    userIds?: string[]
  }
): Promise<{ recipientIds: string[]; excludedCount: number }> {
  if (input.audience === 'all') {
    const res = await client.query<{ id: string }>(
      `SELECT id
       FROM users
       WHERE is_active = true
         AND id <> $1::uuid`,
      [input.senderId]
    )
    return { recipientIds: res.rows.map((r) => r.id), excludedCount: 0 }
  }

  if (input.audience === 'my_team') {
    if (input.senderRole !== 'admin') {
      throw new NotificationServiceError(400, 'my_team audience is only available for admins')
    }
    const res = await client.query<{ id: string }>(
      `SELECT id
       FROM users
       WHERE is_active = true
         AND admin_id = $1::uuid`,
      [input.senderId]
    )
    return { recipientIds: res.rows.map((r) => r.id), excludedCount: 0 }
  }

  // audience === 'users': any active user except sender (not limited to leave scope)
  const uniqueInput = Array.from(new Set(input.userIds ?? []))
  if (uniqueInput.length === 0) {
    return { recipientIds: [], excludedCount: 0 }
  }
  const res = await client.query<{ id: string }>(
    `SELECT id
     FROM users
     WHERE is_active = true
       AND id = ANY($1::uuid[])
       AND id <> $2::uuid`,
    [uniqueInput, input.senderId]
  )
  const recipientIds = res.rows.map((r) => r.id)
  return {
    recipientIds,
    excludedCount: Math.max(0, uniqueInput.length - recipientIds.length)
  }
}

export async function previewSendNotification(input: {
  senderId: string
  senderRole: NotificationUserRole
  audience: NotificationAudience
  userIds?: string[]
}): Promise<{ recipient_count: number; excluded_count: number }> {
  const pool = requirePgPool()
  const client = await pool.connect()
  try {
    const { recipientIds, excludedCount } = await resolveSendRecipients(client, input)
    return {
      recipient_count: recipientIds.length,
      excluded_count: excludedCount
    }
  } finally {
    client.release()
  }
}

export async function sendNotification(input: {
  senderId: string
  senderName: string
  senderRole: NotificationUserRole
  title: string
  message: string
  link?: NotificationLink | null
  audience: NotificationAudience
  type?: 'general' | 'meeting' | 'announcement'
  userIds?: string[]
}): Promise<{ sent_count: number; excluded_count: number }> {
  const pool = requirePgPool()
  const client = await pool.connect()
  let createdRows: NotificationRow[] = []
  let excludedCount = 0

  const sendTypeLabel = input.type ?? 'general'
  const dbType =
    sendTypeLabel === 'meeting'
      ? 'meeting'
      : sendTypeLabel === 'announcement'
        ? 'announcement'
        : 'custom_message'

  try {
    await client.query('BEGIN')
    const resolved = await resolveSendRecipients(client, {
      senderId: input.senderId,
      senderRole: input.senderRole,
      audience: input.audience,
      userIds: input.userIds
    })
    excludedCount = resolved.excludedCount

    const otherRecipientIds = resolved.recipientIds.filter((id) => id !== input.senderId)

    createdRows = await createNotifications(client, otherRecipientIds, {
      type: dbType,
      title: input.title,
      message: input.message,
      link: input.link ?? null,
      sender: { id: input.senderId, name: input.senderName }
    })

    // Insert one pre-read copy for the sender (excluded from createdRows so no socket event / unread badge).
    const cleanTitle = input.title.trim().slice(0, 100)
    const cleanMessage = input.message.trim().slice(0, 500)
    if (cleanTitle && cleanMessage) {
      await client.query(
        `INSERT INTO notifications (user_id, type, title, message, link, sender_id, sender_name, read_at)
         SELECT u.id, $2::text, $3::text, $4::text, $5::text, $6::uuid, $7::text, NOW()
         FROM users u
         WHERE u.id = $1::uuid
           AND u.is_active = true`,
        [
          input.senderId,
          dbType,
          cleanTitle,
          cleanMessage,
          input.link ?? null,
          input.senderId,
          input.senderName
        ]
      )
    }

    await recordAuditLog({
      actorId: input.senderId,
      action: 'notification.send',
      targetType: 'notification',
      targetId: createdRows[0]?.id ?? input.senderId,
      metadata: {
        audience: input.audience,
        recipient_count: createdRows.length,
        title: cleanTitle
      },
      client
    })

    await client.query('COMMIT')
  } catch (err) {
    await client.query('ROLLBACK').catch(() => { })
    throw err
  } finally {
    client.release()
  }

  await emitAfterCommit(createdRows)
  return {
    sent_count: createdRows.length,
    excluded_count: excludedCount
  }
}

// Note: DB users_role_check still allows 'manager', and no notification code references it.
export async function listNotificationRecipients(input: {
  search?: string
  limit: number
  cursor?: string
}): Promise<{
  items: Array<{ id: string; name: string; role: string }>
  next_cursor: string | null
}> {
  const pool = requirePgPool()
  const cleanSearch = input.search?.trim() ? `%${escapeLikePattern(input.search.trim().toLowerCase())}%` : null

  let cursorName: string | null = null
  let cursorId: string | null = null
  if (input.cursor) {
    const parsed = decodeCursor<{ name?: string; id?: string }>(input.cursor)
    if (typeof parsed?.name !== 'string' || !parsed?.id || !UUID_RE.test(parsed.id)) {
      throw new NotificationServiceError(400, 'Invalid pagination cursor')
    }
    cursorName = parsed.name
    cursorId = parsed.id
  }

  const limitPlusOne = input.limit + 1
  const res = await pool.query<{ id: string; name: string; role: string }>(
    `SELECT id, name, role
     FROM users
     WHERE is_active = true
       AND ($1::text IS NULL OR LOWER(name) LIKE $1 ESCAPE '\\' OR LOWER(email) LIKE $1 ESCAPE '\\')
       AND ($2::text IS NULL OR (LOWER(name), id) > (LOWER($2::text), $3::uuid))
     ORDER BY LOWER(name) ASC, id ASC
     LIMIT $4`,
    [cleanSearch, cursorName, cursorId, limitPlusOne]
  )

  const hasMore = res.rows.length > input.limit
  const items = hasMore ? res.rows.slice(0, input.limit) : res.rows
  const last = items[items.length - 1]
  const nextCursor =
    hasMore && last ? encodeCursor({ name: last.name, id: last.id }) : null

  return { items, next_cursor: nextCursor }
}

export async function cleanupOldNotifications(): Promise<number> {
  try {
    if (isUsingMemoryFallback()) return 0
    const pool = getPool()
    if (!pool) return 0
    const res = await pool.query(
      `DELETE FROM notifications WHERE created_at < NOW() - INTERVAL '180 days'`
    )
    const deleted = res.rowCount ?? 0
    if (deleted > 0) {
      logInfo('notifications', `Cleaned up ${deleted} notification(s) older than 180 days`)
    }
    return deleted
  } catch (err) {
    logError('notifications', 'Failed to clean up old notifications', err)
    return 0
  }
}
