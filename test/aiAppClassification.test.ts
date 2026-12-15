import fs from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import request from 'supertest'

process.env.JWT_SECRET = 'test-secret-key-with-at-least-32-characters-long'
process.env.ENABLE_SUPER_ADMIN = 'true'

const IDS = {
  user: '11111111-1111-4111-8111-111111111111',
  manager: '22222222-2222-4222-8222-222222222222',
  adminAll: '33333333-3333-4333-8333-333333333333',
  adminAssigned: '44444444-4444-4444-8444-444444444444',
  superAdmin: '55555555-5555-4555-8555-555555555555'
} as const

const usersMap = new Map<
  string,
  { id: string; role: 'user' | 'manager' | 'admin' | 'super_admin'; scope_mode: 'all' | 'assigned' }
>([
  [IDS.user, { id: IDS.user, role: 'user', scope_mode: 'all' }],
  [IDS.manager, { id: IDS.manager, role: 'manager', scope_mode: 'all' }],
  [IDS.adminAll, { id: IDS.adminAll, role: 'admin', scope_mode: 'all' }],
  [IDS.adminAssigned, { id: IDS.adminAssigned, role: 'admin', scope_mode: 'assigned' }],
  [IDS.superAdmin, { id: IDS.superAdmin, role: 'super_admin', scope_mode: 'all' }]
])

const mockPoolQuery = vi.fn()
const mockClientQuery = vi.fn()
const mockClientRelease = vi.fn()
const mockRecordAuditLog = vi.fn(async () => {})

vi.mock('../src/db.js', () => ({
  isUsingMemoryFallback: () => false,
  getPool: () => ({
    query: (...args: unknown[]) => mockPoolQuery(...args),
    connect: async () => ({
      query: (...args: unknown[]) => mockClientQuery(...args),
      release: () => mockClientRelease()
    })
  }),
  getUserById: vi.fn(async (id: string) => {
    const u = usersMap.get(id)
    if (!u) return null
    return {
      ...u,
      email: `${id}@example.com`,
      name: id,
      is_active: true,
      must_change_password: false,
      status: 'active'
    }
  }),
  getDeviceById: vi.fn(async (id: string) => ({
    id,
    user_id: id.replace('dev-', ''),
    revoked_at: null
  })),
  touchDevice: vi.fn(async () => {})
}))

vi.mock('../src/services/auditService.js', () => ({
  recordAuditLog: (...args: unknown[]) => mockRecordAuditLog(...(args as [never]))
}))

import { createApp } from '../src/app.js'
import { signAccessToken } from '../src/services/authService.js'
import { normalizeAppName, isBrowserApp } from '../src/constants/browserApps.js'
import { clearAiAppClassificationCacheForTests } from '../src/services/aiAppClassificationService.js'
import { resetAiQuotaForTests, setAiProviderForTests } from '../src/services/aiProvider.js'

function tok(id: string, role: 'user' | 'manager' | 'admin' | 'super_admin'): string {
  return signAccessToken({ sub: id, did: `dev-${id}`, role }).token
}

describe('POST /api/ai/app-category-suggestions & auto-classification', () => {
  const mockGenerateText = vi.fn()

  beforeEach(() => {
    vi.clearAllMocks()
    clearAiAppClassificationCacheForTests()
    resetAiQuotaForTests()
    delete process.env.AI_APP_CONFIDENCE_THRESHOLD
    delete process.env.AI_DAILY_MAX_CALLS
    setAiProviderForTests({
      generateText: (...args) => mockGenerateText(...args)
    })
    mockPoolQuery.mockReset()
    mockClientQuery.mockReset()
    mockRecordAuditLog.mockResolvedValue(undefined)
  })

  afterEach(() => {
    setAiProviderForTests(null)
  })

  it('normalizes app names and identifies browser processes', () => {
    expect(normalizeAppName('  Code.EXE ')).toBe('code')
    expect(normalizeAppName('msedge.exe')).toBe('msedge')
    expect(normalizeAppName('')).toBeNull()
    expect(normalizeAppName('bad\nname')).toBeNull()
    expect(isBrowserApp('msedge')).toBe(true)
    expect(isBrowserApp('chrome')).toBe(true)
    expect(isBrowserApp('code')).toBe(false)
  })

  it('enforces role matrix (user and manager 403; admin and super_admin 200)', async () => {
    const app = createApp()

    expect(
      (
        await request(app)
          .post('/api/ai/app-category-suggestions')
          .set('Authorization', `Bearer ${tok(IDS.user, 'user')}`)
      ).status
    ).toBe(403)

    expect(
      (
        await request(app)
          .post('/api/ai/app-category-suggestions')
          .set('Authorization', `Bearer ${tok(IDS.manager, 'manager')}`)
      ).status
    ).toBe(403)

    mockPoolQuery.mockResolvedValueOnce({ rows: [] })
    const adminRes = await request(app)
      .post('/api/ai/app-category-suggestions')
      .set('Authorization', `Bearer ${tok(IDS.adminAll, 'admin')}`)
    expect(adminRes.status).toBe(200)
    expect(adminRes.body.counts.discovered).toBe(0)

    mockPoolQuery.mockResolvedValueOnce({ rows: [] })
    const superRes = await request(app)
      .post('/api/ai/app-category-suggestions')
      .set('Authorization', `Bearer ${tok(IDS.superAdmin, 'super_admin')}`)
    expect(superRes.status).toBe(200)
  })

  it('applies assigned-scope SQL filter for scoped admin', async () => {
    const app = createApp()
    mockPoolQuery.mockResolvedValueOnce({ rows: [] })

    const res = await request(app)
      .post('/api/ai/app-category-suggestions')
      .set('Authorization', `Bearer ${tok(IDS.adminAssigned, 'admin')}`)

    expect(res.status).toBe(200)
    expect(mockPoolQuery.mock.calls[0][0]).toContain('t.user_id = $1 OR u.admin_id = $1')
    expect(mockPoolQuery.mock.calls[0][1]).toEqual([IDS.adminAssigned])
  })

  it('does NOT consume AI quota or call AI provider for browser-only classifications', async () => {
    const app = createApp()
    process.env.AI_DAILY_MAX_CALLS = '1'
    resetAiQuotaForTests()

    mockPoolQuery
      .mockResolvedValueOnce({ rows: [{ app_name: 'msedge.exe' }, { app_name: 'Chrome.exe' }] })
      .mockResolvedValueOnce({ rows: [] })

    mockClientQuery
      .mockResolvedValueOnce({}) // BEGIN
      .mockResolvedValueOnce({ rows: [{ id: 'r1', target_value: 'chrome', category: 'neutral' }] })
      .mockResolvedValueOnce({ rows: [{ id: 'r2', target_value: 'msedge', category: 'neutral' }] })
      .mockResolvedValueOnce({}) // COMMIT

    const res = await request(app)
      .post('/api/ai/app-category-suggestions')
      .set('Authorization', `Bearer ${tok(IDS.adminAll, 'admin')}`)

    expect(res.status).toBe(200)
    expect(mockGenerateText).not.toHaveBeenCalled()
    expect(res.body.counts.saved_browsers).toBe(2)
    expect(res.body.counts.saved_ai).toBe(0)
    expect(mockRecordAuditLog).toHaveBeenCalledTimes(2)
  })

  it('protects existing rules (ON CONFLICT DO NOTHING), drops hallucinated apps, leaves low-confidence/unclassified unsaved, and sends no window_title', async () => {
    const app = createApp()
    mockPoolQuery
      .mockResolvedValueOnce({
        rows: [
          { app_name: 'VSCode.exe' }, // existing rule -> skipped
          { app_name: 'code.exe' },
          { app_name: 'mysteryapp.exe' },
          { app_name: 'maybeapp.exe' }
        ]
      })
      .mockResolvedValueOnce({
        rows: [{ target_value: 'vscode' }]
      })

    mockGenerateText.mockResolvedValueOnce({
      model: 'gemini-2.5-flash',
      text: JSON.stringify({
        items: [
          { app: 'code', category: 'productive', confidence: 0.95 },
          { app: 'mysteryapp', category: 'unclassified', confidence: 0.9 },
          { app: 'maybeapp', category: 'productive', confidence: 0.4 },
          { app: 'hallucinated_app', category: 'unproductive', confidence: 0.99 }
        ]
      })
    })

    mockClientQuery
      .mockResolvedValueOnce({}) // BEGIN
      .mockResolvedValueOnce({ rows: [{ id: 'rule-code', target_value: 'code', category: 'productive' }] })
      .mockResolvedValueOnce({}) // COMMIT

    const res = await request(app)
      .post('/api/ai/app-category-suggestions')
      .set('Authorization', `Bearer ${tok(IDS.adminAll, 'admin')}`)

    expect(res.status).toBe(200)
    expect(res.body.counts).toEqual({
      discovered: 4,
      skipped_existing: 1,
      saved_browsers: 0,
      saved_ai: 1,
      unclassified: 2
    })
    expect(res.body.saved).toEqual([
      { app_name: 'code', category: 'productive', source: 'ai_auto', confidence: 0.95 }
    ])
    expect(res.body.unclassified).toEqual([
      { app_name: 'maybeapp', reason: 'low_confidence', confidence: 0.4 },
      { app_name: 'mysteryapp', reason: 'unclassified', confidence: 0.9 }
    ])

    // Prompt contains only normalized unruled non-browser app names
    const promptCall = mockGenerateText.mock.calls[0][0] as { systemPrompt: string; userPrompt: string }
    expect(promptCall.systemPrompt).toContain('untrusted data')
    expect(promptCall.userPrompt).not.toContain('vscode')
    expect(promptCall.userPrompt).not.toContain('window_title')

    // Conflict-safe insert used
    const insertSql = String(mockClientQuery.mock.calls[1][0])
    expect(insertSql).toContain('ON CONFLICT (target_type, target_value) DO NOTHING')

    // Individual audit record written with app_name, assigned_category, source
    expect(mockRecordAuditLog).toHaveBeenCalledTimes(1)
    expect(mockRecordAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        actorId: IDS.adminAll,
        action: 'activity.category.auto_classify',
        targetType: 'activity_category_rule',
        targetId: 'rule-code',
        metadata: {
          app_name: 'code',
          assigned_category: 'productive',
          source: 'ai_auto',
          confidence: 0.95
        }
      })
    )
  })

  it('rolls back transaction if audit logging fails so no unaudited rule is committed', async () => {
    const app = createApp()
    mockPoolQuery
      .mockResolvedValueOnce({ rows: [{ app_name: 'code.exe' }] })
      .mockResolvedValueOnce({ rows: [] })

    mockGenerateText.mockResolvedValueOnce({
      model: 'gemini-2.5-flash',
      text: JSON.stringify({
        items: [{ app: 'code', category: 'productive', confidence: 0.95 }]
      })
    })

    mockClientQuery
      .mockResolvedValueOnce({}) // BEGIN
      .mockResolvedValueOnce({ rows: [{ id: 'rule-code', target_value: 'code', category: 'productive' }] })
      .mockResolvedValueOnce({}) // ROLLBACK

    mockRecordAuditLog.mockRejectedValueOnce(new Error('audit write failed'))

    const res = await request(app)
      .post('/api/ai/app-category-suggestions')
      .set('Authorization', `Bearer ${tok(IDS.adminAll, 'admin')}`)

    expect(res.status).toBe(500)
    const calls = mockClientQuery.mock.calls.map((c) => String(c[0]))
    expect(calls).toContain('BEGIN')
    expect(calls).toContain('ROLLBACK')
    expect(calls).not.toContain('COMMIT')
  })

  it('schema-aware check: every SQL column in aiAppClassificationService.ts exists in migrations', () => {
    const migrationsSrc = fs.readFileSync(
      path.resolve(__dirname, '../src/migrations/index.ts'),
      'utf8'
    )
    const serviceSrc = fs.readFileSync(
      path.resolve(__dirname, '../src/services/aiAppClassificationService.ts'),
      'utf8'
    )
    const sqlText = Array.from(serviceSrc.matchAll(/`([\s\S]*?)`/g))
      .map((m) => m[1])
      .join('\n')

    const allowedByAlias: Record<string, Set<string>> = {
      s: new Set(['app_name', 'started_at', 'entry_id']),
      t: new Set(['id', 'user_id', 'status', 'ended_at']),
      u: new Set(['id', 'admin_id'])
    }

    for (const [alias, cols] of Object.entries(allowedByAlias)) {
      for (const col of cols) {
        expect(migrationsSrc).toMatch(new RegExp(`\\b${col}\\b`))
      }
      const refs = Array.from(
        sqlText.matchAll(new RegExp(`\\b${alias}\\.([a-z_]+)\\b`, 'g'))
      ).map((m) => m[1])
      expect(refs.length).toBeGreaterThan(0)
      for (const r of refs) {
        expect(cols.has(r)).toBe(true)
      }
    }
  })
})
