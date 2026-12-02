// Mocked unit tests for Phase 2 Super Admin routes, middleware, and scopeService.
// Never connects to DATABASE_URL.

import { describe, it, expect, vi, beforeEach } from 'vitest'
import request from 'supertest'

const mockPoolQuery = vi.fn()
const mockPoolConnect = vi.fn()
let mockMemoryFallback = false

vi.mock('../src/db.js', () => ({
  getPool: () => (mockMemoryFallback ? null : { query: mockPoolQuery, connect: mockPoolConnect }),
  isUsingMemoryFallback: () => mockMemoryFallback,
  getDeviceById: vi.fn(async (did: string) => ({
    id: did,
    user_id: currentAuthUser.id,
    device_name: 'test-dev',
    platform: 'win32',
    hostname: 'host',
    token_hash: 'hash',
    revoked_at: null,
    created_at: new Date(),
    last_seen_at: new Date()
  })),
  getUserById: vi.fn(async () => currentAuthUser),
  touchDevice: vi.fn(async () => {}),
  getAllEntries: vi.fn(async () => []),
  getAllProjects: vi.fn(async () => []),
  upsertTimeEntries: vi.fn(async () => ({ accepted_ids: [], rejected: [], flagged: [] }))
}))

let currentAuthUser: any = {
  id: '00000000-0000-4000-8000-000000000001',
  email: 'super@test.local',
  name: 'Super',
  role: 'super_admin',
  is_active: true,
  must_change_password: false,
  status: 'active',
  scope_mode: 'all'
}

import { createApp } from '../src/app.js'
import { signAccessToken } from '../src/services/authService.js'
import { escapeLikePattern, canAccessUserInAssignedScope } from '../src/services/scopeService.js'

describe('Phase 2 Super Admin unit tests (mocked)', () => {
  beforeEach(() => {
    process.env.JWT_SECRET = 'unit-test-jwt-secret-must-be-at-least-32-chars'
    process.env.ENABLE_SUPER_ADMIN = 'true'
    mockMemoryFallback = false
    mockPoolQuery.mockReset()
    mockPoolConnect.mockReset()
    currentAuthUser = {
      id: '00000000-0000-4000-8000-000000000001',
      email: 'super@test.local',
      name: 'Super',
      role: 'super_admin',
      is_active: true,
      must_change_password: false,
      status: 'active',
      scope_mode: 'all'
    }
  })

  it('unmounts /api/super-admin and /api/admins when ENABLE_SUPER_ADMIN is not true', async () => {
    process.env.ENABLE_SUPER_ADMIN = 'false'
    const app = createApp()
    const { token: superToken } = signAccessToken({
      sub: currentAuthUser.id,
      role: 'super_admin',
      did: '00000000-0000-4000-8000-000000000099'
    })
    const resSuper1 = await request(app)
      .get('/api/super-admin/dashboard')
      .set('Authorization', `Bearer ${superToken}`)
    expect(resSuper1.status).toBe(403)

    currentAuthUser = { ...currentAuthUser, role: 'admin' }
    const { token: adminToken } = signAccessToken({
      sub: currentAuthUser.id,
      role: 'admin',
      did: '00000000-0000-4000-8000-000000000099'
    })
    const res1 = await request(app)
      .get('/api/super-admin/dashboard')
      .set('Authorization', `Bearer ${adminToken}`)
    const res2 = await request(app).get('/api/admins').set('Authorization', `Bearer ${adminToken}`)
    expect(res1.status).toBe(404)
    expect(res2.status).toBe(404)
  })

  it('enforces exact super_admin role (admin, manager, employee get 403)', async () => {
    const app = createApp()
    for (const role of ['admin', 'manager', 'employee'] as const) {
      currentAuthUser = { ...currentAuthUser, role }
      const { token } = signAccessToken({
        sub: currentAuthUser.id,
        role,
        did: '00000000-0000-4000-8000-000000000099'
      })
      const res = await request(app)
        .get('/api/super-admin/dashboard')
        .set('Authorization', `Bearer ${token}`)
      expect(res.status).toBe(403)

      const adminRes = await request(app)
        .get('/api/admins')
        .set('Authorization', `Bearer ${token}`)
      expect(adminRes.status).toBe(403)
    }
  })

  it('returns 503 on in-memory fallback for super-admin endpoints', async () => {
    mockMemoryFallback = true
    const app = createApp()
    const { token } = signAccessToken({
      sub: currentAuthUser.id,
      role: 'super_admin',
      did: '00000000-0000-4000-8000-000000000099'
    })
    const res = await request(app)
      .get('/api/super-admin/dashboard')
      .set('Authorization', `Bearer ${token}`)
    expect(res.status).toBe(503)
  })

  it('rejects scope_mode=assigned on PATCH /api/admins/:id with 400', async () => {
    const app = createApp()
    const { token } = signAccessToken({
      sub: currentAuthUser.id,
      role: 'super_admin',
      did: '00000000-0000-4000-8000-000000000099'
    })
    const res = await request(app)
      .patch('/api/admins/00000000-0000-4000-8000-000000000002')
      .set('Authorization', `Bearer ${token}`)
      .send({ scope_mode: 'assigned' })
    expect(res.status).toBe(400)
    expect(res.body.error).toContain('assigned')
  })

  it('rejects role=super_admin on PATCH /api/super-admin/users/:id via Zod', async () => {
    const app = createApp()
    const { token } = signAccessToken({
      sub: currentAuthUser.id,
      role: 'super_admin',
      did: '00000000-0000-4000-8000-000000000099'
    })
    const res = await request(app)
      .patch('/api/super-admin/users/00000000-0000-4000-8000-000000000002')
      .set('Authorization', `Bearer ${token}`)
      .send({ role: 'super_admin' })
    expect(res.status).toBe(400)
  })

  it('escapes LIKE wildcards and enforces opt-in assigned scope narrowing', async () => {
    expect(escapeLikePattern('100%_test\\name')).toBe('100\\%\\_test\\\\name')

    // scope_mode 'all' does not query DB
    await expect(canAccessUserInAssignedScope('adm-1', 'admin', 'emp-1', 'all')).resolves.toBe(true)
    expect(mockPoolQuery).not.toHaveBeenCalled()

    // super_admin is never scoped even if assigned passed
    await expect(
      canAccessUserInAssignedScope('sup-1', 'super_admin', 'emp-1', 'assigned')
    ).resolves.toBe(true)
    expect(mockPoolQuery).not.toHaveBeenCalled()

    // admin with scope_mode 'assigned' narrows to assigned users
    mockPoolQuery.mockResolvedValueOnce({ rowCount: 0 })
    await expect(
      canAccessUserInAssignedScope('adm-1', 'admin', 'emp-other', 'assigned')
    ).resolves.toBe(false)
    expect(mockPoolQuery).toHaveBeenCalledTimes(1)
  })
})
