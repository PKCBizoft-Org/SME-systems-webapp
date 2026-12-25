// Refuses passwords that appear in known data leaks (HaveIBeenPwned "range" API).
// Only the first 5 characters of the password's SHA-1 hash leave this device; the
// service answers with every leaked hash that starts with them and the match is
// made here. Works in the browser and on the server (Web Crypto).
// If the service cannot be reached the password is allowed, so a slow or down
// service never stops anyone from signing up or changing their password.

export const LEAKED_PASSWORD_MESSAGE =
  'This password has appeared in a data leak, so attackers already know it. Please choose a different password.'

async function sha1Hex(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text)
  const digest = await crypto.subtle.digest('SHA-1', bytes)
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('').toUpperCase()
}

/** How many times the password appears in known leaks: 0 if never, null if the check could not run. */
export async function leakedPasswordCount(password: string, timeoutMs = 4000): Promise<number | null> {
  if (!password) return 0
  try {
    const hash = await sha1Hex(password)
    const prefix = hash.slice(0, 5)
    const rest = hash.slice(5)
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const response = await fetch(`https://api.pwnedpasswords.com/range/${prefix}`, {
        // Padding hides how many real matches the prefix has.
        headers: { 'Add-Padding': 'true' },
        signal: controller.signal,
        cache: 'no-store',
      })
      if (!response.ok) return null
      const body = await response.text()
      for (const line of body.split('\n')) {
        const [suffix, count] = line.trim().split(':')
        if (suffix === rest) {
          const n = Number(count)
          return Number.isFinite(n) ? n : 0
        }
      }
      return 0
    } finally {
      clearTimeout(timer)
    }
  } catch {
    return null
  }
}

/** True only when the password is known to be leaked (padding rows have a count of 0). */
export async function isLeakedPassword(password: string): Promise<boolean> {
  const count = await leakedPasswordCount(password)
  return count !== null && count > 0
}
