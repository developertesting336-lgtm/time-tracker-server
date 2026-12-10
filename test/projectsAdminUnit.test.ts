import { describe, expect, it } from 'vitest'
import * as fs from 'fs'
import * as path from 'path'
import {
  canHardDeleteProject,
  filterArchivedProjects,
  isPersonalProjectId,
  isValidProjectName,
  normalizeProjectName
} from '../src/services/projectsAdminService.js'

describe('projectsAdminService pure helpers', () => {
  it('normalizes and validates project names', () => {
    expect(normalizeProjectName('  Client Alpha  ')).toBe('Client Alpha')
    expect(isValidProjectName('  Client Alpha  ')).toBe(true)
    expect(isValidProjectName('   ')).toBe(false)
    expect(isValidProjectName('')).toBe(false)
    expect(isValidProjectName('a'.repeat(120))).toBe(true)
    expect(isValidProjectName('a'.repeat(121))).toBe(false)
  })

  it('enforces hard delete rules (no entries, no tasks, never personal)', () => {
    expect(canHardDeleteProject(0, 0, false)).toEqual({ allowed: true })
    expect(canHardDeleteProject(1, 0, false)).toEqual({
      allowed: false,
      reason: 'Has time entries or tasks. Archive it instead.'
    })
    expect(canHardDeleteProject(0, 2, false)).toEqual({
      allowed: false,
      reason: 'Has time entries or tasks. Archive it instead.'
    })
    expect(canHardDeleteProject(0, 0, true)).toEqual({
      allowed: false,
      reason: 'Personal projects cannot be deleted'
    })
  })

  it('detects personal project IDs', () => {
    expect(isPersonalProjectId('personal_abc-123')).toBe(true)
    expect(isPersonalProjectId('proj_internal')).toBe(false)
  })

  it('filters archived vs active vs all projects', () => {
    const items = [
      { id: 'p1', archived: false },
      { id: 'p2', archived: true },
      { id: 'p3', archived_at: null },
      { id: 'p4', archived_at: '2026-01-01T00:00:00Z' }
    ]

    expect(filterArchivedProjects(items, 'active').map((p) => p.id)).toEqual(['p1', 'p3'])
    expect(filterArchivedProjects(items, 'archived').map((p) => p.id)).toEqual(['p2', 'p4'])
    expect(filterArchivedProjects(items, 'all').map((p) => p.id)).toEqual(['p1', 'p2', 'p3', 'p4'])
  })

  it('uses duration_ms (and never non-existent duration_seconds) matching reportsService', () => {
    const src = fs.readFileSync(
      path.resolve(__dirname, '../src/services/projectsAdminService.ts'),
      'utf8'
    )
    expect(src).not.toContain('duration_seconds')
    expect(src).toContain("SUM(duration_ms) FILTER (WHERE status = 'stopped' AND ended_at IS NOT NULL)")
  })
})
