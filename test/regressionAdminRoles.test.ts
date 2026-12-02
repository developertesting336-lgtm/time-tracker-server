import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import request from 'supertest'

process.env.JWT_SECRET = 'test-secret-key-with-at-least-32-characters-long'

const ADMIN_ID = '11111111-1111-4111-8111-111111111111'
const MANAGER_ID = '66666666-6666-6666-8666-666666666666'
const EMP_ID = '22222222-2222-4222-8222-222222222222'

const users: Record<string, any> = {
  [ADMIN_ID]: {
    id: ADMIN_ID,
    email: 'admin@example.com',
    name: 'Admin',
    role: 'admin',
    is_active: true,
    must_change_password: false
  },
  [MANAGER_ID]: {
    id: MANAGER_ID,
    email: 'manager@example.com',
    name: 'Manager',
    role: 'manager',
    is_active: true,
    must_change_password: false
  },
  [EMP_ID]: {
    id: EMP_ID,
    email: 'emp@example.com',
    name: 'Employee',
    role: 'employee',
    is_active: true,
    must_change_password: false
  }
}

vi.mock('../src/db.js', () => ({
  isUsingMemoryFallback: vi.fn(() => false),
  getUserById: vi.fn(async (id: string) => users[id] ?? null),
  getDeviceById: vi.fn(async (id: string) => {
    const userId = id === 'dev-admin' ? ADMIN_ID : id === 'dev-manager' ? MANAGER_ID : EMP_ID
    return { id, user_id: userId, revoked_at: null }
  }),
  touchDevice: vi.fn(async () => {}),
  getAllEntries: vi.fn(async () => []),
  getAllProjectsForAdmin: vi.fn(async () => []),
  getAllProjects: vi.fn(async () => []),
  getProjectsForUser: vi.fn(async () => [])
}))

vi.mock('../src/services/screenshotsService.js', () => ({
  getUserScreenshotSettings: vi.fn(async (_userId: string) => ({
    enabled: true,
    interval_minutes: 10,
    consent_version_required: 1,
    consent_accepted: true,
    stored_count: 0,
    max_per_user: 10
  })),
  canViewScreenshot: vi.fn(async (_viewerId: string, viewerRole: string, _targetId: string) => {
    return viewerRole === 'admin' || viewerRole === 'manager' || viewerRole === 'super_admin'
  }),
  createOrReuseScreenshotRequest: vi.fn(async ({ userId, requestedBy }) => ({
    created: true,
    request: {
      id: '55555555-5555-4555-8555-555555555555',
      user_id: userId,
      requested_by: requestedBy,
      status: 'pending',
      failure_reason: null,
      created_at: new Date(),
      expires_at: new Date(Date.now() + 60_000),
      completed_at: null,
      screenshot_id: null
    }
  })),
  logScreenshotAccess: vi.fn(async () => {}),
  listScreenshots: vi.fn(async (_filter: any) => ({ items: [], total: 0 }))
}))

import { createApp } from '../src/app.js'
import { signAccessToken } from '../src/services/authService.js'

function shape(body: any): object {
  return Object.fromEntries(
    Object.keys(body).sort().map((k) => {
      const v = body[k]
      if (Array.isArray(v)) return [k, 'array']
      if (v === null) return [k, 'null']
      return [k, typeof v]
    })
  )
}

describe('regression: admin / manager / employee consistent status codes and response shapes', () => {
  const app = createApp()
  let adminToken: string
  let managerToken: string
  let empToken: string

  beforeEach(() => {
    adminToken = signAccessToken({ sub: ADMIN_ID, role: 'admin', did: 'dev-admin' }).token
    managerToken = signAccessToken({ sub: MANAGER_ID, role: 'manager', did: 'dev-manager' }).token
    empToken = signAccessToken({ sub: EMP_ID, role: 'employee', did: 'dev-emp' }).token
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  const roles = [
    { name: 'admin', token: () => adminToken },
    { name: 'manager', token: () => managerToken },
    { name: 'employee', token: () => empToken }
  ]

  it('GET /entries returns 200 and identical response shape for admin, manager and employee', async () => {
    const results = []
    for (const r of roles) {
      const res = await request(app)
        .get('/api/entries')
        .set('Authorization', `Bearer ${r.token()}`)
      expect(res.status).toBe(200)
      results.push({ name: r.name, status: res.status, shape: shape(res.body) })
    }
    expect(results[0].status).toBe(results[1].status)
    expect(results[1].status).toBe(results[2].status)
    expect(results[0].shape).toEqual(results[1].shape)
    expect(results[1].shape).toEqual(results[2].shape)
  })

  it('GET /projects returns 200 and identical response shape for admin, manager and employee', async () => {
    const results = []
    for (const r of roles) {
      const res = await request(app)
        .get('/api/projects')
        .set('Authorization', `Bearer ${r.token()}`)
      expect(res.status).toBe(200)
      results.push({ name: r.name, status: res.status, shape: shape(res.body) })
    }
    expect(results[0].status).toBe(results[1].status)
    expect(results[1].status).toBe(results[2].status)
    expect(results[0].shape).toEqual(results[1].shape)
    expect(results[1].shape).toEqual(results[2].shape)
  })

  it('GET /projects/mine returns 200 and identical response shape for admin, manager and employee', async () => {
    const results = []
    for (const r of roles) {
      const res = await request(app)
        .get('/api/projects/mine')
        .set('Authorization', `Bearer ${r.token()}`)
      expect(res.status).toBe(200)
      results.push({ name: r.name, status: res.status, shape: shape(res.body) })
    }
    expect(results[0].status).toBe(results[1].status)
    expect(results[1].status).toBe(results[2].status)
    expect(results[0].shape).toEqual(results[1].shape)
    expect(results[1].shape).toEqual(results[2].shape)
  })

  it('GET /screenshots/settings returns 200 and identical response shape for admin, manager and employee', async () => {
    const results = []
    for (const r of roles) {
      const res = await request(app)
        .get('/api/screenshots/settings')
        .set('Authorization', `Bearer ${r.token()}`)
      expect(res.status).toBe(200)
      results.push({ name: r.name, status: res.status, shape: shape(res.body) })
    }
    expect(results[0].status).toBe(results[1].status)
    expect(results[1].status).toBe(results[2].status)
    expect(results[0].shape).toEqual(results[1].shape)
    expect(results[1].shape).toEqual(results[2].shape)
  })

  it('POST /screenshots/requests role gating is consistent: admin=201, manager=201, employee=403', async () => {
    const adminRes = await request(app)
      .post('/api/screenshots/requests')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ user_id: EMP_ID })
    expect(adminRes.status).toBe(201)
    expect(adminRes.body).toHaveProperty('request')

    const managerRes = await request(app)
      .post('/api/screenshots/requests')
      .set('Authorization', `Bearer ${managerToken}`)
      .send({ user_id: EMP_ID })
    expect(managerRes.status).toBe(201)
    expect(managerRes.body).toHaveProperty('request')

    const empRes = await request(app)
      .post('/api/screenshots/requests')
      .set('Authorization', `Bearer ${empToken}`)
      .send({ user_id: EMP_ID })
    expect(empRes.status).toBe(403)
    expect(empRes.body).toHaveProperty('error')
  })

  it('GET /screenshots list returns 200 and identical response shape for admin, manager and employee', async () => {
    const query = '?from=2026-05-01&to=2026-05-07'
    const results = []
    for (const r of roles) {
      const res = await request(app)
        .get(`/api/screenshots${query}`)
        .set('Authorization', `Bearer ${r.token()}`)
      expect(res.status).toBe(200)
      results.push({ name: r.name, status: res.status, shape: shape(res.body) })
    }
    expect(results[0].status).toBe(results[1].status)
    expect(results[1].status).toBe(results[2].status)
    expect(results[0].shape).toEqual(results[1].shape)
    expect(results[1].shape).toEqual(results[2].shape)
  })
})