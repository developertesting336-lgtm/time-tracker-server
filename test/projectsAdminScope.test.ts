import { describe, expect, it, vi, beforeEach } from 'vitest'

const mockQuery = vi.fn()
const mockClientQuery = vi.fn()
const mockClientRelease = vi.fn()
const mockConnect = vi.fn(async () => ({
  query: mockClientQuery,
  release: mockClientRelease
}))

const mockGetProjectById = vi.fn()
const mockUpdateProjectById = vi.fn()
const mockRecordAuditLog = vi.fn(async () => {})

vi.mock('../src/db.js', () => ({
  getPool: () => ({
    query: mockQuery,
    connect: mockConnect
  }),
  getProjectById: (...args: unknown[]) => mockGetProjectById(...args),
  updateProjectById: (...args: unknown[]) => mockUpdateProjectById(...args)
}))

vi.mock('../src/services/auditService.js', () => ({
  recordAuditLog: (...args: unknown[]) => mockRecordAuditLog(...args)
}))

import {
  deleteProject,
  ProjectAdminServiceError,
  setProjectArchived
} from '../src/services/projectsAdminService.js'

describe('projectsAdminService assigned-scope enforcement', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('rejects archive/restore with 403 when project is outside assigned admin scope', async () => {
    mockGetProjectById.mockResolvedValue({
      id: 'proj_other',
      name: 'Other Project',
      owner_id: null,
      is_personal: false,
      archived_at: null,
      created_by: 'other-admin',
      updated_at: new Date()
    })
    mockQuery.mockResolvedValue({ rowCount: 0, rows: [] })

    await expect(
      setProjectArchived({
        projectId: 'proj_other',
        archived: true,
        actorId: 'assigned-admin',
        actorRole: 'admin',
        actorScopeMode: 'assigned'
      })
    ).rejects.toMatchObject<Partial<ProjectAdminServiceError>>({
      status: 403
    })

    await expect(
      setProjectArchived({
        projectId: 'proj_other',
        archived: false,
        actorId: 'assigned-admin',
        actorRole: 'admin',
        actorScopeMode: 'assigned'
      })
    ).rejects.toMatchObject<Partial<ProjectAdminServiceError>>({
      status: 403
    })

    expect(mockUpdateProjectById).not.toHaveBeenCalled()
    expect(mockRecordAuditLog).not.toHaveBeenCalled()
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
