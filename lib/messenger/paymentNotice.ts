import type { SupabaseClient } from '@supabase/supabase-js'
import { detectLang, peso, say, type Lang } from './brain'
import { sendUpdate } from './graph'

// A payment sent through the Messenger bot was approved or rejected by Accounting:
// tell the customer in the same chat (they already get the usual SMS too).
// Never throws: the payment is already recorded either way.
export async function tellMessengerPayment(
  admin: SupabaseClient,
  submissionId: string,
  kind: 'verified' | 'rejected',
  info: { amount?: number; receipt?: string; reason?: string; note?: string | null; link?: string | null },
): Promise<boolean> {
  try {
    const { data: sub } = await admin
      .from('payment_submissions')
      .select('client_id, source, messenger_psid, amount_claimed')
      .eq('id', submissionId)
      .maybeSingle()
    if (!sub || sub.source !== 'messenger' || !sub.messenger_psid) return false
    // Only if that chat is still linked to the same customer.
    const { data: thread } = await admin
      .from('messenger_threads')
      .select('client_id, last_customer_at')
      .eq('psid', sub.messenger_psid)
      .maybeSingle()
    if (!thread || thread.client_id !== sub.client_id) return false
    const [{ data: client }, { data: recent }] = await Promise.all([
      admin.from('clients').select('customer_name').eq('id', sub.client_id).maybeSingle(),
      admin
        .from('messenger_messages')
        .select('body')
        .eq('psid', sub.messenger_psid)
        .eq('direction', 'in')
        .order('created_at', { ascending: false })
        .limit(6),
    ])
    const worded = (recent || []).map((r) => String(r.body || '')).find((b) => /[a-z]{2,}/i.test(b) && b !== '[attachment]')
    const lang: Lang = worded ? detectLang(worded) : 'ceb'
    const amount = peso(Number(info.amount ?? sub.amount_claimed))
    const detail = kind === 'rejected' && (info.note || info.reason) ? ` (${String(info.note || info.reason).slice(0, 120)})` : ''
    const text =
      kind === 'verified'
        ? say('payVerified', lang, { name: client?.customer_name, amount, receipt: info.receipt || '—' })
        : say('payRejected', lang, { name: client?.customer_name, amount, detail })
    const full = kind === 'verified' && info.link ? `${text}
🧾 ${info.link}` : text
    await sendUpdate(sub.messenger_psid, full, thread.last_customer_at || null)
    return true
  } catch (err) {
    console.error('Messenger payment notice failed:', err instanceof Error ? err.message : err)
    return false
  }
}
