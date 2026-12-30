import type { SupabaseClient } from '@supabase/supabase-js'
import { hashCode } from '@/lib/serverSecurity'

// The emailed 6-digit codes. Tries and re-sends are counted inside the database in one step,
// so many requests at the same moment cannot get around the limits.
// purpose null = customer sign-up or password reset, otherwise the staff code of that purpose.
export type Refused = { ok: false; status: number; error: string }

export async function startEmailCode(
  admin: SupabaseClient,
  userId: string,
  purpose: string | null,
  code: string,
): Promise<{ ok: true; again: boolean } | Refused> {
  const { data, error } = await admin.rpc('start_email_code', {
    p_user: userId,
    p_purpose: purpose,
    p_hash: hashCode(userId, code),
  })
  if (error || !data) return { ok: false, status: 500, error: 'Unable to create a verification code.' }
  const result = data as { ok: boolean; again?: boolean; reason?: string }
  if (result.ok) return { ok: true, again: Boolean(result.again) }
  return {
    ok: false,
    status: 429,
    error: result.reason === 'limit'
      ? 'Too many codes requested. Please try again in an hour.'
      : 'Please wait a few seconds before requesting another code.',
  }
}

export async function checkEmailCode(
  admin: SupabaseClient,
  userId: string,
  purpose: string | null,
  code: string,
): Promise<{ ok: true } | Refused> {
  const { data, error } = await admin.rpc('take_email_code_attempt', { p_user: userId, p_purpose: purpose })
  // If the try could not be counted, refuse it instead of allowing unlimited guesses.
  if (error || !data) return { ok: false, status: 503, error: 'Could not check the code right now. Try again in a minute.' }
  const result = data as { hash?: string; reason?: string }
  if (!result.hash) {
    return result.reason === 'locked'
      ? { ok: false, status: 429, error: 'Too many wrong attempts. Request a new code.' }
      : { ok: false, status: 400, error: 'That code has expired. Request a new one.' }
  }
  if (hashCode(userId, code) !== result.hash) return { ok: false, status: 401, error: 'That code is wrong.' }
  return { ok: true }
}
