// server/src/services/aiProvider.ts
// Minimal AI text provider interface with Gemini REST implementation via plain fetch.

export class AiProviderError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
    this.name = 'AiProviderError'
  }
}

export interface AiGenerateTextInput {
  systemPrompt: string
  userPrompt: string
}

export interface AiGenerateTextResult {
  text: string
  model: string
}

export interface AiTextProvider {
  generateText(input: AiGenerateTextInput): Promise<AiGenerateTextResult>
}

const DEFAULT_TIMEOUT_MS = 15_000
const DEFAULT_DAILY_MAX_CALLS = 200

export type AiQuotaFeature =
  | 'daily_summary'
  | 'classification'
  | 'anomaly_explain'
  | 'workload_summary'
  | 'nl_analytics'
  | 'reports'

type AiQuotaPool =
  | 'daily_summary_classification'
  | 'anomaly_explain'
  | 'workload_summary'
  | 'nl_analytics'
  | 'reports'

const FEATURE_TO_POOL: Record<AiQuotaFeature, AiQuotaPool> = {
  daily_summary: 'daily_summary_classification',
  classification: 'daily_summary_classification',
  anomaly_explain: 'anomaly_explain',
  workload_summary: 'workload_summary',
  nl_analytics: 'nl_analytics',
  reports: 'reports'
}

const POOL_CONFIG: Record<AiQuotaPool, { envKey: string; defaultCap: number }> = {
  daily_summary_classification: {
    envKey: 'AI_QUOTA_DAILY_SUMMARY_CLASSIFICATION',
    defaultCap: 60
  },
  anomaly_explain: {
    envKey: 'AI_QUOTA_ANOMALY_EXPLAIN',
    defaultCap: 40
  },
  workload_summary: {
    envKey: 'AI_QUOTA_WORKLOAD_SUMMARY',
    defaultCap: 40
  },
  nl_analytics: {
    envKey: 'AI_QUOTA_NL_ANALYTICS',
    defaultCap: 30
  },
  reports: {
    envKey: 'AI_QUOTA_REPORTS',
    defaultCap: 30
  }
}

let customProvider: AiTextProvider | null = null
let dailyQuotaState: {
  utcDate: string
  totalCount: number
  poolCounts: Partial<Record<AiQuotaPool, number>>
} = {
  utcDate: new Date().toISOString().slice(0, 10),
  totalCount: 0,
  poolCounts: {}
}

export function setAiProviderForTests(provider: AiTextProvider | null): void {
  customProvider = provider
}

export function resetAiQuotaForTests(): void {
  dailyQuotaState = {
    utcDate: new Date().toISOString().slice(0, 10),
    totalCount: 0,
    poolCounts: {}
  }
}

function parsePositiveIntEnv(envKey: string, fallback: number): number {
  const raw = process.env[envKey]
  if (!raw) return fallback
  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || parsed < 1) return fallback
  return Math.floor(parsed)
}

export function getDailyMaxCalls(): number {
  return parsePositiveIntEnv('AI_DAILY_MAX_CALLS', DEFAULT_DAILY_MAX_CALLS)
}

export function getFeatureQuotaCap(feature: AiQuotaFeature): number {
  const pool = FEATURE_TO_POOL[feature]
  const cfg = POOL_CONFIG[pool]
  return parsePositiveIntEnv(cfg.envKey, cfg.defaultCap)
}

export function consumeDailyAiQuota(feature: AiQuotaFeature): void {
  const todayUtc = new Date().toISOString().slice(0, 10)
  if (dailyQuotaState.utcDate !== todayUtc) {
    dailyQuotaState = { utcDate: todayUtc, totalCount: 0, poolCounts: {} }
  }
  const globalCap = getDailyMaxCalls()
  if (dailyQuotaState.totalCount >= globalCap) {
    throw new AiProviderError(
      503,
      'Daily AI quota reached. Please try again tomorrow.'
    )
  }
  const pool = FEATURE_TO_POOL[feature]
  const poolCap = getFeatureQuotaCap(feature)
  const poolCount = dailyQuotaState.poolCounts[pool] ?? 0
  if (poolCount >= poolCap) {
    throw new AiProviderError(
      503,
      `Daily AI quota reached for ${pool}. Please try again tomorrow.`
    )
  }
  dailyQuotaState.totalCount += 1
  dailyQuotaState.poolCounts[pool] = poolCount + 1
}

export function extractJsonObject(rawText: string): Record<string, unknown> {
  const trimmed = rawText.trim()
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i)
  const candidate = fenced ? fenced[1].trim() : trimmed

  let parsed: unknown
  try {
    parsed = JSON.parse(candidate)
  } catch {
    const firstBrace = candidate.indexOf('{')
    const lastBrace = candidate.lastIndexOf('}')
    if (firstBrace === -1 || lastBrace <= firstBrace) {
      throw new Error('No JSON object found in AI response')
    }
    parsed = JSON.parse(candidate.slice(firstBrace, lastBrace + 1))
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('Expected JSON object in AI response')
  }
  return parsed as Record<string, unknown>
}

interface GeminiResponseShape {
  promptFeedback?: {
    blockReason?: string
  }
  candidates?: Array<{
    finishReason?: string
    content?: {
      parts?: Array<{ text?: string }>
    }
  }>
}

export class GeminiAiProvider implements AiTextProvider {
  async generateText(input: AiGenerateTextInput): Promise<AiGenerateTextResult> {
    const apiKey = process.env.GEMINI_API_KEY?.trim()
    if (!apiKey) {
      throw new AiProviderError(503, 'AI summary is unavailable: GEMINI_API_KEY is not configured')
    }
    const model = process.env.GEMINI_MODEL?.trim()
    if (!model) {
      throw new AiProviderError(503, 'AI summary is unavailable: GEMINI_MODEL is not configured')
    }

    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`

    let response: Response
    try {
      response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey
        },
        body: JSON.stringify({
          systemInstruction: {
            parts: [{ text: input.systemPrompt }]
          },
          contents: [
            {
              role: 'user',
              parts: [{ text: input.userPrompt }]
            }
          ],
          generationConfig: {
            temperature: 0.2,
            maxOutputTokens: 1000
          }
        }),
        signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS)
      })
    } catch {
      throw new AiProviderError(503, 'AI provider request failed or timed out')
    }

    if (!response.ok) {
      throw new AiProviderError(503, `AI provider returned status ${response.status}`)
    }

    let data: GeminiResponseShape
    try {
      data = (await response.json()) as GeminiResponseShape
    } catch {
      throw new AiProviderError(503, 'AI provider returned invalid JSON')
    }

    if (data.promptFeedback?.blockReason) {
      throw new AiProviderError(503, 'AI response was blocked by safety filters')
    }

    const candidate = data.candidates?.[0]
    if (!candidate) {
      throw new AiProviderError(503, 'AI provider returned no summary candidate')
    }

    if (candidate.finishReason && candidate.finishReason !== 'STOP') {
      throw new AiProviderError(503, 'AI response did not complete normally')
    }

    const text = (candidate.content?.parts ?? [])
      .map((p) => (typeof p.text === 'string' ? p.text : ''))
      .join('')
      .trim()

    if (!text) {
      throw new AiProviderError(503, 'AI provider returned an empty summary')
    }

    return { text, model }
  }
}

const defaultProvider = new GeminiAiProvider()

export function getAiProvider(): AiTextProvider {
  return customProvider ?? defaultProvider
}
