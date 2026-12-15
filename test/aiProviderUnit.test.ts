// server/test/aiProviderUnit.test.ts
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  AiProviderError,
  consumeDailyAiQuota,
  extractJsonObject,
  getDailyMaxCalls,
  getFeatureQuotaCap,
  resetAiQuotaForTests
} from '../src/services/aiProvider.js'

const QUOTA_ENV_KEYS = [
  'AI_DAILY_MAX_CALLS',
  'AI_QUOTA_DAILY_SUMMARY_CLASSIFICATION',
  'AI_QUOTA_ANOMALY_EXPLAIN',
  'AI_QUOTA_WORKLOAD_SUMMARY',
  'AI_QUOTA_NL_ANALYTICS',
  'AI_QUOTA_REPORTS'
] as const

describe('aiProvider quota & extractJsonObject', () => {
  const savedEnv: Record<string, string | undefined> = {}

  beforeEach(() => {
    for (const key of QUOTA_ENV_KEYS) {
      savedEnv[key] = process.env[key]
      delete process.env[key]
    }
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-15T10:00:00.000Z'))
    resetAiQuotaForTests()
  })

  afterEach(() => {
    vi.useRealTimers()
    for (const key of QUOTA_ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key]
      else process.env[key] = savedEnv[key]
    }
    resetAiQuotaForTests()
  })

  it('uses expected default sub-caps and global ceiling', () => {
    expect(getDailyMaxCalls()).toBe(200)
    expect(getFeatureQuotaCap('daily_summary')).toBe(60)
    expect(getFeatureQuotaCap('classification')).toBe(60)
    expect(getFeatureQuotaCap('anomaly_explain')).toBe(40)
    expect(getFeatureQuotaCap('workload_summary')).toBe(40)
    expect(getFeatureQuotaCap('nl_analytics')).toBe(30)
    expect(getFeatureQuotaCap('reports')).toBe(30)
  })

  it('shares one pool between daily_summary and classification', () => {
    process.env.AI_QUOTA_DAILY_SUMMARY_CLASSIFICATION = '3'

    consumeDailyAiQuota('daily_summary')
    consumeDailyAiQuota('classification')
    consumeDailyAiQuota('daily_summary')

    expect(() => consumeDailyAiQuota('classification')).toThrowError(AiProviderError)
    expect(() => consumeDailyAiQuota('daily_summary')).toThrowError(/daily_summary_classification/)

    // Other feature pools remain available
    expect(() => consumeDailyAiQuota('anomaly_explain')).not.toThrow()
    expect(() => consumeDailyAiQuota('nl_analytics')).not.toThrow()
  })

  it('enforces each env-configurable sub-cap independently', () => {
    process.env.AI_QUOTA_ANOMALY_EXPLAIN = '2'
    process.env.AI_QUOTA_WORKLOAD_SUMMARY = '1'
    process.env.AI_QUOTA_NL_ANALYTICS = '2'
    process.env.AI_QUOTA_REPORTS = '1'

    consumeDailyAiQuota('anomaly_explain')
    consumeDailyAiQuota('anomaly_explain')
    expect(() => consumeDailyAiQuota('anomaly_explain')).toThrowError(/anomaly_explain/)

    consumeDailyAiQuota('workload_summary')
    expect(() => consumeDailyAiQuota('workload_summary')).toThrowError(/workload_summary/)

    consumeDailyAiQuota('nl_analytics')
    consumeDailyAiQuota('nl_analytics')
    expect(() => consumeDailyAiQuota('nl_analytics')).toThrowError(/nl_analytics/)

    consumeDailyAiQuota('reports')
    expect(() => consumeDailyAiQuota('reports')).toThrowError(/reports/)
  })

  it('enforces global AI_DAILY_MAX_CALLS across all features', () => {
    process.env.AI_DAILY_MAX_CALLS = '4'
    process.env.AI_QUOTA_DAILY_SUMMARY_CLASSIFICATION = '10'
    process.env.AI_QUOTA_ANOMALY_EXPLAIN = '10'
    process.env.AI_QUOTA_NL_ANALYTICS = '10'

    consumeDailyAiQuota('daily_summary')
    consumeDailyAiQuota('classification')
    consumeDailyAiQuota('anomaly_explain')
    consumeDailyAiQuota('nl_analytics')

    expect(() => consumeDailyAiQuota('reports')).toThrowError(
      'Daily AI quota reached. Please try again tomorrow.'
    )
  })

  it('resets both global and per-pool counts on UTC day rollover', () => {
    process.env.AI_DAILY_MAX_CALLS = '2'
    process.env.AI_QUOTA_REPORTS = '1'

    consumeDailyAiQuota('reports')
    expect(() => consumeDailyAiQuota('reports')).toThrowError(/reports/)

    consumeDailyAiQuota('nl_analytics')
    expect(() => consumeDailyAiQuota('nl_analytics')).toThrowError(
      'Daily AI quota reached. Please try again tomorrow.'
    )

    // Still same UTC day
    vi.setSystemTime(new Date('2026-12-15T23:59:59.000Z'))
    expect(() => consumeDailyAiQuota('reports')).toThrowError(AiProviderError)

    // Next UTC day resets all counters
    vi.setSystemTime(new Date('2026-12-16T00:00:01.000Z'))
    expect(() => consumeDailyAiQuota('reports')).not.toThrow()
    expect(() => consumeDailyAiQuota('nl_analytics')).not.toThrow()
  })

  it('extractJsonObject parses plain, fenced, and prose-wrapped JSON objects', () => {
    expect(extractJsonObject('{"items":[{"app":"code","category":"productive"}]}')).toEqual({
      items: [{ app: 'code', category: 'productive' }]
    })

    expect(
      extractJsonObject('```json\n{\n  "ok": true,\n  "count": 2\n}\n```')
    ).toEqual({ ok: true, count: 2 })

    expect(
      extractJsonObject('Here is the result:\n{"summary":"All good"}\nThanks!')
    ).toEqual({ summary: 'All good' })
  })

  it('extractJsonObject throws on invalid JSON or non-object JSON values', () => {
    expect(() => extractJsonObject('no json here')).toThrow()
    expect(() => extractJsonObject('{"broken": ')).toThrow()
    expect(() => extractJsonObject('[1, 2, 3]')).toThrow('Expected JSON object in AI response')
    expect(() => extractJsonObject('"just a string"')).toThrow()
    expect(() => extractJsonObject('null')).toThrow('Expected JSON object in AI response')
  })
})
