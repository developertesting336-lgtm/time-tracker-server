// server/src/utils/timezone.ts
// IANA timezone validation helper shared across Zod schemas and report services.

export function isValidTimeZone(tz: string): boolean {
  try {
    Intl.DateTimeFormat(undefined, { timeZone: tz })
    return true
  } catch {
    return false
  }
}
