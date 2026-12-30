import type { SupabaseClient } from '@supabase/supabase-js'
import { newCode } from '@/lib/serverSecurity'
import { startEmailCode } from '@/lib/emailCodes'
import { sendCodeEmail } from '@/lib/mailer'

export type IssueResult = { ok: true } | { ok: false; status: number; error: string }

// Creates a fresh signup code for the user and emails it. Throttled per user.
export async function issueSignupCode(
  admin: SupabaseClient,
  userId: string,
  email: string,
  purpose: 'signup' | 'reset' = 'signup',
): Promise<IssueResult> {
  const code = newCode()
  const issued = await startEmailCode(admin, userId, null, code)
  if (!issued.ok) return issued

  try {
    await sendCodeEmail(email, code, purpose, issued.again)
  } catch (err) {
    console.error('Signup code email failed:', err)
    return { ok: false, status: 502, error: 'The verification email could not be sent. Please try again.' }
  }

  return { ok: true }
}

export async function findUserByEmail(admin: SupabaseClient, email: string) {
  // Small user base: scan pages until found.
  for (let page = 1; page <= 20; page++) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage: 200 })
    if (error || !data) return null
    const hit = data.users.find((u) => u.email?.toLowerCase() === email)
    if (hit) return hit
    if (data.users.length < 200) return null
  }
  return null
}
