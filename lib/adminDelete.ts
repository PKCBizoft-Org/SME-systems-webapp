'use client'

import { createClient } from '@/lib/supabaseClient'

// One pop-up for every delete or remove in the web app: shows what will happen, asks the
// admin password, and lets the server do the delete (/api/admin/delete).
// Resolves with the server's answer, or null when the admin cancels.
export type DeleteKind = 'customer' | 'restore_customer' | 'site_photo' | 'repair' | 'kit' | 'item' | 'staff' | 'phrase' | 'bill' | 'receipt'
export type DeleteResult = { ok: true; result?: string; emailFreed?: string | null; loginBack?: string | null } | null

export function adminDelete(opts: {
  kind: DeleteKind
  id: string
  tenantId?: string
  title: string
  message: string
  confirmLabel?: string
}): Promise<DeleteResult> {
  return new Promise((resolve) => {
    const overlay = document.createElement('div')
    overlay.setAttribute('role', 'dialog')
    overlay.setAttribute('aria-modal', 'true')
    overlay.style.cssText =
      'position:fixed;inset:0;z-index:9999;display:grid;place-items:center;background:rgba(0,0,0,.6);font-family:inherit'
    const card = document.createElement('form')
    card.style.cssText =
      'width:min(420px,calc(100% - 32px));background:#0a171d;border:1px solid rgba(120,220,235,.18);border-radius:14px;padding:22px;color:#dff3f5;box-shadow:0 20px 60px rgba(0,0,0,.5)'

    const h = document.createElement('h2')
    h.textContent = opts.title
    h.style.cssText = 'margin:0 0 8px;font-size:17px'
    const p = document.createElement('p')
    p.textContent = opts.message
    p.style.cssText = 'margin:0 0 14px;font-size:13px;line-height:1.5;color:#9fc3c9'
    const label = document.createElement('label')
    label.textContent = 'Admin password'
    label.style.cssText = 'display:block;font-size:11px;letter-spacing:.08em;text-transform:uppercase;color:#7fa9b0;margin-bottom:6px'
    const input = document.createElement('input')
    input.type = 'password'
    input.autocomplete = 'current-password'
    input.style.cssText =
      'width:100%;box-sizing:border-box;padding:10px 12px;border-radius:8px;border:1px solid rgba(120,220,235,.2);background:#061015;color:#e9f7fa;font-size:14px'
    label.appendChild(input)
    const hint = document.createElement('small')
    hint.textContent = 'Your secondary password, the one you enter when signing in.'
    hint.style.cssText = 'display:block;margin-top:6px;font-size:11px;color:#6e8f95'
    const err = document.createElement('div')
    err.style.cssText = 'min-height:18px;margin:10px 0 4px;font-size:12px;color:#ff8080'
    const row = document.createElement('div')
    row.style.cssText = 'display:flex;justify-content:flex-end;gap:10px'
    const cancel = document.createElement('button')
    cancel.type = 'button'
    cancel.textContent = 'Cancel'
    cancel.style.cssText =
      'padding:9px 14px;border-radius:8px;border:1px solid rgba(120,220,235,.2);background:transparent;color:#cfe8ec;cursor:pointer'
    const ok = document.createElement('button')
    ok.type = 'submit'
    ok.textContent = opts.confirmLabel || 'Delete'
    ok.style.cssText = 'padding:9px 14px;border-radius:8px;border:0;background:#b8323f;color:#fff;font-weight:700;cursor:pointer'
    row.append(cancel, ok)
    card.append(h, p, label, hint, err, row)
    overlay.appendChild(card)
    document.body.appendChild(overlay)
    input.focus()

    const close = (value: DeleteResult) => {
      document.removeEventListener('keydown', onKey)
      overlay.remove()
      resolve(value)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close(null)
    }
    document.addEventListener('keydown', onKey)
    cancel.onclick = () => close(null)

    card.onsubmit = async (e) => {
      e.preventDefault()
      if (!input.value) {
        err.textContent = 'Enter your admin password.'
        return
      }
      ok.disabled = true
      ok.textContent = 'Checking…'
      err.textContent = ''
      try {
        const { data } = await createClient().auth.getSession()
        const response = await fetch('/api/admin/delete', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${data.session?.access_token ?? ''}` },
          body: JSON.stringify({ kind: opts.kind, id: opts.id, tenantId: opts.tenantId, password: input.value }),
        })
        const result = await response.json().catch(() => ({}))
        if (!response.ok) {
          err.textContent = result?.error || 'That could not be deleted.'
          input.value = ''
          input.focus()
          ok.disabled = false
          ok.textContent = opts.confirmLabel || 'Delete'
          return
        }
        close({ ok: true, result: result?.result, emailFreed: result?.emailFreed ?? null, loginBack: result?.loginBack ?? null })
      } catch {
        err.textContent = 'No connection. Try again.'
        ok.disabled = false
        ok.textContent = opts.confirmLabel || 'Delete'
      }
    }
  })
}
