import { beforeEach, describe, expect, it, vi } from 'vitest'
import request from 'supertest'

process.env.JWT_SECRET = 'test-secret-key-with-at-least-32-characters-long'
process.env.ENABLE_SUPER_ADMIN = 'true'

const ROLE_IDS = {
  user: '11111111-1111-4111-8111-111111111111',
  manager: '22222222-2222-4222-8222-222222222222',
  admin: '33333333-3333-4333-8333-333333333333',
  super_admin: '44444444-4444-4444-8444-444444444444'
} as const

type RoleKey = keyof typeof ROLE_IDS

const userByIdMap = new Map<string, { id: string; role: RoleKey }>(
  (Object.entries(ROLE_IDS) as Array<[RoleKey, string]>).map(([role, id]) => [id, { id, role }])
)

const mockIsUsingMemoryFallback = vi.fn(() => false)
const mockGetMyProjectSummary = vi.fn(async () => ({
  from: null,
  to: null,
  grand_total_duration_ms: 12000000,
  grand_open_entries_count: 1,
  items: [
    {
      project_id: 'proj_1',
      project_name: 'E-commerce development',
      is_personal: false,
      archived: false,
      entry_count: 2,
      open_entries_count: 1,
      total_duration_ms: 12000000
    }
  ]
}))
const mockGetEmployeeProjectBreakdown = vi.fn(async () => ({
  from: null,
  to: null,
  total: 1,
  limit: 10,
  offset: 0,
  grand_total_duration_ms: 12000000,
  grand_open_entries_count: 0,
  items: [
    {
      user_id: ROLE_IDS.user,
      user_name: 'Employee',
      user_email: 'user@example.com',
      project_id: 'proj_1',
      project_name: 'E-commerce development',
      archived: false,
      entry_count: 2,
      open_entries_count: 0,
      total_duration_ms: 12000000
    }
  ]
}))

vi.mock('../src/db.js', () => ({
  isUsingMemoryFallback: () => mockIsUsingMemoryFallback(),
  getUserById: vi.fn(async (id: string) => {
    const entry = userByIdMap.get(id)
    if (!entry) return null
    return {
      id: entry.id,
      email: `${entry.role}@example.com`,
      name: entry.role,
      role: entry.role,
      is_active: true,
      must_change_password: false,
      status: 'active',
      scope_mode: 'all'
    }
  }),
  getDeviceById: vi.fn(async (id: string) => {
    const role = id.replace('device-', '') as RoleKey
    return {
      id,
      user_id: ROLE_IDS[role] ?? ROLE_IDS.admin,
      revoked_at: null
    }
  }),
  touchDevice: vi.fn(async () => {})
}))

vi.mock('../src/services/projectBreakdownService.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/services/projectBreakdownService.js')>()
  return {
    ...actual,
    getMyProjectSummary: (...args: unknown[]) => mockGetMyProjectSummary(...(args as [])),
    getEmployeeProjectBreakdown: (...args: unknown[]) =>
      mockGetEmployeeProjectBreakdown(...(args as []))
  }
})

import { createApp } from '../src/app.js'
import { signAccessToken } from '../src/services/authService.js'

function tokenFor(role: RoleKey): string {
  return signAccessToken({
    sub: ROLE_IDS[role],
    did: `device-${role}`,
    role
  }).token
}

describe('projectBreakdown routes role matrix & behavior', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockIsUsingMemoryFallback.mockReturnValue(false)
  })

  it('allows any authenticated user on /api/projects/my-summary and ignores user_id param', async () => {
    const app = createApp()

    for (const role of ['user', 'manager', 'admin', 'super_admin'] as const) {
      const res = await request(app)
        .get(`/api/projects/my-summary?user_id=${ROLE_IDS.admin}`)
        .set('Authorization', `Bearer ${tokenFor(role)}`)
      expect(res.status).toBe(200)
      expect(mockGetMyProjectSummary).toHaveBeenLastCalledWith({
        userId: ROLE_IDS[role],
        from: null,
        to: null
      })
    }
  })

  it('enforces role matrix and defaults limit=10 on /api/projects/employee-breakdown', async () => {
    const app = createApp()

    const userRes = await request(app)
      .get('/api/projects/employee-breakdown')
      .set('Authorization', `Bearer ${tokenFor('user')}`)
    expect(userRes.status).toBe(403)

    for (const role of ['manager', 'admin', 'super_admin'] as const) {
      const res = await request(app)
        .get(`/api/projects/employee-breakdown?user_id=${ROLE_IDS.user}&project_id=proj_1`)
        .set('Authorization', `Bearer ${tokenFor(role)}`)
      expect(res.status).toBe(200)
      expect(mockGetEmployeeProjectBreakdown).toHaveBeenLastCalledWith(
        expect.objectContaining({
          viewerId: ROLE_IDS[role],
          viewerRole: role,
          userId: ROLE_IDS.user,
          projectId: 'proj_1',
          limit: 10,
          offset: 0
        })
      )
    }
  })

  it('returns 503 in memory-fallback mode', async () => {
    mockIsUsingMemoryFallback.mockReturnValue(true)
    const app = createApp()

    expect(
      (
        await request(app)
          .get('/api/projects/my-summary')
          .set('Authorization', `Bearer ${tokenFor('user')}`)
      ).status
    ).toBe(503)

    expect(
      (
        await request(app)
          .get('/api/projects/employee-breakdown')
          .set('Authorization', `Bearer ${tokenFor('admin')}`)
      ).status
    ).toBe(503)
  })

  it('returns 400 when only from or only to is provided on either endpoint', async () => {
    const app = createApp()

    const r1 = await request(app)
      .get('/api/projects/my-summary?from=2026-12-01')
      .set('Authorization', `Bearer ${tokenFor('user')}`)
    expect(r1.status).toBe(400)
    expect(r1.body.error).toBe('from and to must be provided together')

    const r2 = await request(app)
      .get('/api/projects/employee-breakdown?to=2026-12-10')
      .set('Authorization', `Bearer ${tokenFor('admin')}`)
    expect(r2.status).toBe(400)
    expect(r2.body.error).toBe('from and to must be provided together')
  })
})
