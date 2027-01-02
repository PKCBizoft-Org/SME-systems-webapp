import { NextRequest, NextResponse } from 'next/server'
import { getCaller, hasTenantRole, isSessionVerified } from '@/lib/serverSecurity'

// Accounting sends an online payment to the admin for the manual GCash/wallet
// check. Posts the payment details to the Telegram group and flags the payment
// "Waiting" for the admin's reply. The admin replies "Received"/"Not found" to
// that message; the Telegram webhook records the verdict.
const ONLINE = ['GCash', 'Maya', 'GoTyme', 'BPI']

function peso(n: number) {
  return '₱' + Number(n || 0).toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
}

// Dates in Philippine time, e.g. "Jan 2, 2027" and "Jan 2, 2027 8:24 AM".
function phDate(d: string | null | undefined) {
  if (!d) return '—'
  // payment_date is a plain date (YYYY-MM-DD): read it as noon UTC so no timezone shifts the day.
  const t = new Date(/^\d{4}-\d{2}-\d{2}$/.test(d) ? d + 'T12:00:00Z' : d)
  if (isNaN(t.getTime())) return '—'
  return t.toLocaleDateString('en-US', { timeZone: 'Asia/Manila', month: 'short', day: 'numeric', year: 'numeric' })
}

function phDateTime(d: string | null | undefined) {
  if (!d) return '—'
  const t = new Date(d)
  if (isNaN(t.getTime())) return '—'
  return t.toLocaleString('en-US', {
    timeZone: 'Asia/Manila', month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit',
  })
}

export async function POST(request: NextRequest) {
  const caller = await getCaller(request)
  if (!caller) return NextResponse.json({ error: 'Your session is invalid or expired.' }, { status: 401 })
  if (!(await isSessionVerified(caller))) {
    return NextResponse.json({ error: 'Finish signing in (email code and secondary password) first.' }, { status: 403 })
  }

  const body = await request.json().catch(() => ({}))
  const submissionId = typeof body.submissionId === 'string' ? body.submissionId : ''
  if (!submissionId) return NextResponse.json({ error: 'Missing payment.' }, { status: 400 })

  const { data: sub } = await caller.admin
    .from('payment_submissions')
    .select('id, tenant_id, client_id, amount_claimed, payment_method, reference_number, gcash_mobile, status, payment_date, created_at')
    .eq('id', submissionId)
    .maybeSingle()
  if (!sub) return NextResponse.json({ error: 'Payment submission not found.' }, { status: 404 })

  if (!(await hasTenantRole(caller, sub.tenant_id, ['admin', 'accounting']))) {
    return NextResponse.json({ error: 'Only accounting or admin staff can do this.' }, { status: 403 })
  }
  if (String(sub.status || '').toLowerCase() !== 'pending') {
    return NextResponse.json({ error: 'This payment is not pending.' }, { status: 400 })
  }
  if (!ONLINE.includes(String(sub.payment_method || ''))) {
    return NextResponse.json({ error: 'The admin check is only for online payments.' }, { status: 400 })
  }

  const { data: cfg } = await caller.admin.rpc('telegram_config')
  const conf = (Array.isArray(cfg) ? cfg[0] : cfg) as { bot_token?: string; chat_id?: string } | null
  if (!conf?.bot_token || !conf?.chat_id) {
    return NextResponse.json({ error: 'Telegram is not set up on the server, so the admin cannot be messaged.' }, { status: 500 })
  }

  const { data: client } = await caller.admin
    .from('clients')
    .select('customer_name, account_id')
    .eq('id', sub.client_id)
    .maybeSingle()

  const code = 'V' + Math.random().toString(36).slice(2, 6).toUpperCase()
  const text =
    `\u{1F514} Online payment check [${code}]\n` +
    `Customer: ${client?.customer_name || 'Unknown'}${client?.account_id ? ' · ' + client.account_id : ''}\n` +
    `Method: ${sub.payment_method}\n` +
    `Amount: ${peso(Number(sub.amount_claimed))}\n` +
    `Reference: ${sub.reference_number || '—'}\n` +
    `From: ${sub.gcash_mobile || '—'}\n` +
    `Paid on: ${phDate(sub.payment_date)}\n` +
    `Sent: ${phDateTime(sub.created_at)} (PH time)\n\n` +
    `Open ${sub.payment_method}, find this reference, then REPLY to this message with “Received” or “Not found”.`

  let messageId: number | null = null
  try {
    const tg = await fetch(`https://api.telegram.org/bot${conf.bot_token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: conf.chat_id, text }),
    })
    const tjson = (await tg.json().catch(() => ({}))) as { ok?: boolean; description?: string; result?: { message_id?: number } }
    if (!tjson?.ok) throw new Error(tjson?.description || 'Telegram rejected the message.')
    messageId = tjson.result?.message_id ?? null
  } catch (err) {
    return NextResponse.json(
      { error: `Could not send the Telegram message: ${err instanceof Error ? err.message : 'try again'}` },
      { status: 502 },
    )
  }

  const { error } = await caller.admin.rpc('escalate_payment_admin_check', {
    p_submission: submissionId,
    p_code: code,
    p_message_id: messageId,
    p_actor: caller.user.id,
  })
  if (error) return NextResponse.json({ error: error.message }, { status: 400 })

  return NextResponse.json({ ok: true, code })
}
