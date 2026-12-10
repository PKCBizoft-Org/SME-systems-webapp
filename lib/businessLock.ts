// What a business's staff see about their Bizoft bill (from the my_business_lock() RPC):
// nothing, an "overdue" warning banner, or the locked pop-up.
// No imports so node --test can load it directly (same peso format as lib/format.ts).

export type LockRow = {
  locked: boolean | null
  warning: boolean | null
  lock_date: string | null
  amount_due: number | string | null
  business_name?: string | null
  gcash_number?: string | null
  gcash_qr_url?: string | null
  bank_name?: string | null
  bank_account_name?: string | null
  bank_account_number?: string | null
}

export type LockView = { kind: 'none' } | { kind: 'warning'; text: string } | { kind: 'locked' }

const peso = new Intl.NumberFormat('en-PH', { style: 'currency', currency: 'PHP', minimumFractionDigits: 2, maximumFractionDigits: 2 })

export function formatBillAmount(value: number | string | null | undefined): string {
  const amount = Number(value)
  return peso.format(Number.isFinite(amount) ? amount : 0)
}

/** "2027-01-16" -> "Jan 15" (the last day before the lock). */
function dayBefore(date: string): string {
  const d = new Date(`${date}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() - 1)
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })
}

export function lockView(row: LockRow | null): LockView {
  if (!row) return { kind: 'none' }
  if (row.locked) return { kind: 'locked' }
  if (row.warning && row.lock_date) {
    return {
      kind: 'warning',
      text: `Your Bizoft bill of ${formatBillAmount(row.amount_due)} is overdue. Pay by ${dayBefore(row.lock_date)} to avoid being locked out.`,
    }
  }
  return { kind: 'none' }
}
