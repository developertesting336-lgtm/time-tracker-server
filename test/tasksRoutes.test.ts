import { describe, expect, it, vi } from 'vitest'
import request from 'supertest'

process.env.JWT_SECRET = 'test-secret-key-with-at-least-32-characters-long'

const USER_ID = '39ce7db8-5f11-4dea-aed3-e524e96fd807'
const TASK_ID = '11111111-1111-4111-8111-111111111111'

vi.mock('../src/db.js', () => ({
  isUsingMemoryFallback: vi.fn(() => false),
  getUserById: vi.fn(async (id: string) => ({
    id,
    email: 'emp@example.com',
    name: 'Employee',
    role: 'user',
    is_active: true,
    must_change_password: false,
    status: 'active',
    scope_mode: 'all'
  })),
  getDeviceById: vi.fn(async (id: string) => ({
    id,
    user_id: USER_ID,
    revoked_at: null
  })),
  touchDevice: vi.fn(async () => {}),
  upsertTimeEntries: vi.fn(async (_d: string, entries: Array<{ id: string }>) => ({
    accepted_ids: entries.map((e) => e.id),
    rejected: [],
    flagged: []
  })),
  upsertTaskSessions: vi.fn(async () => {
    throw new Error('simulated task_sessions failure')
  })
}))

vi.mock('../src/services/tasksService.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/services/tasksService.js')>()
  return {
    ...actual,
    listMyTasks: vi.fn(async () => []),
    listTaskSessions: vi.fn(async () => []),
    updateTaskStatus: vi.fn(async ({ taskId, status }) => ({
      id: taskId,
      project_id: 'proj_internal',
      project_name: 'Internal',
      assignee_id: USER_ID,
      assignee_name: 'Employee',
      assignee_email: 'emp@example.com',
      created_by: null,
      title: 'Test Task',
      description: '',
      estimated_seconds: 3600,
      actual_seconds: 0,
      status,
      completed_at: status === 'completed' ? new Date().toISOString() : null,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    }))
  }
})

import { createApp } from '../src/app.js'
import { signAccessToken } from '../src/services/authService.js'

describe('tasksRoutes role=user access', () => {
  it('allows role=user to call GET /api/tasks/mine and PATCH /api/tasks/:id/status without 403 from usersRouter', async () => {
    const app = createApp()
    const { token } = signAccessToken({
      sub: USER_ID,
      did: 'device-1',
      role: 'user'
    })

    const mineRes = await request(app)
      .get('/api/tasks/mine')
      .set('Authorization', `Bearer ${token}`)
    expect(mineRes.status).toBe(200)
    expect(mineRes.body).toEqual({ items: [] })

    const statusRes = await request(app)
      .patch(`/api/tasks/${TASK_ID}/status`)
      .set('Authorization', `Bearer ${token}`)
      .send({ status: 'completed' })
    expect(statusRes.status).toBe(200)
    expect(statusRes.body.task.status).toBe('completed')

    // Admin-only routes remain 403 for role=user
    const listRes = await request(app)
      .get('/api/tasks')
      .set('Authorization', `Bearer ${token}`)
    expect(listRes.status).toBe(403)

    // Assignee can read their own task sessions
    const sessionsRes = await request(app)
      .get(`/api/tasks/${TASK_ID}/sessions`)
      .set('Authorization', `Bearer ${token}`)
    expect(sessionsRes.status).toBe(200)
    expect(sessionsRes.body).toEqual({ items: [] })
  })

  it('commits entry sync even when upsertTaskSessions fails (isolation rule)', async () => {
    const app = createApp()
    const { token } = signAccessToken({
      sub: USER_ID,
      did: 'device-1',
      role: 'user'
    })

    const syncRes = await request(app)
      .post('/api/sync/push')
      .set('Authorization', `Bearer ${token}`)
      .send({
        entries: [
          {
            id: '22222222-2222-4222-8222-222222222222',
            project_id: 'proj_internal',
            started_at: '2026-12-09T09:00:00.000Z',
            ended_at: '2026-12-09T10:00:00.000Z',
            duration_ms: 3600000,
            accumulated_ms: 3600000,
            status: 'stopped',
            updated_at: '2026-12-09T10:00:00.000Z'
          }
        ],
        task_sessions: [
          {
            id: '33333333-3333-4333-8333-333333333333',
            task_id: TASK_ID,
            started_at: '2026-12-09T09:05:00.000Z',
            ended_at: '2026-12-09T09:35:00.000Z',
            active_seconds: 1800
          }
        ]
      })

    expect(syncRes.status).toBe(200)
    expect(syncRes.body.accepted_ids).toEqual(['22222222-2222-4222-8222-222222222222'])
    expect(syncRes.body.accepted_session_ids).toEqual([])
    expect(syncRes.body.rejected_session_ids).toEqual([])
  })

  it('forwards rejected_session_ids and enforces 500 max cap on task_sessions', async () => {
    const dbMod = await import('../src/db.js')
    vi.mocked(dbMod.upsertTaskSessions).mockResolvedValueOnce({
      accepted_session_ids: ['33333333-3333-4333-8333-333333333333'],
      rejected_session_ids: ['44444444-4444-4444-8444-444444444444']
    })

    const app = createApp()
    const { token } = signAccessToken({
      sub: USER_ID,
      did: 'device-1',
      role: 'user'
    })

    const okRes = await request(app)
      .post('/api/sync/push')
      .set('Authorization', `Bearer ${token}`)
      .send({
        entries: [],
        task_sessions: [
          {
            id: '33333333-3333-4333-8333-333333333333',
            task_id: TASK_ID,
            started_at: '2026-12-09T09:05:00.000Z',
            ended_at: '2026-12-09T09:35:00.000Z',
            active_seconds: 1800
          },
          {
            id: '44444444-4444-4444-8444-444444444444',
            task_id: TASK_ID,
            started_at: '2026-12-09T09:05:00.000Z',
            ended_at: '2026-12-09T09:35:00.000Z',
            active_seconds: 1800
          }
        ]
      })

    expect(okRes.status).toBe(200)
    expect(okRes.body.accepted_session_ids).toEqual(['33333333-3333-4333-8333-333333333333'])
    expect(okRes.body.rejected_session_ids).toEqual(['44444444-4444-4444-8444-444444444444'])

    const tooMany = Array.from({ length: 501 }, (_, idx) => ({
      id: `33333333-3333-4333-8333-${String(idx).padStart(12, '0')}`,
      task_id: TASK_ID,
      started_at: '2026-12-09T09:05:00.000Z',
      ended_at: '2026-12-09T09:35:00.000Z',
      active_seconds: 1800
    }))

    const capRes = await request(app)
      .post('/api/sync/push')
      .set('Authorization', `Bearer ${token}`)
      .send({ entries: [], task_sessions: tooMany })

    expect(capRes.status).toBe(400)
  })
})
