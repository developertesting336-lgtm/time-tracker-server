// Creates a Google Meet room using one "host" Google account.
// No new npm packages: uses the fetch built into Node 18+.

import { isValidMeetUrl } from '../types.js'

async function getAccessToken(): Promise<string> {
  const { GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REFRESH_TOKEN } = process.env
  if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET || !GOOGLE_REFRESH_TOKEN) {
    throw new Error('Google Meet is not configured on the server')
  }

  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    body: new URLSearchParams({
      client_id: GOOGLE_CLIENT_ID,
      client_secret: GOOGLE_CLIENT_SECRET,
      refresh_token: GOOGLE_REFRESH_TOKEN,
      grant_type: 'refresh_token'
    }),
    signal: AbortSignal.timeout(10_000)
  })
  const data = (await res.json()) as { access_token?: string; error?: string }
  if (!res.ok || !data.access_token) {
    throw new Error(`Google token request failed: ${data.error ?? res.status}`)
  }
  return data.access_token
}

export async function createMeetLink(): Promise<string> {
  const token = await getAccessToken()
  const res = await fetch('https://meet.googleapis.com/v2/spaces', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    // OPEN: invited people can enter even if the host account is not in the call
    body: JSON.stringify({ config: { accessType: 'OPEN' } }),
    signal: AbortSignal.timeout(10_000)
  })
  const data = (await res.json()) as { meetingUri?: string; error?: { message?: string } }
  if (!res.ok || !data.meetingUri) {
    throw new Error(`Could not create Meet link: ${data.error?.message ?? res.status}`)
  }
  if (!isValidMeetUrl(data.meetingUri)) {
    throw new Error('Could not create Meet link: invalid meetingUri')
  }
  return data.meetingUri
}
