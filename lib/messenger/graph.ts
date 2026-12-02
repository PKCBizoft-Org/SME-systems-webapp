import { createHmac, timingSafeEqual } from 'node:crypto'

// Meta Messenger Platform helpers. Env:
//   MESSENGER_PAGE_TOKEN   Page access token (Meta app -> Messenger -> Access tokens)
//   META_APP_SECRET        app secret, used to check X-Hub-Signature-256
//   MESSENGER_VERIFY_TOKEN any word we choose; pasted into the webhook setup
//   META_APP_ID            our app id, so our own message echoes are ignored
//   MESSENGER_GRAPH_VERSION optional, e.g. "v23.0"; unset = the app's default version

export function messengerConfigured() {
  return Boolean(process.env.MESSENGER_PAGE_TOKEN && process.env.META_APP_SECRET && process.env.MESSENGER_VERIFY_TOKEN)
}

// True when the raw request body was signed with our app secret.
export function validSignature(rawBody: string, header: string | null, secret = process.env.META_APP_SECRET || '') {
  if (!secret || !header?.startsWith('sha256=')) return false
  const expected = createHmac('sha256', secret).update(rawBody, 'utf8').digest('hex')
  const given = header.slice(7)
  if (given.length !== expected.length) return false
  return timingSafeEqual(Buffer.from(given, 'hex'), Buffer.from(expected, 'hex'))
}

function graphUrl(path: string) {
  const v = process.env.MESSENGER_GRAPH_VERSION
  return `https://graph.facebook.com/${v ? `${v}/` : ''}${path}`
}

async function post(body: Record<string, unknown>) {
  const token = process.env.MESSENGER_PAGE_TOKEN
  if (!token) throw new Error('MESSENGER_PAGE_TOKEN is not set.')
  const res = await fetch(graphUrl('me/messages'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
    cache: 'no-store',
  })
  if (!res.ok) {
    const detail = await res.text().catch(() => '')
    throw new Error(`Messenger send failed (${res.status}): ${detail.slice(0, 300)}`)
  }
}

// "Typing…" bubble, so the reply feels like a person typing.
export async function sendTyping(psid: string) {
  await post({ recipient: { id: psid }, sender_action: 'typing_on' }).catch(() => {})
}

// A normal reply inside the 24-hour window. Messenger allows up to 2,000 characters.
export async function sendText(psid: string, text: string, quick: string[] = []) {
  const message: Record<string, unknown> = { text: text.slice(0, 2000) }
  // Tap buttons under the reply; tapping sends the title as a normal message.
  if (quick.length) message.quick_replies = quick.slice(0, 13).map((t) => ({ content_type: 'text', title: t.slice(0, 20), payload: t }))
  await post({ recipient: { id: psid }, messaging_type: 'RESPONSE', message })
}

// A picture by public URL (the GCash QR). Messenger shows it inline and lets them save it.
export async function sendImage(psid: string, url: string) {
  await post({
    recipient: { id: psid },
    messaging_type: 'RESPONSE',
    message: { attachment: { type: 'image', payload: { url, is_reusable: true } } },
  })
}

// A follow-up the customer did not just ask for (survey date, result, number updated).
// Inside 24 hours of their last message it is a normal message; after that Meta only
// allows it with the ACCOUNT_UPDATE tag (application or account status changes).
export async function sendUpdate(psid: string, text: string, lastCustomerAt: string | null) {
  const fresh = lastCustomerAt && Date.now() - new Date(lastCustomerAt).getTime() < 23 * 3600_000
  await post({
    recipient: { id: psid },
    ...(fresh ? { messaging_type: 'RESPONSE' } : { messaging_type: 'MESSAGE_TAG', tag: 'ACCOUNT_UPDATE' }),
    message: { text: text.slice(0, 2000) },
  })
}

// Customer's public profile name (first_name). Needs the Page token; null if Meta refuses.
export async function profileFirstName(psid: string): Promise<string | null> {
  const token = process.env.MESSENGER_PAGE_TOKEN
  if (!token) return null
  try {
    const res = await fetch(graphUrl(`${encodeURIComponent(psid)}?fields=first_name`), {
      headers: { Authorization: `Bearer ${token}` },
      cache: 'no-store',
    })
    if (!res.ok) return null
    const body = await res.json()
    return typeof body?.first_name === 'string' ? body.first_name : null
  } catch {
    return null
  }
}
