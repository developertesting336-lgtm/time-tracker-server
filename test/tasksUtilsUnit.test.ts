import { describe, expect, it } from 'vitest'
import {
  canTransitionTaskStatus,
  computeTaskElapsedSeconds,
  computeTaskVariance,
  computeUnassignedSeconds
} from '../src/services/tasksService.js'

describe('tasksService pure helpers', () => {
  it('computes variance and over_estimate when estimate > 0', () => {
    expect(computeTaskVariance(3600, 1800)).toEqual({
      variance_seconds: -1800,
      variance_pct: -50,
      over_estimate: false
    })

    expect(computeTaskVariance(3600, 3600)).toEqual({
      variance_seconds: 0,
      variance_pct: 0,
      over_estimate: false
    })

    expect(computeTaskVariance(3600, 5400)).toEqual({
      variance_seconds: 1800,
      variance_pct: 50,
      over_estimate: true
    })
  })

  it('treats estimated_seconds === 0 as no estimate and never flags over_estimate', () => {
    expect(computeTaskVariance(0, 7200)).toEqual({
      variance_seconds: 7200,
      variance_pct: null,
      over_estimate: false
    })
  })

  it('enforces status transition permissions for admins, assignees, and others', () => {
    expect(canTransitionTaskStatus('admin', false, 'completed', 'pending')).toEqual({ ok: true })
    expect(canTransitionTaskStatus('super_admin', false, 'pending', 'completed')).toEqual({ ok: true })

    expect(canTransitionTaskStatus('user', true, 'pending', 'in_progress')).toEqual({ ok: true })
    expect(canTransitionTaskStatus('user', true, 'in_progress', 'completed')).toEqual({ ok: true })

    const revert = canTransitionTaskStatus('user', true, 'completed', 'pending')
    expect(revert.ok).toBe(false)

    const nonAssignee = canTransitionTaskStatus('user', false, 'pending', 'completed')
    expect(nonAssignee.ok).toBe(false)

    const manager = canTransitionTaskStatus('manager', false, 'pending', 'completed')
    expect(manager.ok).toBe(false)
  })

  it('computes elapsed_seconds from first session to completed_at or last session end', () => {
    expect(computeTaskElapsedSeconds(null, null, null)).toBe(0)
    expect(
      computeTaskElapsedSeconds(
        '2026-12-09T09:00:00.000Z',
        '2026-12-09T11:30:00.000Z',
        null
      )
    ).toBe(9000)
    expect(
      computeTaskElapsedSeconds(
        '2026-12-09T09:00:00.000Z',
        '2026-12-09T11:30:00.000Z',
        '2026-12-09T12:00:00.000Z'
      )
    ).toBe(10800)
  })

  it('computes unassigned_seconds floored at 0', () => {
    expect(computeUnassignedSeconds(3600, 1200)).toBe(2400)
    expect(computeUnassignedSeconds(1000, 1500)).toBe(0)
  })
})
