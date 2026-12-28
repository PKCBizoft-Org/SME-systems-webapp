import { NextRequest, NextResponse } from 'next/server'
import { adminClient } from '@/lib/serverSecurity'

// Telegram webhook: the admin REPLIES "Received"/"Not found" to a payment-check
// message the bot posted, and this records the verdict against that payment.
// Matching: the replied-to message id (stored when accounting escalated), or a
// code token like "V3F9" in the reply text as a fallback.
//
// Register once (after deploy), with the webhook secret from the vault:
//   https://api.telegram.org/bot<token>/setWebhook
//     ?url=https://bizoftph.com/api/telegram/webhook&secret_token=<secret>

// "Not found" must be tested before "found".
const NOTFOUND = /(not\s*found|notfound|wala|hindi|none|missing|absent)/i
const RECEIVED = /(received|receive|confirm|found|verified|ok|okay|yes|oo|opo|got\s*it|nakuha|legit|valid)/i

export async function GET() {
  return NextResponse.json({ ok: true })
}

export async function POST(request: NextRequest) {
  const admin = adminClient()
  if (!admin) return NextResponse.json({ ok: true, skipped: 'no admin client' })

  const { data: cfg } = await admin.rpc('telegram_config')
  const conf = (Array.isArray(cfg) ? cfg[0] : cfg) as { bot_token?: string; chat_id?: string; webhook_secret?: string } | null

  // Only Telegram knows the secret token we set with setWebhook.
  if (conf?.webhook_secret && request.headers.get('x-telegram-bot-api-secret-token') !== conf.webhook_secret) {
    return NextResponse.json({ error: 'bad secret' }, { status: 401 })
  }

  const body = await request.json().catch(() => null)
  const msg = body?.message || body?.edited_message
  const text: string = String(msg?.text || '').trim()
  if (!msg || !text) return NextResponse.json({ ok: true })

  const replyTo: number | null = msg?.reply_to_message?.message_id ?? null
  const from: string =
    [msg?.from?.first_name, msg?.from?.last_name].filter(Boolean).join(' ') || msg?.from?.username || 'Admin'

  let verdict: 'Received' | 'NotFound' | null = null
  if (NOTFOUND.test(text)) verdict = 'NotFound'
  else if (RECEIVED.test(text)) verdict = 'Received'
  if (!verdict) return NextResponse.json({ ok: true, skipped: 'no verdict' })

  const codeMatch = text.match(/\b(V[0-9A-Za-z]{4})\b/)
  const code = codeMatch ? codeMatch[1].toUpperCase() : null

  const { data, error } = await admin.rpc('admin_check_respond', {
    p_message_id: replyTo,
    p_code: code,
    p_verdict: verdict,
    p_by: from,
    p_note: text.slice(0, 300),
  })
  const res = (Array.isArray(data) ? data[0] : data) as
    | { found?: boolean; customer?: string; reference?: string; code?: string }
    | null

  // Acknowledge in the group so the admin sees it registered (best effort).
  try {
    if (conf?.bot_token && conf?.chat_id && msg?.message_id != null) {
      const ack =
        res && res.found
          ? verdict === 'Received'
            ? `✅ Marked RECEIVED — ${res.customer} (ref ${res.reference || '—'}). Accounting can verify it now.`
            : `❌ Marked NOT FOUND — ${res.customer}. Accounting will reject it.`
          : `⚠️ Could not match that to a waiting payment check. Reply directly to the payment message, or include its code (e.g. ${code || 'Vxxxx'}).`
      // Telegram sometimes drops a send; one retry, and if the reply-to is refused, send it plainly.
      const send = (withReply: boolean) =>
        fetch(`https://api.telegram.org/bot${conf.bot_token}/sendMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(
            withReply
              ? { chat_id: conf.chat_id, text: ack, reply_to_message_id: msg.message_id, allow_sending_without_reply: true }
              : { chat_id: conf.chat_id, text: ack },
          ),
          signal: AbortSignal.timeout(8000),
        })
          .then((r) => r.ok)
          .catch(() => false)
      if (!(await send(true)) && !(await send(true)) && !(await send(false))) {
        console.error('telegram ack not delivered', { verdict, found: !!res?.found })
      }
    }
  } catch {
    // An ack failure never matters; the verdict is already saved.
  }

  if (error) return NextResponse.json({ ok: true, error: error.message })
  return NextResponse.json({ ok: true })
}
