// server/src/utils/logger.ts
// Lightweight structured logger with sensitive-data redaction.

const SENSITIVE_KEY_RE =
  /^(password|temporary_password|new_password|current_password|token|access_token|refresh_token|accesstoken|refreshtoken|secret|jwt_secret|authorization|cookie|cookies)$/i

const BEARER_RE = /Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi

export function redactString(input: string): string {
  return input.replace(BEARER_RE, 'Bearer [REDACTED]')
}

export function redactSensitive(value: unknown, depth = 0): unknown {
  if (depth > 5) return '[Truncated]'
  if (value === null || value === undefined) return value
  if (typeof value === 'string') return redactString(value)
  if (typeof value === 'number' || typeof value === 'boolean') return value
  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactString(value.message),
      stack: value.stack ? redactString(value.stack) : undefined
    }
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactSensitive(item, depth + 1))
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_RE.test(k)) {
        out[k] = '[REDACTED]'
      } else {
        out[k] = redactSensitive(v, depth + 1)
      }
    }
    return out
  }
  return String(value)
}

function formatMeta(meta: unknown): string {
  if (meta === undefined) return ''
  const redacted = redactSensitive(meta)
  if (redacted && typeof redacted === 'object' && 'message' in redacted) {
    const errObj = redacted as { message: string; stack?: string }
    return errObj.stack ? `\n${errObj.stack}` : ` | ${errObj.message}`
  }
  if (typeof redacted === 'string') return ` | ${redacted}`
  try {
    return ` | ${JSON.stringify(redacted)}`
  } catch {
    return ''
  }
}

function formatLine(
  level: 'INFO' | 'WARN' | 'ERROR',
  area: string,
  message: string,
  meta?: unknown
): string {
  const ts = new Date().toISOString()
  return `[${ts}] [${level}] [${area}] ${redactString(message)}${formatMeta(meta)}`
}

export function logInfo(area: string, message: string, meta?: unknown): void {
  console.log(formatLine('INFO', area, message, meta))
}

export function logWarn(area: string, message: string, meta?: unknown): void {
  console.warn(formatLine('WARN', area, message, meta))
}

export function logError(area: string, message: string, meta?: unknown): void {
  console.error(formatLine('ERROR', area, message, meta))
}
