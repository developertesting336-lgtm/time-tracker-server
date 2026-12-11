import { beforeEach, describe, expect, it, vi } from 'vitest'
import request from 'supertest'

process.env.JWT_SECRET = 'test-secret-key-with-at-least-32-characters-long'
process.env.ENABLE_SUPER_ADMIN = 'true'

const IDS = {
  user: '11111111-1111-4111-8111-111111111111',
  manager: '22222222-2222-4222-8222-222222222222',
  adminAll: '33333333-3333-4333-8333-333333333333',
  adminAssigned: '44444444-4444-4444-8444-444444444444',
  superAdmin: '55555555-5555-4555-8555-555555555555',
  targetInScope: '66666666-6666-4666-8666-666666666666',
  targetOutOfScope: '77777777-7777-4777-8777-777777777777'
} as const

const usersMap = new Map<
  string,
  { id: string; role: 'user' | 'manager' | 'admin' | 'super_admin'; scope_mode: 'all' | 'assigned'; is_active: boolean }
>([
  [IDS.user, { id: IDS.user, role: 'user', scope_mode: 'all', is_active: true }],
  [IDS.manager, { id: IDS.manager, role: 'manager', scope_mode: 'all', is_active: true }],
  [IDS.adminAll, { id: IDS.adminAll, role: 'admin', scope_mode: 'all', is_active: true }],
  [IDS.adminAssigned, { id: IDS.adminAssigned, role: 'admin', scope_mode: 'assigned', is_active: true }],
  [IDS.superAdmin, { id: IDS.superAdmin, role: 'super_admin', scope_mode: 'all', is_active: true }],
  [IDS.targetInScope, { id: IDS.targetInScope, role: 'user', scope_mode: 'all', is_active: true }],
  [IDS.targetOutOfScope, { id: IDS.targetOutOfScope, role: 'user', scope_mode: 'all', is_active: true }]
])

const mockGetProjectById = vi.fn()
const mockGetProjectMemberRole = vi.fn()
const mockUpsertProjectMember = vi.fn(async (projectId: string, userId: string, roleInProject: string) => ({
  project_id: projectId,
  user_id: userId,
  role_in_project: roleInProject
}))
const mockRemoveProjectMember = vi.fn(async () => ({ removed: true }))
const mockCanAssignedAdminAccessProject = vi.fn()
const mockCanAccessUserInAssignedScope = vi.fn()
const mockListAssignableUsersForProject = vi.fn(async (input: Record<string, unknown>) => ({
  total: 1,
  limit: input.limit,
  offset: input.offset,
  users: [
    {
      id: IDS.targetInScope,
      name: 'Alice',
      email: 'alice@example.com',
      global_role: 'user'
    }
  ]
}))

vi.mock('../src/db.js', () => ({
  isUsingMemoryFallback: () => false,
  getUserById: vi.fn(async (id: string) => {
    const u = usersMap.get(id)
    if (!u) return null
    return {
      ...u,
      email: `${id}@example.com`,
      name: id,
      must_change_password: false,
      status: 'active'
    }
  }),
  getDeviceById: vi.fn(async (id: string) => ({
    id,
    user_id: id.replace('dev-', ''),
    revoked_at: null
  })),
  touchDevice: vi.fn(async () => {}),
  getProjectById: (...args: unknown[]) => mockGetProjectById(...(args as [string])),
  getProjectMemberRole: (...args: unknown[]) => mockGetProjectMemberRole(...(args as [string, string])),
  upsertProjectMember: (...args: unknown[]) => mockUpsertProjectMember(...(args as [string, string, string])),
  removeProjectMember: (...args: unknown[]) => mockRemoveProjectMember(...(args as [])),
  updateProjectById: vi.fn(async (id: string, updates: { name?: string }) => ({
    id,
    name: updates.name ?? 'Alpha',
    is_personal: false,
    updated_at: new Date()
  }))
}))

vi.mock('../src/services/scopeService.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/services/scopeService.js')>()
  return {
    ...actual,
    canAssignedAdminAccessProject: (...args: unknown[]) => mockCanAssignedAdminAccessProject(...(args as [])),
    canAccessUserInAssignedScope: (...args: unknown[]) => mockCanAccessUserInAssignedScope(...(args as [])),
    listAssignableUsersForProject: (...args: unknown[]) => mockListAssignableUsersForProject(...(args as [Record<string, unknown>]))
  }
})

import { createApp } from '../src/app.js'
import { signAccessToken } from '../src/services/authService.js'

function tok(userId: string, role: 'user' | 'manager' | 'admin' | 'super_admin'): string {
  return signAccessToken({ sub: userId, did: `dev-${userId}`, role }).token
}

describe('project members scope, legacy archived_at tolerance, and assignable-users routes', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockGetProjectById.mockResolvedValue({
      id: 'proj_1',
      name: 'Alpha',
      owner_id: null,
      is_personal: false,
      created_by: IDS.adminAll,
      updated_at: new Date()
    })
    mockGetProjectMemberRole.mockResolvedValue('manager')
    mockCanAssignedAdminAccessProject.mockResolvedValue(true)
    mockCanAccessUserInAssignedScope.mockResolvedValue(true)
  })

  it('blocks assigned-scope admin on out-of-scope project and out-of-scope target user with 403', async () => {
    const app = createApp()
    const assignedTok = tok(IDS.adminAssigned, 'admin')

    mockCanAssignedAdminAccessProject.mockResolvedValueOnce(false)
    const outProjRes = await request(app)
      .post('/api/projects/proj_1/members')
      .set('Authorization', `Bearer ${assignedTok}`)
      .send({ user_id: IDS.targetInScope })
    expect(outProjRes.status).toBe(403)

    mockCanAssignedAdminAccessProject.mockResolvedValueOnce(true)
    mockCanAccessUserInAssignedScope.mockResolvedValueOnce(false)
    const outUserRes = await request(app)
      .post('/api/projects/proj_1/members')
      .set('Authorization', `Bearer ${assignedTok}`)
      .send({ user_id: IDS.targetOutOfScope })
    expect(outUserRes.status).toBe(403)

    mockCanAssignedAdminAccessProject.mockResolvedValueOnce(true)
    mockCanAccessUserInAssignedScope.mockResolvedValueOnce(true)
    const okRes = await request(app)
      .post('/api/projects/proj_1/members')
      .set('Authorization', `Bearer ${assignedTok}`)
      .send({ user_id: IDS.targetInScope })
    expect(okRes.status).toBe(201)
  })

  it('allows POST and DELETE on a project with legacy archived_at set and blocks unauthorized callers with 403', async () => {
    const app = createApp()
    const adminTok = tok(IDS.adminAll, 'admin')
    mockGetProjectById.mockResolvedValue({
      id: 'proj_arch',
      name: 'Legacy Archived',
      owner_id: null,
      is_personal: false,
      archived_at: new Date(),
      created_by: IDS.adminAll,
      updated_at: new Date()
    })

    const unauthRes = await request(app)
      .post('/api/projects/proj_arch/members')
      .set('Authorization', `Bearer ${tok(IDS.user, 'user')}`)
      .send({ user_id: IDS.targetInScope })
    expect(unauthRes.status).toBe(403)

    mockCanAssignedAdminAccessProject.mockResolvedValueOnce(false)
    const outScopeRes = await request(app)
      .post('/api/projects/proj_arch/members')
      .set('Authorization', `Bearer ${tok(IDS.adminAssigned, 'admin')}`)
      .send({ user_id: IDS.targetInScope })
    expect(outScopeRes.status).toBe(403)

    const addRes = await request(app)
      .post('/api/projects/proj_arch/members')
      .set('Authorization', `Bearer ${adminTok}`)
      .send({ user_id: IDS.targetInScope })
    expect(addRes.status).toBe(201)

    const delRes = await request(app)
      .delete(`/api/projects/proj_arch/members/${IDS.targetInScope}`)
      .set('Authorization', `Bearer ${adminTok}`)
    expect(delRes.status).toBe(200)
  })

  it('ignores legacy archived field on PATCH /api/projects/:id without returning 400', async () => {
    const app = createApp()
    const adminTok = tok(IDS.adminAll, 'admin')
    const patchRes = await request(app)
      .patch('/api/projects/proj_1')
      .set('Authorization', `Bearer ${adminTok}`)
      .send({ archived: true })
    expect(patchRes.status).toBe(200)
  })

  it('keeps all-scope admin and project-manager rules working unchanged', async () => {
    const app = createApp()
    const allRes = await request(app)
      .post('/api/projects/proj_1/members')
      .set('Authorization', `Bearer ${tok(IDS.adminAll, 'admin')}`)
      .send({ user_id: IDS.targetOutOfScope })
    expect(allRes.status).toBe(201)

    const mgrRes = await request(app)
      .post('/api/projects/proj_1/members')
      .set('Authorization', `Bearer ${tok(IDS.manager, 'manager')}`)
      .send({ user_id: IDS.targetInScope })
    expect(mgrRes.status).toBe(201)
  })

  it('enforces role matrix, personal-project 400, and query params on GET /api/projects/:id/assignable-users', async () => {
    const app = createApp()

    expect(
      (
        await request(app)
          .get('/api/projects/proj_1/assignable-users')
          .set('Authorization', `Bearer ${tok(IDS.user, 'user')}`)
      ).status
    ).toBe(403)

    expect(
      (
        await request(app)
          .get('/api/projects/proj_1/assignable-users')
          .set('Authorization', `Bearer ${tok(IDS.manager, 'manager')}`)
      ).status
    ).toBe(403)

    const adminRes = await request(app)
      .get('/api/projects/proj_1/assignable-users?q=ali&limit=10&offset=0')
      .set('Authorization', `Bearer ${tok(IDS.adminAssigned, 'admin')}`)
    expect(adminRes.status).toBe(200)
    expect(mockListAssignableUsersForProject).toHaveBeenLastCalledWith({
      projectId: 'proj_1',
      viewerId: IDS.adminAssigned,
      viewerRole: 'admin',
      viewerScopeMode: 'assigned',
      q: 'ali',
      limit: 10,
      offset: 0
    })

    const saRes = await request(app)
      .get('/api/projects/proj_1/assignable-users')
      .set('Authorization', `Bearer ${tok(IDS.superAdmin, 'super_admin')}`)
    expect(saRes.status).toBe(200)

    mockGetProjectById.mockResolvedValueOnce({
      id: `personal_${IDS.user}`,
      name: 'Personal',
      owner_id: IDS.user,
      is_personal: true,
      created_by: IDS.user,
      updated_at: new Date()
    })
    const personalRes = await request(app)
      .get(`/api/projects/personal_${IDS.user}/assignable-users`)
      .set('Authorization', `Bearer ${tok(IDS.adminAll, 'admin')}`)
    expect(personalRes.status).toBe(400)
  })
})
