'use client'

import { createClient } from '@/lib/supabaseClient'

// Delete with history (PKC 2026-12-11): one pop-up that asks why (Test data / Staff
// mistake / Duplicate / Other + note) and, for admins, the admin password. The server
// (/api/records) deletes and keeps a copy on the Deleted items page.
// Staff without the admin role can delete only their own entries from the last 24 hours.
export type RecordTable =
  | 'payments' | 'payment_submissions' | 'expenses' | 'cash_movements' | 'collector_remittances'
  | 'collection_visits' | 'staff_referral_rewards' | 'billing'

export const DELETE_REASONS: { value: string; label: string }[] = [
  { value: 'test', label: 'Test data' },
  { value: 'mistake', label: 'Staff mistake' },
  { value: 'duplicate', label: 'Duplicate' },
  { value: 'other', label: 'Other (write why)' },
]

const css = {
  overlay: 'position:fixed;inset:0;z-index:9999;display:grid;place-items:center;background:rgba(0,0,0,.6);font-family:inherit',
  card: 'width:min(440px,calc(100% - 32px));background:#0a171d;border:1px solid rgba(120,220,235,.18);border-radius:14px;padding:22px;color:#dff3f5;box-shadow:0 20px 60px rgba(0,0,0,.5)',
  label: 'display:block;font-size:11px;letter-spacing:.08em;text-transform:uppercase;color:#7fa9b0;margin:0 0 6px',
  field: 'width:100%;box-sizing:border-box;padding:10px 12px;border-radius:8px;border:1px solid rgba(120,220,235,.2);background:#061015;color:#e9f7fa;font-size:14px;margin-bottom:12px;font-family:inherit',
  ghost: 'padding:9px 14px;border-radius:8px;border:1px solid rgba(120,220,235,.2);background:transparent;color:#cfe8ec;cursor:pointer',
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, style: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  node.style.cssText = style
  if (text) node.textContent = text
  return node
}

function popup(opts: {
  title: string
  message: string
  askReason: boolean
  askPassword: boolean
  confirmLabel: string
  danger: boolean
  send: (values: { reason: string; note: string; password: string }) => Promise<Response>
}): Promise<boolean> {
  return new Promise((resolve) => {
    const overlay = el('div', css.overlay)
    overlay.setAttribute('role', 'dialog')
    overlay.setAttribute('aria-modal', 'true')
    const card = el('form', css.card)
    card.append(el('h2', 'margin:0 0 8px;font-size:17px', opts.title))
    card.append(el('p', 'margin:0 0 14px;font-size:13px;line-height:1.5;color:#9fc3c9', opts.message))

    const reason = el('select', css.field)
    const note = el('textarea', css.field + ';min-height:56px;resize:vertical')
    if (opts.askReason) {
      const pick = el('option', '', 'Choose a reason…')
      pick.value = ''
      reason.append(pick)
      for (const r of DELETE_REASONS) {
        const o = el('option', '', r.label)
        o.value = r.value
        reason.append(o)
      }
      note.placeholder = 'Note (what happened)'
      note.maxLength = 300
      const l1 = el('label', css.label, 'Reason')
      l1.append(reason)
      const l2 = el('label', css.label, 'Note')
      l2.append(note)
      card.append(l1, l2)
    }
    const password = el('input', css.field)
    password.type = 'password'
    password.autocomplete = 'current-password'
    if (opts.askPassword) {
      const l3 = el('label', css.label, 'Admin password')
      l3.append(password)
      card.append(l3)
    }
    const err = el('div', 'min-height:18px;margin:2px 0 6px;font-size:12px;color:#ff8080')
    const row = el('div', 'display:flex;justify-content:flex-end;gap:10px')
    const cancel = el('button', css.ghost, 'Cancel')
    cancel.type = 'button'
    const ok = el('button', `padding:9px 14px;border-radius:8px;border:0;background:${opts.danger ? '#b8323f' : '#1f8a70'};color:#fff;font-weight:700;cursor:pointer`, opts.confirmLabel)
    ok.type = 'submit'
    row.append(cancel, ok)
    card.append(err, row)
    overlay.append(card)
    document.body.append(overlay)
    ;(opts.askReason ? reason : password).focus()

    const close = (value: boolean) => {
      document.removeEventListener('keydown', onKey)
      overlay.remove()
      resolve(value)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close(false)
    }
    document.addEventListener('keydown', onKey)
    cancel.onclick = () => close(false)

    card.onsubmit = async (e) => {
      e.preventDefault()
      if (opts.askReason && !reason.value) return void (err.textContent = 'Choose a reason.')
      if (opts.askReason && reason.value === 'other' && !note.value.trim()) return void (err.textContent = 'Write why in the note.')
      if (opts.askPassword && !password.value) return void (err.textContent = 'Enter your admin password.')
      ok.disabled = true
      ok.textContent = 'Working…'
      err.textContent = ''
      try {
        const response = await opts.send({ reason: reason.value, note: note.value.trim(), password: password.value })
        const result = await response.json().catch(() => ({}))
        if (!response.ok) {
          err.textContent = result?.error || 'That did not work.'
          password.value = ''
          ok.disabled = false
          ok.textContent = opts.confirmLabel
          return
        }
        close(true)
      } catch {
        err.textContent = 'No connection. Try again.'
        ok.disabled = false
        ok.textContent = opts.confirmLabel
      }
    }
  })
}

async function post(body: Record<string, unknown>) {
  const { data } = await createClient().auth.getSession()
  return fetch('/api/records', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${data.session?.access_token ?? ''}` },
    body: JSON.stringify(body),
  })
}

/** Ask why, then delete. Resolves true when it was deleted. */
export function recordDelete(opts: { table: RecordTable; id: string; what: string; isAdmin: boolean }): Promise<boolean> {
  return popup({
    title: `Delete ${opts.what}?`,
    message: opts.isAdmin
      ? 'It leaves every list and total. A copy stays on the Deleted items page, where you can restore it.'
      : 'You can delete only entries you made yourself in the last 24 hours. A copy stays on the Deleted items page for the admin.',
    askReason: true,
    askPassword: opts.isAdmin,
    confirmLabel: 'Delete',
    danger: true,
    send: (v) => post({ action: 'delete', table: opts.table, id: opts.id, reason: v.reason, note: v.note, password: v.password }),
  })
}

/** Admin only: put a deleted record back. Resolves true when restored. */
export function recordRestore(opts: { id: string; what: string }): Promise<boolean> {
  return popup({
    title: `Restore ${opts.what}?`,
    message: 'It comes back exactly as it was, and balances are worked out again.',
    askReason: false,
    askPassword: true,
    confirmLabel: 'Restore',
    danger: false,
    send: (v) => post({ action: 'restore', id: opts.id, password: v.password }),
  })
}
