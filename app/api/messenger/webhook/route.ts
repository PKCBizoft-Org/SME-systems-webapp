import { NextRequest, NextResponse } from 'next/server'
import { adminClient, tenantHasFeature } from '@/lib/serverSecurity'
import { messengerConfigured, profileFirstName, sendImage, sendText, sendTyping, validSignature } from '@/lib/messenger/graph'
import { getThread, handleImage, handleMessage, isPaused, PAUSE_HOURS } from '@/lib/messenger/handle'
import { say, detectLang } from '@/lib/messenger/brain'

// Facebook Page / Messenger webhook. No AI: the bot answers from fixed, human-written
// replies (lib/messenger/brain.ts) and the customer's real account data.
// Env: MESSENGER_TENANT_ID (which business this Page belongs to) + the ones in graph.ts.

type MessagingEvent = {
  sender?: { id?: string }
  recipient?: { id?: string }
  message?: {
    mid?: string
    text?: string
    is_echo?: boolean
    app_id?: number | string
    sticker_id?: number | string
    attachments?: { type?: string; payload?: { url?: string; sticker_id?: number | string } }[]
  }
  postback?: { title?: string; payload?: string }
}

// Meta's one-time check when the webhook URL is saved in the app dashboard.
export async function GET(request: NextRequest) {
  const p = request.nextUrl.searchParams
  const token = process.env.MESSENGER_VERIFY_TOKEN
  if (token && p.get('hub.mode') === 'subscribe' && p.get('hub.verify_token') === token) {
    return new NextResponse(p.get('hub.challenge') || '', { status: 200, headers: { 'Content-Type': 'text/plain' } })
  }
  return NextResponse.json({ error: 'Not allowed.' }, { status: 403 })
}

export async function POST(request: NextRequest) {
  const raw = await request.text()
  if (!messengerConfigured()) return NextResponse.json({ ok: true, skipped: 'messenger not configured' })
  if (!validSignature(raw, request.headers.get('x-hub-signature-256'))) {
    return NextResponse.json({ error: 'Bad signature.' }, { status: 401 })
  }
  const admin = adminClient()
  const tenantId = process.env.MESSENGER_TENANT_ID
  if (!admin || !tenantId) return NextResponse.json({ error: 'Server configuration is missing.' }, { status: 500 })

  let body: { object?: string; entry?: { messaging?: MessagingEvent[] }[] }
  try {
    body = JSON.parse(raw)
  } catch {
    return NextResponse.json({ error: 'Bad JSON.' }, { status: 400 })
  }
  if (body.object !== 'page') return NextResponse.json({ ok: true })
  // No bot replies (and nothing stored) when the business's plan has no Messenger.
  if (!(await tenantHasFeature(tenantId, 'messenger', admin))) return NextResponse.json({ ok: true, skipped: 'messenger_not_in_plan' })

  for (const entry of body.entry || []) {
    for (const ev of entry.messaging || []) {
      try {
        await handleEvent(admin, tenantId, ev)
      } catch (err) {
        console.error('Messenger event failed:', err instanceof Error ? err.message : err)
      }
    }
  }
  // Always 200 so Meta doesn't resend; failures are logged above.
  return NextResponse.json({ ok: true })
}

async function handleEvent(admin: NonNullable<ReturnType<typeof adminClient>>, tenantId: string, ev: MessagingEvent) {
  const msg = ev.message

  // A message sent BY the Page. Our own replies echo back with our app id; anything
  // else is a staff member answering in the Page inbox, so the bot steps back.
  if (msg?.is_echo) {
    const ours = process.env.META_APP_ID && String(msg.app_id || '') === process.env.META_APP_ID
    const customer = ev.recipient?.id
    if (ours || !customer) return
    const thread = await getThread(admin, tenantId, customer)
    // Facebook's own automatic replies (welcome message, keyword replies) also echo
    // here, within seconds of the customer's message. A person typing takes longer,
    // so only a reply that comes 15+ seconds after the customer's last message
    // counts as staff taking over.
    const lastIn = thread.last_customer_at ? new Date(thread.last_customer_at).getTime() : 0
    // Echoes with no words (Messenger's GCash "send money" card, payment receipts,
    // templates from other apps) are not a person answering: they must not pause the bot.
    const typed = Boolean((msg.text || '').trim())
    const automatic = !typed || (lastIn > 0 && Date.now() - lastIn < 15_000)
    if (!automatic) {
      await admin.from('messenger_threads').update({
        bot_paused_until: new Date(Date.now() + PAUSE_HOURS * 3600_000).toISOString(),
        needs_staff: false,
      }).eq('psid', thread.psid)
    }
    await admin.from('messenger_messages').insert({
      psid: customer, direction: 'staff', body: (msg.text || '').slice(0, 2000), mid: msg.mid || null,
      intent: `${automatic ? 'auto' : 'staff'}${msg.app_id ? `:app ${msg.app_id}` : ''}`,
    })
    return
  }

  const psid = ev.sender?.id
  if (!psid) return
  // The Get Started button and menu items arrive as postbacks; treat them as typed text.
  const text = (ev.postback?.payload === 'GET_STARTED' ? 'hi' : msg?.text || ev.postback?.title || '').trim()

  // Log first; the unique mid stops Meta's retries from answering twice.
  const thread = await getThread(admin, tenantId, psid)
  const { data: inRow, error: dup } = await admin.from('messenger_messages').insert({
    psid, direction: 'in', body: (text || (msg?.attachments ? `[attachment:${msg.attachments.map((a) => a?.type || '?').join(',')}]` : '')).slice(0, 2000), mid: msg?.mid || null,
  }).select('id')
  if (dup && /duplicate|unique/i.test(dup.message)) return
  await admin.from('messenger_threads').update({ last_customer_at: new Date().toISOString() }).eq('psid', psid)

  if (isPaused(thread)) return // staff are handling this chat

  let reply: string | null
  let intent: string
  let quick: string[] = []
  let image: string | null | undefined
  const photo = msg?.attachments?.find((a) => a?.type === 'image' && a.payload?.url && !a.payload?.sticker_id)
  if (!text && photo && !msg?.sticker_id) {
    // A photo: often a payment receipt. Saved, and used if they are paying.
    try {
      ;({ reply, intent, quick = [] } = await handleImage(admin, thread, photo.payload!.url!))
    } catch (err) {
      console.error('Messenger photo error:', err instanceof Error ? err.message : err)
      await admin.from('messenger_threads').update({ needs_staff: true }).eq('psid', psid)
      reply = say('attachment', 'ceb', {})
      intent = 'attachment'
    }
  } else if (!text) {
    // sticker / voice / file: let staff look
    await admin.from('messenger_threads').update({ needs_staff: true }).eq('psid', psid)
    reply = say('attachment', 'ceb', {})
    intent = 'attachment'
  } else {
    await sendTyping(psid)
    try {
      const fbName = thread.client_id ? null : await profileFirstName(psid)
      ;({ reply, intent, quick = [], image } = await handleMessage(admin, thread, text, fbName, { getStarted: ev.postback?.payload === 'GET_STARTED' }))
    } catch (err) {
      console.error('Messenger bot error:', err instanceof Error ? err.message : err)
      await admin.from('messenger_threads').update({ needs_staff: true }).eq('psid', psid)
      reply = say('error', detectLang(text))
      intent = 'error'
    }
  }
  if (!reply) return
  // A short pause feels more like a person typing.
  await new Promise((r) => setTimeout(r, Math.min(600 + reply.length * 8, 2000)))
  await sendText(psid, reply, image ? [] : quick)
  await admin.from('messenger_messages').insert({ psid, direction: 'out', body: reply, intent })
  // The GCash QR goes right after the "how to pay" text.
  if (image) await sendImage(psid, image).catch((err) => console.error('Messenger QR send failed:', err instanceof Error ? err.message : err))
  // Keep what the bot made of the customer's message, for the Teach the bot list.
  const inId = inRow?.[0]?.id
  if (inId) await admin.from('messenger_messages').update({ intent }).eq('id', inId)
}
