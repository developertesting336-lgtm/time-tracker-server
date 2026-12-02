// server/src/services/auditService.ts
// Audit log writer and reader for Super Admin / Admin mutations.

import crypto from 'crypto'
import pg from 'pg'
import { getPool, isUsingMemoryFallback } from '../db.js'

export interface AuditLogInput {
  actorId: string | null
  action: string
  targetType: string
  targetId?: string | null
  metadata?: Record<string, unknown>
  client?: pg.PoolClient
}

export interface AuditLogRecord {
  id: string
  actor_id: string | null
  actor_email?: string | null
  actor_name?: string | null
  action: string
  target_type: string
  target_id: string | null
  metadata: Record<string, unknown>
  created_at: Date
}

const memAuditLogs: AuditLogRecord[] = []

export function _clearMemAuditLogsForTest(): void {
  memAuditLogs.length = 0
}

export async function recordAuditLog(input: AuditLogInput): Promise<void> {
  const metadata = input.metadata ?? {}
  if (isUsingMemoryFallback() || (!input.client && !getPool())) {
    memAuditLogs.unshift({
      id: crypto.randomUUID(),
      actor_id: input.actorId,
      action: input.action,
      target_type: input.targetType,
      target_id: input.targetId ?? null,
      metadata,
      created_at: new Date()
    })
    return
  }

  const executor = input.client ?? getPool()!
  await executor.query(
    `INSERT INTO audit_logs (actor_id, action, target_type, target_id, metadata)
     VALUES ($1, $2, $3, $4, $5::jsonb)`,
    [input.actorId, input.action, input.targetType, input.targetId ?? null, JSON.stringify(metadata)]
  )
}

export async function listAuditLogs(params?: {
  limit?: number
  offset?: number
  action?: string
  actorId?: string
}): Promise<{ total: number; items: AuditLogRecord[] }> {
  const limit = Math.min(Math.max(params?.limit ?? 50, 1), 200)
  const offset = Math.max(params?.offset ?? 0, 0)

  if (isUsingMemoryFallback() || !getPool()) {
    let filtered = memAuditLogs
    if (params?.action) {
      filtered = filtered.filter((l) => l.action === params.action)
    }
    if (params?.actorId) {
      filtered = filtered.filter((l) => l.actor_id === params.actorId)
    }
    return {
      total: filtered.length,
      items: filtered.slice(offset, offset + limit)
    }
  }

  const pool = getPool()!
  const conditions: string[] = []
  const values: unknown[] = []

  if (params?.action) {
    values.push(params.action)
    conditions.push(`a.action = $${values.length}`)
  }
  if (params?.actorId) {
    values.push(params.actorId)
    conditions.push(`a.actor_id = $${values.length}`)
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''

  const countRes = await pool.query<{ total: string }>(
    `SELECT COUNT(*)::text AS total FROM audit_logs a ${whereClause}`,
    values
  )
  const total = parseInt(countRes.rows[0]?.total ?? '0', 10)

  const listValues = [...values, limit, offset]
  const res = await pool.query<AuditLogRecord>(
    `SELECT a.id, a.actor_id, u.email AS actor_email, u.name AS actor_name,
            a.action, a.target_type, a.target_id, a.metadata, a.created_at
     FROM audit_logs a
     LEFT JOIN users u ON u.id = a.actor_id
     ${whereClause}
     ORDER BY a.created_at DESC
     LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
    listValues
  )

  return { total, items: res.rows }
}
