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

let customProvider: AiTextProvider | null = null
let dailyQuotaState: { utcDate: string; count: number } = {
  utcDate: new Date().toISOString().slice(0, 10),
  count: 0
}

export function setAiProviderForTests(provider: AiTextProvider | null): void {
  customProvider = provider
}

export function resetAiQuotaForTests(): void {
  dailyQuotaState = {
    utcDate: new Date().toISOString().slice(0, 10),
    count: 0
  }
}

export function getDailyMaxCalls(): number {
  const raw = process.env.AI_DAILY_MAX_CALLS
  if (!raw) return DEFAULT_DAILY_MAX_CALLS
  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || parsed < 1) return DEFAULT_DAILY_MAX_CALLS
  return Math.floor(parsed)
}

export function consumeDailyAiQuota(): void {
  const todayUtc = new Date().toISOString().slice(0, 10)
  if (dailyQuotaState.utcDate !== todayUtc) {
    dailyQuotaState = { utcDate: todayUtc, count: 0 }
  }
  const cap = getDailyMaxCalls()
  if (dailyQuotaState.count >= cap) {
    throw new AiProviderError(
      503,
      'Daily AI summary quota reached. Please try again tomorrow.'
    )
  }
  dailyQuotaState.count += 1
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
