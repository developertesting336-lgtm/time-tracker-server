import { describe, it, expect, beforeAll, afterEach } from 'vitest'
import request from 'supertest'
import { createApp } from '../src/app.js'
import { setMemoryFallback } from '../src/db.js'

describe('CORS allowlist', () => {
  const prevWebOrigins = process.env.WEB_ORIGINS

  beforeAll(() => {
    setMemoryFallback(true)
  })

  afterEach(() => {
    if (prevWebOrigins === undefined) {
      delete process.env.WEB_ORIGINS
    } else {
      process.env.WEB_ORIGINS = prevWebOrigins
    }
  })

  it('allows configured WEB_ORIGINS with credentials and denies unknown origins', async () => {
    process.env.WEB_ORIGINS = 'https://dash.example.com, http://localhost:5173'
    const app = createApp()

    const allowedRes = await request(app)
      .get('/api/health')
      .set('Origin', 'http://localhost:5173')
    expect(allowedRes.status).toBe(200)
    expect(allowedRes.headers['access-control-allow-origin']).toBe('http://localhost:5173')
    expect(allowedRes.headers['access-control-allow-credentials']).toBe('true')

    const deniedRes = await request(app)
      .get('/api/health')
      .set('Origin', 'https://evil.example.com')
    expect(deniedRes.status).toBe(200)
    expect(deniedRes.headers['access-control-allow-origin']).toBeUndefined()
  })

  it('denies all browser origins when WEB_ORIGINS is unset, while allowing desktop requests without Origin', async () => {
    delete process.env.WEB_ORIGINS
    const app = createApp()

    const browserRes = await request(app)
      .get('/api/health')
      .set('Origin', 'http://localhost:5173')
    expect(browserRes.status).toBe(200)
    expect(browserRes.headers['access-control-allow-origin']).toBeUndefined()

    const desktopRes = await request(app).get('/api/health')
    expect(desktopRes.status).toBe(200)
    expect(desktopRes.body.status).toBe('ok')
  })
})
