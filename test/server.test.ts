// server/test/server.test.ts
// Integration and unit tests for the backend sync server.

import { describe, it, expect, beforeAll } from 'vitest'
import request from 'supertest'
import { createApp } from '../src/app.js'
import { initDb, setMemoryFallback } from '../src/db.js'

describe('Time Tracker Backend Server', () => {
  let app: any

  beforeAll(async () => {
    setMemoryFallback(true) // Ensure clean isolated in-memory test run
    await initDb()
    app = createApp()
  })

  it('GET /api/health returns 200 and status ok', async () => {
    const res = await request(app).get('/api/health')
    expect(res.status).toBe(200)
    expect(res.body.status).toBe('ok')
    expect(res.body.service).toBe('time-tracker-server')
    expect(res.body.db).toBe('memory')
    expect(typeof res.body.timestamp).toBe('string')
  })

  it('GET /api/projects returns seeded default projects when authenticated', async () => {
    const reg = await request(app)
      .post('/api/auth/register-device')
      .send({ device_name: 'Projects Test Device' })
    const res = await request(app)
      .get('/api/projects')
      .set('Authorization', `Bearer ${reg.body.token}`)
    expect(res.status).toBe(200)
    expect(Array.isArray(res.body.projects)).toBe(true)
    expect(res.body.projects.length).toBeGreaterThanOrEqual(3)
    const names = res.body.projects.map((p: any) => p.name)
    expect(names).toContain('Internal Tools')
  })

  describe('Device Auth Flow', () => {
    it('POST /api/auth/register-device rejects missing device_name with 400', async () => {
      const res = await request(app)
        .post('/api/auth/register-device')
        .send({})
      expect(res.status).toBe(400)
      expect(res.body.error).toBe('Invalid device registration data')
    })

    it('POST /api/auth/register-device generates token and creates device record', async () => {
      const res = await request(app)
        .post('/api/auth/register-device')
        .send({
          device_name: 'Work MacBook',
          platform: 'darwin',
          hostname: 'macbook.local'
        })

      expect(res.status).toBe(201)
      expect(res.body.success).toBe(true)
      expect(typeof res.body.token).toBe('string')
      expect(res.body.token.length).toBe(64) // 32 random bytes in hex
      expect(typeof res.body.device_id).toBe('string')
      expect(res.body.device_name).toBe('Work MacBook')
    })

    it('GET /api/auth/verify rejects missing or invalid Bearer token with 401', async () => {
      const resNoHeader = await request(app).get('/api/auth/verify')
      expect(resNoHeader.status).toBe(401)

      const resBadToken = await request(app)
        .get('/api/auth/verify')
        .set('Authorization', 'Bearer invalid_bogus_token_12345')
      expect(resBadToken.status).toBe(401)
    })

    it('GET /api/auth/verify succeeds with valid Bearer token', async () => {
      const regRes = await request(app)
        .post('/api/auth/register-device')
        .send({ device_name: 'Test PC' })

      const token = regRes.body.token

      const res = await request(app)
        .get('/api/auth/verify')
        .set('Authorization', `Bearer ${token}`)

      expect(res.status).toBe(200)
      expect(res.body.authenticated).toBe(true)
      expect(res.body.device.name).toBe('Test PC')
    })
  })

  describe('Sync Push & Verification', () => {
    let validToken: string

    beforeAll(async () => {
      const reg = await request(app)
        .post('/api/auth/register-device')
        .send({ device_name: 'Sync Test Device' })
      validToken = reg.body.token
    })

    it('POST /api/sync/push rejects unauthenticated request with 401', async () => {
      const res = await request(app)
        .post('/api/sync/push')
        .send({ entries: [] })
      expect(res.status).toBe(401)
    })

    it('POST /api/sync/push rejects invalid wire format (e.g. non-ISO timestamp) with 400', async () => {
      const res = await request(app)
        .post('/api/sync/push')
        .set('Authorization', `Bearer ${validToken}`)
        .send({
          entries: [
            {
              id: 'a0000000-0000-0000-0000-000000000001',
              started_at: 1732000000000, // Number instead of ISO string
              ended_at: 1732000600000,
              updated_at: '2026-11-20T00:00:00.000Z'
            }
          ]
        })
      expect(res.status).toBe(400)
      expect(res.body.error).toBe('Invalid sync payload')
    })

    it('POST /api/sync/push successfully accepts closed entry with activity segments', async () => {
      const entryId = 'b1111111-1111-1111-1111-111111111111'
      const segmentId = 'c2222222-2222-2222-2222-222222222222'

      const payload = {
        entries: [
          {
            id: entryId,
            project_id: 'proj_internal',
            started_at: '2026-11-20T08:00:00.000Z',
            ended_at: '2026-11-20T09:00:00.000Z',
            duration_ms: 3600000,
            accumulated_ms: 3600000,
            status: 'stopped',
            pause_reason: null,
            idle_seconds: 0,
            updated_at: '2026-11-20T09:00:05.000Z',
            activity_segments: [
              {
                id: segmentId,
                entry_id: entryId,
                app_name: 'Visual Studio Code',
                window_title: 'server.ts - Code',
                started_at: '2026-11-20T08:00:00.000Z',
                ended_at: '2026-11-20T09:00:00.000Z'
              }
            ]
          }
        ]
      }

      const pushRes = await request(app)
        .post('/api/sync/push')
        .set('Authorization', `Bearer ${validToken}`)
        .send(payload)

      expect(pushRes.status).toBe(200)
      expect(pushRes.body.success).toBe(true)
      expect(pushRes.body.accepted_ids).toContain(entryId)
      expect(pushRes.body.rejected).toHaveLength(0)

      // Verification endpoint GET /api/entries
      const entriesRes = await request(app)
        .get('/api/entries')
        .set('Authorization', `Bearer ${validToken}`)
      expect(entriesRes.status).toBe(200)
      expect(entriesRes.body.total).toBeGreaterThanOrEqual(1)

      const synced = entriesRes.body.entries.find((e: any) => e.id === entryId)
      expect(synced).toBeDefined()
      expect(synced.id).toBe(entryId)
      expect(synced.project_id).toBe('proj_internal')
      expect(synced.activity_segments).toHaveLength(1)
      expect(synced.activity_segments[0].app_name).toBe('Visual Studio Code')
    })
  })
})
