// server/src/types.ts
// Zod schemas and TypeScript models for the Time Tracker sync server.

import { z } from 'zod'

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
    started_at: z.string().datetime({ message: 'started_at must be an ISO 8601 string' }),
    ended_at: z.string().datetime({ message: 'ended_at must be an ISO 8601 string' }),
    duration_ms: z.number().int().nonnegative().optional().default(0),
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

export const SyncPushSchema = z.object({
  entries: z.array(TimeEntryWireSchema).max(200, 'Batch size exceeds maximum limit of 200')
})

export type SyncPushInput = z.infer<typeof SyncPushSchema>

export interface DeviceRecord {
  id: string
  device_name: string
  platform: string | null
  hostname: string | null
  token_hash: string
  created_at: Date
  last_seen_at: Date | null
}
