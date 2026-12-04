import { afterEach, describe, expect, it } from 'vitest'
import request from 'supertest'
import { createApp } from '../src/app.js'
import { getTrustProxySetting } from '../src/config.js'
import { setMemoryFallback } from '../src/db.js'

describe('TRUST_PROXY validation and rate-limiter IP isolation', () => {
  const originalTrustProxy = process.env.TRUST_PROXY

  afterEach(() => {
    if (originalTrustProxy === undefined) {
      delete process.env.TRUST_PROXY
    } else {
      process.env.TRUST_PROXY = originalTrustProxy
    }
  })

  it('defaults to false and rejects invalid TRUST_PROXY values including "true"', () => {
    delete process.env.TRUST_PROXY
    expect(getTrustProxySetting()).toBe(false)

    process.env.TRUST_PROXY = 'false'
    expect(getTrustProxySetting()).toBe(false)

    process.env.TRUST_PROXY = '0'
    expect(getTrustProxySetting()).toBe(false)

    process.env.TRUST_PROXY = '1'
    expect(getTrustProxySetting()).toBe(1)

    process.env.TRUST_PROXY = '2'
    expect(getTrustProxySetting()).toBe(2)

    process.env.TRUST_PROXY = 'true'
    expect(() => getTrustProxySetting()).toThrow(/TRUST_PROXY/)

    process.env.TRUST_PROXY = 'abc'
    expect(() => getTrustProxySetting()).toThrow(/TRUST_PROXY/)

    process.env.TRUST_PROXY = '-1'
    expect(() => getTrustProxySetting()).toThrow(/TRUST_PROXY/)
  })

  it('uses X-Forwarded-For for rate-limit buckets when TRUST_PROXY=1', async () => {
    setMemoryFallback(true)
    process.env.TRUST_PROXY = '1'
    const app = createApp()
    const email = `tp1-${Date.now()}@example.com`

    for (let i = 0; i < 15; i++) {
      const res = await request(app)
        .post('/api/auth/login')
        .set('X-Forwarded-For', '203.0.113.10')
        .send({ email, password: 'x', device: { name: 'd' } })
      expect(res.status).not.toBe(429)
    }

    const blockedIp1 = await request(app)
      .post('/api/auth/login')
      .set('X-Forwarded-For', '203.0.113.10')
      .send({ email, password: 'x', device: { name: 'd' } })
    expect(blockedIp1.status).toBe(429)

    // Different client IP via X-Forwarded-For lands in its own bucket
    const allowedIp2 = await request(app)
      .post('/api/auth/login')
      .set('X-Forwarded-For', '203.0.113.11')
      .send({ email, password: 'x', device: { name: 'd' } })
    expect(allowedIp2.status).not.toBe(429)
  })

  it('ignores X-Forwarded-For when TRUST_PROXY is unset', async () => {
    setMemoryFallback(true)
    delete process.env.TRUST_PROXY
    const app = createApp()
    const email = `tp0-${Date.now()}@example.com`

    for (let i = 0; i < 15; i++) {
      const res = await request(app)
        .post('/api/auth/login')
        .set('X-Forwarded-For', '198.51.100.1')
        .send({ email, password: 'x', device: { name: 'd' } })
      expect(res.status).not.toBe(429)
    }

    // Even with a different X-Forwarded-For, socket IP is the same so 16th request is rate-limited
    const sameBucket = await request(app)
      .post('/api/auth/login')
      .set('X-Forwarded-For', '198.51.100.2')
      .send({ email, password: 'x', device: { name: 'd' } })
    expect(sameBucket.status).toBe(429)
  })
})
