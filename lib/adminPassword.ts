import { checkSecondary, type Caller } from '@/lib/serverSecurity'

// The admin password asked before every delete is the admin's secondary password (the
// one set at the last step of staff sign-in). Same lockout as sign-in: 5 wrong tries
// lock it for 15 minutes.
const MAX_ATTEMPTS = 5
const LOCK_MINUTES = 15

export type PasswordCheck = { ok: true } | { ok: false; error: string; status: number }

export async function verifyAdminPassword(caller: Caller, tenantId: string, password: string): Promise<PasswordCheck> {
  const { data: membership } = await caller.admin
    .from('tenant_users')
    .select('role')
    .eq('user_id', caller.user.id)
    .eq('tenant_id', tenantId)
    .maybeSingle()
  if (membership?.role !== 'admin') return { ok: false, error: 'Only an admin can delete.', status: 403 }
  if (!password) return { ok: false, error: 'Enter your admin password.', status: 400 }

  const { data: security } = await caller.admin
    .from('staff_security')
    .select('secondary_hash, failed_attempts, locked_until')
    .eq('user_id', caller.user.id)
    .maybeSingle()
  if (!security) return { ok: false, error: 'Sign in again to set your secondary password first.', status: 403 }
  if (security.locked_until && new Date(security.locked_until).getTime() > Date.now()) {
    return { ok: false, error: `Too many wrong attempts. Try again in ${LOCK_MINUTES} minutes.`, status: 429 }
  }
  if (!checkSecondary(password, security.secondary_hash)) {
    const attempts = (security.failed_attempts || 0) + 1
    const lock = attempts >= MAX_ATTEMPTS
    await caller.admin
      .from('staff_security')
      .update({
        failed_attempts: lock ? 0 : attempts,
        locked_until: lock ? new Date(Date.now() + LOCK_MINUTES * 60_000).toISOString() : null,
      })
      .eq('user_id', caller.user.id)
    return {
      ok: false,
      error: lock ? `Too many wrong attempts. Locked for ${LOCK_MINUTES} minutes.` : 'Incorrect admin password.',
      status: 401,
    }
  }
  if (security.failed_attempts) {
    await caller.admin.from('staff_security').update({ failed_attempts: 0, locked_until: null }).eq('user_id', caller.user.id)
  }
  return { ok: true }
}
