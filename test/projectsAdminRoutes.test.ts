import { describe, expect, it, vi, beforeEach } from 'vitest'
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
  touchDevice: vi.fn(async () => {}),
  getAllProjects: vi.fn(async () => [{ id: 'proj_internal', name: 'Internal Tools' }]),
  getAllProjectsForAdmin: vi.fn(async () => [
    { id: 'proj_internal', name: 'Internal Tools', is_personal: false, archived: false, my_role: null }
  ]),
  getProjectsForUser: vi.fn(async () => [
    { id: 'proj_internal', name: 'Internal Tools', is_personal: false, archived: false, my_role: 'member' }
  ])
}))

vi.mock('../src/services/projectsAdminService.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/services/projectsAdminService.js')>()
  return {
    ...actual,
    listManagedProjects: vi.fn(async () => ({
      total: 1,
      limit: 25,
      offset: 0,
      items: [
        {
          id: 'proj_internal',
          name: 'Internal Tools',
          is_personal: false,
          archived: false,
          archived_at: null,
          created_by: ROLE_IDS.admin,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
          member_count: 2,
          task_count: 1,
          tracked_seconds: 3600
        }
      ]
    })),
    setProjectArchived: vi.fn(async ({ projectId, archived }) => ({
      id: projectId,
      name: 'Internal Tools',
      is_personal: false,
      archived,
      updated_at: new Date().toISOString()
    })),
    deleteProject: vi.fn(async ({ projectId }) => ({ deleted: true, id: projectId }))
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

describe('projectsAdminRoutes role matrix and compatibility', () => {
  beforeEach(() => {
    mockIsUsingMemoryFallback.mockReturnValue(false)
  })

  it('enforces role matrix across /projects/manage, /archive, /restore, and DELETE', async () => {
    const app = createApp()

    // user -> 403 everywhere
    const userTok = tokenFor('user')
    expect((await request(app).get('/api/projects/manage').set('Authorization', `Bearer ${userTok}`)).status).toBe(403)
    expect((await request(app).post('/api/projects/proj_1/archive').set('Authorization', `Bearer ${userTok}`)).status).toBe(403)
    expect((await request(app).post('/api/projects/proj_1/restore').set('Authorization', `Bearer ${userTok}`)).status).toBe(403)
    expect((await request(app).delete('/api/projects/proj_1').set('Authorization', `Bearer ${userTok}`)).status).toBe(403)

    // manager -> 200 on /manage, 403 on mutations
    const mgrTok = tokenFor('manager')
    const mgrList = await request(app).get('/api/projects/manage').set('Authorization', `Bearer ${mgrTok}`)
    expect(mgrList.status).toBe(200)
    expect(mgrList.body.items).toHaveLength(1)
    expect((await request(app).post('/api/projects/proj_1/archive').set('Authorization', `Bearer ${mgrTok}`)).status).toBe(403)
    expect((await request(app).post('/api/projects/proj_1/restore').set('Authorization', `Bearer ${mgrTok}`)).status).toBe(403)
    expect((await request(app).delete('/api/projects/proj_1').set('Authorization', `Bearer ${mgrTok}`)).status).toBe(403)

    // admin -> 200 on all
    const adminTok = tokenFor('admin')
    expect((await request(app).get('/api/projects/manage').set('Authorization', `Bearer ${adminTok}`)).status).toBe(200)
    expect((await request(app).post('/api/projects/proj_1/archive').set('Authorization', `Bearer ${adminTok}`)).status).toBe(200)
    expect((await request(app).post('/api/projects/proj_1/restore').set('Authorization', `Bearer ${adminTok}`)).status).toBe(200)
    expect((await request(app).delete('/api/projects/proj_1').set('Authorization', `Bearer ${adminTok}`)).status).toBe(200)

    // super_admin -> 200 on all
    const saTok = tokenFor('super_admin')
    expect((await request(app).get('/api/projects/manage').set('Authorization', `Bearer ${saTok}`)).status).toBe(200)
    expect((await request(app).post('/api/projects/proj_1/archive').set('Authorization', `Bearer ${saTok}`)).status).toBe(200)
    expect((await request(app).post('/api/projects/proj_1/restore').set('Authorization', `Bearer ${saTok}`)).status).toBe(200)
    expect((await request(app).delete('/api/projects/proj_1').set('Authorization', `Bearer ${saTok}`)).status).toBe(200)
  })

  it('keeps existing GET /api/projects and GET /api/projects/mine behavior intact', async () => {
    const app = createApp()
    const adminTok = tokenFor('admin')
    const userTok = tokenFor('user')
    const mgrTok = tokenFor('manager')

    const allRes = await request(app).get('/api/projects').set('Authorization', `Bearer ${adminTok}`)
    expect(allRes.status).toBe(200)
    expect(Array.isArray(allRes.body.projects)).toBe(true)

    const mineUserRes = await request(app).get('/api/projects/mine').set('Authorization', `Bearer ${userTok}`)
    expect(mineUserRes.status).toBe(200)
    expect(Array.isArray(mineUserRes.body.projects)).toBe(true)

    const mineMgrRes = await request(app).get('/api/projects/mine').set('Authorization', `Bearer ${mgrTok}`)
    expect(mineMgrRes.status).toBe(200)
    expect(Array.isArray(mineMgrRes.body.projects)).toBe(true)
  })

  it('returns 503 in memory-fallback mode for all new endpoints', async () => {
    mockIsUsingMemoryFallback.mockReturnValue(true)
    const app = createApp()
    const adminTok = tokenFor('admin')

    expect((await request(app).get('/api/projects/manage').set('Authorization', `Bearer ${adminTok}`)).status).toBe(503)
    expect((await request(app).post('/api/projects/proj_1/archive').set('Authorization', `Bearer ${adminTok}`)).status).toBe(503)
    expect((await request(app).post('/api/projects/proj_1/restore').set('Authorization', `Bearer ${adminTok}`)).status).toBe(503)
    expect((await request(app).delete('/api/projects/proj_1').set('Authorization', `Bearer ${adminTok}`)).status).toBe(503)
  })
})
