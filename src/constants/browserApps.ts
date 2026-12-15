// server/src/constants/browserApps.ts
// Normalized browser process names and app-name normalization helper.

export const BROWSER_APPS = new Set<string>([
  'msedge',
  'chrome',
  'firefox',
  'brave',
  'opera',
  'safari',
  'vivaldi',
  'arc',
  'chromium',
  'iexplore',
  'thorium',
  'waterfox',
  'librewolf',
  'zen'
])

export const BROWSER_APPS_LIST: string[] = Array.from(BROWSER_APPS)

const MAX_APP_NAME_LENGTH = 255

/**
 * Normalizes an application process name: trims whitespace, converts to lowercase,
 * and removes trailing ".exe". Returns null if empty, too long, or contains control chars.
 */
export function normalizeAppName(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null
  if (/[\u0000-\u001F\u007F]/.test(raw)) return null
  const normalized = raw.trim().toLowerCase().replace(/\.exe$/i, '').trim()
  if (!normalized || normalized.length > MAX_APP_NAME_LENGTH) {
    return null
  }
  return normalized
}

export function isBrowserApp(normalizedApp: string): boolean {
  return BROWSER_APPS.has(normalizedApp)
}
