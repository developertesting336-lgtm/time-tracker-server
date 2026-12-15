// server/src/services/aiAnomalyExplainService.ts
// On-demand anonymized LLM explanation for a single statistical anomaly.

import {
  ANOMALY_AI_LABEL,
  ANOMALY_STATS_DISCLAIMER
} from '../constants/anomalyThresholds.js'
import type { AnomalyType } from '../types.js'
import { AiProviderError, consumeDailyAiQuota, getAiProvider } from './aiProvider.js'
import { getAnomalyForExplain } from './analyticsAnomalyService.js'

const TODAY_CACHE_TTL_MS = 5 * 60 * 1000
const PAST_CACHE_TTL_MS = 24 * 60 * 60 * 1000

export class AiAnomalyExplainError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
    this.name = 'AiAnomalyExplainError'
  }
}

export interface ExplainAnomalyResponse {
  explanation: string
  label: string
  disclaimer: string
  model: string
  generated_at: string
  cached: boolean
}

interface CacheEntry {
  expiresAt: number
  value: Omit<ExplainAnomalyResponse, 'cached'>
}

const explainCache = new Map<string, CacheEntry>()
const inFlightExplains = new Map<string, Promise<Omit<ExplainAnomalyResponse, 'cached'>>>()

export function clearAiAnomalyExplainCacheForTests(): void {
  explainCache.clear()
  inFlightExplains.clear()
}

export const AI_ANOMALY_EXPLAIN_SYSTEM_PROMPT = [
  'You explain a statistical time-tracking anomaly for an internal operations dashboard.',
  'Use neutral, non-accusatory wording and write 2 to 3 factual sentences based solely on the provided aggregate numbers.',
  'Rules:',
  '- Refer to the person only as "the employee". Never invent a name, email, or ID.',
  '- State clearly that the result is a statistical signal, not proof of productivity or misconduct.',
  '- Do not speculate about personal life, motives, or intent.'
].join('\n')

export async function explainAnomaly(input: {
  targetUserId: string
  date: string
  anomalyType: AnomalyType
}): Promise<ExplainAnomalyResponse> {
  const cacheKey = `${input.targetUserId}|${input.date}|${input.anomalyType}`
  const now = Date.now()
  const cachedEntry = explainCache.get(cacheKey)
  if (cachedEntry && cachedEntry.expiresAt > now) {
    return { ...cachedEntry.value, cached: true }
  }
  if (cachedEntry) {
    explainCache.delete(cacheKey)
  }

  const existingInFlight = inFlightExplains.get(cacheKey)
  if (existingInFlight) {
    const value = await existingInFlight
    return { ...value, cached: false }
  }

  const workPromise = (async (): Promise<Omit<ExplainAnomalyResponse, 'cached'>> => {
    const anomaly = await getAnomalyForExplain({
      targetUserId: input.targetUserId,
      date: input.date,
      anomalyType: input.anomalyType
    })
    if (!anomaly) {
      throw new AiAnomalyExplainError(404, 'No matching anomaly found for user and date')
    }

    consumeDailyAiQuota('anomaly_explain')

    // Strictly anonymized payload: no user_id, name, email, window titles, URLs, or screenshots.
    const anonymizedPayload = {
      subject: 'the employee',
      date: anomaly.date,
      anomaly_type: anomaly.anomaly_type,
      z_score: anomaly.z_score,
      baseline_value: anomaly.baseline_value,
      observed_value: anomaly.observed_value,
      unit: anomaly.unit
    }

    const generated = await getAiProvider().generateText({
      systemPrompt: AI_ANOMALY_EXPLAIN_SYSTEM_PROMPT,
      userPrompt: `Explain this statistical anomaly for the employee:\n${JSON.stringify(anonymizedPayload)}`
    })

    const result: Omit<ExplainAnomalyResponse, 'cached'> = {
      explanation: generated.text,
      label: ANOMALY_AI_LABEL,
      disclaimer: ANOMALY_STATS_DISCLAIMER,
      model: generated.model,
      generated_at: new Date().toISOString()
    }

    const todayUtc = new Date().toISOString().slice(0, 10)
    const ttlMs = input.date >= todayUtc ? TODAY_CACHE_TTL_MS : PAST_CACHE_TTL_MS
    explainCache.set(cacheKey, {
      expiresAt: Date.now() + ttlMs,
      value: result
    })

    return result
  })()

  inFlightExplains.set(cacheKey, workPromise)
  try {
    const value = await workPromise
    return { ...value, cached: false }
  } catch (err) {
    if (err instanceof AiProviderError || err instanceof AiAnomalyExplainError) {
      throw err
    }
    throw new AiAnomalyExplainError(500, 'Failed to generate anomaly explanation')
  } finally {
    inFlightExplains.delete(cacheKey)
  }
}
