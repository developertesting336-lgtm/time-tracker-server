import { describe, it, expect } from 'vitest'
import { parseUtcDateRange } from '../src/services/reportsService.js'

describe('parseUtcDateRange', () => {
  it('parses date-only strings as full UTC day bounds', () => {
    const res = parseUtcDateRange('2026-11-01', '2026-11-10')
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.from.toISOString()).toBe('2026-11-01T00:00:00.000Z')
      expect(res.to.toISOString()).toBe('2026-11-10T23:59:59.999Z')
    }
  })

  it('rejects ranges exceeding 366 days and inverted ranges', () => {
    const tooLong = parseUtcDateRange('2025-01-01', '2026-11-27')
    expect(tooLong.ok).toBe(false)

    const inverted = parseUtcDateRange('2026-11-10', '2026-11-01')
    expect(inverted.ok).toBe(false)
  })

  it('converts date-only strings in IANA tz (+05:30) and rejects invalid tz', () => {
    const ist = parseUtcDateRange('2026-11-30', '2026-11-30', 'Asia/Kolkata')
    expect(ist.ok).toBe(true)
    if (ist.ok) {
      expect(ist.from.toISOString()).toBe('2026-11-29T18:30:00.000Z')
      expect(ist.to.toISOString()).toBe('2026-11-30T18:29:59.999Z')
    }

    const badTz = parseUtcDateRange('2026-11-30', '2026-11-30', 'Invalid/Timezone_XYZ')
    expect(badTz.ok).toBe(false)
  })
})
