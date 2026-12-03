import type { SupabaseClient } from '@supabase/supabase-js'

// Opens a receipt ('r', payment id) or billing statement ('i', bill id) in a new tab.
// The tab is opened first, so pop-up blockers allow it. Returns an error message or null.
export async function openDoc(supabase: SupabaseClient, kind: 'r' | 'i', id: string): Promise<string | null> {
  const tab = window.open('', '_blank')
  const { data } = await supabase.auth.getSession()
  const token = data.session?.access_token
  if (!token) {
    tab?.close()
    return 'Your session has expired. Please sign in again.'
  }
  const res = await fetch('/api/accounting/doc-link', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ kind, id }),
  })
  const body = await res.json().catch(() => ({}))
  if (!res.ok || !body.url) {
    tab?.close()
    return body.error || 'Could not open it.'
  }
  if (tab) tab.location.href = body.url
  else window.location.href = body.url
  return null
}
