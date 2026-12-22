import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createMeetLink } from '../src/services/meetService.js'

describe('meetService', () => {
  const originalEnv = { ...process.env }

  beforeEach(() => {
    process.env.GOOGLE_CLIENT_ID = 'test-client-id'
    process.env.GOOGLE_CLIENT_SECRET = 'test-client-secret'
    process.env.GOOGLE_REFRESH_TOKEN = 'test-refresh-token'
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    process.env = { ...originalEnv }
  })

  it('creates and returns a valid Google Meet URI from mocked Google APIs', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ access_token: 'tok-123' }), { status: 200 })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ meetingUri: 'https://meet.google.com/abc-defg-hij' }), {
          status: 200
        })
      )
    vi.stubGlobal('fetch', fetchMock)

    const uri = await createMeetLink()
    expect(uri).toBe('https://meet.google.com/abc-defg-hij')
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('rejects an invalid meetingUri without leaking the URI in the error', async () => {
    const badUri = 'https://evil.example.com/phish'
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ access_token: 'tok-123' }), { status: 200 })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ meetingUri: badUri }), { status: 200 })
      )
    vi.stubGlobal('fetch', fetchMock)

    let caught: Error | null = null
    try {
      await createMeetLink()
    } catch (err) {
      caught = err as Error
    }
    expect(caught).not.toBeNull()
    expect(caught!.message).toContain('invalid meetingUri')
    expect(caught!.message).not.toContain(badUri)
  })
})
