// Mocked unit tests for canViewScreenshot across all UserRole values.
// Does not connect to any database.

import { describe, it, expect, vi, beforeEach } from 'vitest'

const mockQuery = vi.fn()

vi.mock('../src/db.js', () => ({
  getPool: () => ({ query: mockQuery })
}))

import { canViewScreenshot } from '../src/services/screenshotsService.js'

describe('canViewScreenshot (mocked)', () => {
  beforeEach(() => {
    mockQuery.mockReset()
  })

  it('allows admin to view any user without querying project_members', async () => {
    await expect(canViewScreenshot('admin-1', 'admin', 'emp-1')).resolves.toBe(true)
    expect(mockQuery).not.toHaveBeenCalled()
  })

  it('allows super_admin to view any user without querying project_members', async () => {
    await expect(canViewScreenshot('super-1', 'super_admin', 'emp-1')).resolves.toBe(true)
    expect(mockQuery).not.toHaveBeenCalled()
  })

  it('allows employee to view only their own screenshots', async () => {
    await expect(canViewScreenshot('emp-1', 'employee', 'emp-1')).resolves.toBe(true)
    await expect(canViewScreenshot('emp-1', 'employee', 'emp-2')).resolves.toBe(false)
    expect(mockQuery).not.toHaveBeenCalled()
  })

  it('allows manager only when target user shares a managed project', async () => {
    mockQuery.mockResolvedValueOnce({ rowCount: 1 })
    await expect(canViewScreenshot('mgr-1', 'manager', 'emp-1')).resolves.toBe(true)
    expect(mockQuery).toHaveBeenCalledTimes(1)

    mockQuery.mockResolvedValueOnce({ rowCount: 0 })
    await expect(canViewScreenshot('mgr-1', 'manager', 'emp-other')).resolves.toBe(false)
    expect(mockQuery).toHaveBeenCalledTimes(2)
  })
})
