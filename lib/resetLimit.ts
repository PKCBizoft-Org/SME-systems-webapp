// How many times a customer, technician or collector may reset a forgotten password in one
// calendar month (Philippine time). The count lives in the account's
// app_metadata, which only the server can write.
export const RESETS_PER_MONTH = 3

// The roles that sign in to the mobile app. Office staff are reset by an admin on the Users page.
const APP_ROLES = ['customer', 'technician', 'collector']

export function canResetByEmail(role: unknown) {
  return typeof role === 'string' && APP_ROLES.includes(role)
}

type Meta = Record<string, unknown> | undefined | null

export function currentResetMonth() {
  return new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 7)
}

export function resetsUsed(meta: Meta) {
  return meta?.reset_month === currentResetMonth() ? Number(meta.reset_count) || 0 : 0
}

export function limitMessage() {
  return `You have used all ${RESETS_PER_MONTH} password resets for this month. Please try again next month or ask your administrator for help.`
}

// app_metadata to save once the new password is set. The person has now chosen their own password,
// so an old temporary-password mark must go too, or sign-in keeps saying it expired (null removes a key).
export function metaAfterReset(used: number) {
  return {
    reset_month: currentResetMonth(),
    reset_count: used + 1,
    must_change_password: null,
    temp_expires_at: null,
  }
}
