import { describe, expect, it, vi, beforeEach } from 'vitest'

const mockClientQuery = vi.fn()
const mockClientRelease = vi.fn()
const mockConnect = vi.fn(async () => ({
  query: mockClientQuery,
  release: mockClientRelease
}))

const mockRecordAuditLog = vi.fn(async () => {})

vi.mock('../src/db.js', () => ({
  getPool: () => ({
    query: vi.fn(),
    connect: mockConnect
  })
}))

vi.mock('../src/services/auditService.js', () => ({
  recordAuditLog: (...args: unknown[]) => mockRecordAuditLog(...args)
}))

import {
  deleteProject,
  ProjectAdminServiceError
} from '../src/services/projectsAdminService.js'

describe('projectsAdminService assigned-scope enforcement', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('rejects DELETE with 403 when project is outside assigned admin scope', async () => {
    mockClientQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('FOR UPDATE')) {
        return {
          rowCount: 1,
          rows: [
            {
              id: 'proj_other',
              name: 'Other Project',
              is_personal: false,
              created_by: 'other-admin'
            }
          ]
        }
      }
      if (sql.includes('FROM project_members')) {
        return { rowCount: 0, rows: [] }
      }
      return { rowCount: 0, rows: [] }
    })

    await expect(
      deleteProject({
        projectId: 'proj_other',
        actorId: 'assigned-admin',
        actorRole: 'admin',
        actorScopeMode: 'assigned'
      })
    ).rejects.toMatchObject<Partial<ProjectAdminServiceError>>({
      status: 403
    })

    expect(mockRecordAuditLog).not.toHaveBeenCalled()
  })
})
