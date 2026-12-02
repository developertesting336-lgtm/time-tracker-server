import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import express from 'express'
import request from 'supertest'
import { createApp } from '../src/app.js'
import { globalErrorHandler, notFoundHandler, requestLogger } from '../src/middleware/errorHandlers.js'
import { redactSensitive, redactString } from '../src/utils/logger.js'

describe('server logger, redaction, 404 handler, and global error handler', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('redacts sensitive fields and Bearer tokens', () => {
    const redacted = redactSensitive({
      email: 'a@b.com',
      password: 'secret-password',
      temporary_password: 'temp-password',
      access_token: 'tok-1',
      refresh_token: 'tok-2',
      authorization: 'Bearer abc.def',
      cookie: 'sid=123',
      jwt_secret: 'super-secret'
    }) as Record<string, unknown>

    expect(redacted.email).toBe('a@b.com')
    expect(redacted.password).toBe('[REDACTED]')
    expect(redacted.temporary_password).toBe('[REDACTED]')
    expect(redacted.access_token).toBe('[REDACTED]')
    expect(redacted.refresh_token).toBe('[REDACTED]')
    expect(redacted.authorization).toBe('[REDACTED]')
    expect(redacted.cookie).toBe('[REDACTED]')
    expect(redacted.jwt_secret).toBe('[REDACTED]')
    expect(redactString('Bearer my.jwt.token')).toBe('Bearer [REDACTED]')
  })

  it('returns JSON { error } and logs method + path for unknown routes', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const app = createApp()

    const res = await request(app).get('/unknown-endpoint')

    expect(res.status).toBe(404)
    expect(res.body).toEqual({ error: 'Not found: GET /unknown-endpoint' })

    const warnOutput = warnSpy.mock.calls.flat().join('\n')
    expect(warnOutput).toContain('Route not found: GET /unknown-endpoint')
    expect(warnOutput).toContain('GET /unknown-endpoint 404')
  })

  it('returns safe 500 JSON without stack trace and logs thrown errors', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const testApp = express()
    testApp.use(requestLogger)
    testApp.get('/api/boom', () => {
      throw new Error('Unexpected DB failure with Bearer secret-token-123')
    })
    testApp.use(notFoundHandler)
    testApp.use(globalErrorHandler)

    const res = await request(testApp).get('/api/boom')

    expect(res.status).toBe(500)
    expect(res.body).toEqual({ error: 'Internal server error' })
    expect(JSON.stringify(res.body)).not.toContain('Unexpected DB failure')
    expect(JSON.stringify(res.body)).not.toContain('secret-token-123')

    const errOutput = errorSpy.mock.calls.flat().join('\n')
    expect(errOutput).toContain('Unhandled error on GET /api/boom -> HTTP 500')
    expect(errOutput).toContain('Bearer [REDACTED]')
    expect(errOutput).not.toContain('secret-token-123')
  })
})
