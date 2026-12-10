import { describe, expect, it, vi } from 'vitest'
import { getEmployeeProjectBreakdown, resolveOptionalDateRange } from '../src/services/projectBreakdownService.js'
import {
  appendAssignedUserScopeCondition,
  appendProjectScopeCondition,
  listAssignableUsersForProject
} from '../src/services/scopeService.js'

const mockQuery = vi.fn(async () => ({
  rows: [{ total: '0', grand_total_duration_ms: '0', grand_open_entries_count: '0' }]
}))

vi.mock('../src/db.js', () => ({
  getPool: () => ({
    query: (...args: unknown[]) => mockQuery(...(args as []))
  })
}))

describe('projectBreakdownService pure helpers & scopeService', () => {
  it('returns null bounds when from and to are omitted (all time)', () => {
    const res = resolveOptionalDateRange(undefined, undefined, 'UTC')
    expect(res).toEqual({ ok: true, range: { from: null, to: null } })
  })

  it('rejects invalid timezone and inverted ranges', () => {
    const badTz = resolveOptionalDateRange(undefined, undefined, 'Invalid/Zone')
    expect(badTz.ok).toBe(false)

    const inverted = resolveOptionalDateRange('2026-12-10', '2026-12-01', 'UTC')
    expect(inverted.ok).toBe(false)
  })

  it('parses date-only from/to in the supplied timezone', () => {
    const res = resolveOptionalDateRange('2026-12-01', '2026-12-01', 'Asia/Kolkata')
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.range.from?.toISOString()).toBe('2026-11-30T18:30:00.000Z')
      expect(res.range.to?.toISOString()).toBe('2026-12-01T18:29:59.999Z')
    }
  })

  it('rejects only-from or only-to with from and to must be provided together', () => {
    expect(resolveOptionalDateRange('2026-12-01', undefined, 'UTC')).toEqual({
      ok: false,
      error: 'from and to must be provided together'
    })
    expect(resolveOptionalDateRange(undefined, '2026-12-10', 'UTC')).toEqual({
      ok: false,
      error: 'from and to must be provided together'
    })
  })

  it('builds assigned-admin user scope condition only for assigned admins', () => {
    const cAssigned: string[] = []
    const pAssigned: unknown[] = []
    appendAssignedUserScopeCondition(cAssigned, pAssigned, 't.user_id', 'u.admin_id', 'adm-1', 'admin', 'assigned')
    expect(cAssigned).toEqual(['(t.user_id = $1 OR u.admin_id = $1)'])
    expect(pAssigned).toEqual(['adm-1'])

    const cAll: string[] = []
    const pAll: unknown[] = []
    appendAssignedUserScopeCondition(cAll, pAll, 't.user_id', 'u.admin_id', 'adm-1', 'admin', 'all')
    expect(cAll).toHaveLength(0)
  })

  it('includes user restriction in getEmployeeProjectBreakdown for assigned admin and omits it for scope all', async () => {
    mockQuery.mockClear()
    await getEmployeeProjectBreakdown({
      viewerId: 'adm-1',
      viewerRole: 'admin',
      viewerScopeMode: 'assigned',
      from: null,
      to: null,
      limit: 10,
      offset: 0
    })
    const assignedSql = String((mockQuery.mock.calls[0] as unknown[])[0])
    expect(assignedSql).toContain('(t.user_id = $2 OR u.admin_id = $2)')
    expect(assignedSql).toContain('p.created_by = $1')

    mockQuery.mockClear()
    await getEmployeeProjectBreakdown({
      viewerId: 'adm-1',
      viewerRole: 'admin',
      viewerScopeMode: 'all',
      from: null,
      to: null,
      limit: 10,
      offset: 0
    })
    const allSql = String((mockQuery.mock.calls[0] as unknown[])[0])
    expect(allSql).not.toContain('u.admin_id')
  })

  it('builds project scope conditions per role and scope_mode', () => {
    const cAll: string[] = []
    const pAll: unknown[] = []
    appendProjectScopeCondition(cAll, pAll, 'p', 'adm-1', 'admin', 'all', true)
    expect(cAll).toHaveLength(0)

    const cAssigned: string[] = []
    const pAssigned: unknown[] = []
    appendProjectScopeCondition(cAssigned, pAssigned, 'p', 'adm-1', 'admin', 'assigned', true)
    expect(cAssigned[0]).toContain('p.created_by = $1')
    expect(cAssigned[0]).toContain('pm_u.admin_id = $1')
    expect(pAssigned).toEqual(['adm-1'])

    const cMgr: string[] = []
    const pMgr: unknown[] = []
    appendProjectScopeCondition(cMgr, pMgr, 'p', 'mgr-1', 'manager', 'all', true)
    expect(cMgr[0]).toContain("pm.role_in_project = 'manager'")
    expect(pMgr).toEqual(['mgr-1'])
  })

  it('builds listAssignableUsersForProject SQL with NOT EXISTS, role restriction, assigned scope, search, and paging params', async () => {
    mockQuery.mockReset()
    mockQuery
      .mockResolvedValueOnce({ rows: [{ total: '1' }] })
      .mockResolvedValueOnce({ rows: [{ id: 'u-1', name: 'Alice', email: 'alice@x.com', global_role: 'user' }] })

    const res = await listAssignableUsersForProject({
      projectId: 'proj_1',
      viewerId: 'adm-1',
      viewerRole: 'admin',
      viewerScopeMode: 'assigned',
      q: 'ali%_\\',
      limit: 10,
      offset: 20
    })

    expect(res.total).toBe(1)
    expect(res.users).toHaveLength(1)
    const countCall = mockQuery.mock.calls[0] as unknown[]
    const rowsCall = mockQuery.mock.calls[1] as unknown[]
    const sql = String(rowsCall[0])
    expect(sql).toContain('NOT EXISTS')
    expect(sql).toContain('pm.project_id = $1 AND pm.user_id = u.id')
    expect(sql).toContain("u.role IN ('user', 'manager')")
    expect(sql).toContain('(u.id = $2 OR u.admin_id = $2)')
    expect(sql).toContain("(u.name ILIKE $3 ESCAPE '\\' OR u.email ILIKE $3 ESCAPE '\\')")
    expect(sql).toContain('LIMIT $4 OFFSET $5')
    expect(countCall[1]).toEqual(['proj_1', 'adm-1', '%ali\\%\\_\\\\%'])
    expect(rowsCall[1]).toEqual(['proj_1', 'adm-1', '%ali\\%\\_\\\\%', 10, 20])
  })
})
