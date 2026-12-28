// Semaphore (https://semaphore.co) SMS helper for server-side alerts.
// Needs SEMAPHORE_API_KEY (and optionally SEMAPHORE_SENDER_NAME) in the server
// environment. Until the key is added, smsConfigured() is false and callers
// skip sending instead of failing.

export function smsConfigured() {
  return Boolean(process.env.SEMAPHORE_API_KEY)
}

// 09XXXXXXXXX, 9XXXXXXXXX, 639XXXXXXXXX and +639XXXXXXXXX -> 639XXXXXXXXX
export function normalizePhilippineMobile(value: string) {
  const raw = value.trim().replace(/[^\d+]/g, '')
  if (raw.startsWith('+63')) return `63${raw.slice(3)}`
  if (raw.startsWith('63')) return raw
  if (raw.startsWith('09')) return `63${raw.slice(1)}`
  if (raw.startsWith('9') && raw.length === 10) return `63${raw}`
  return raw
}

export async function sendSms(mobile: string, message: string) {
  const apiKey = process.env.SEMAPHORE_API_KEY
  if (!apiKey) throw new Error('SEMAPHORE_API_KEY is not set.')

  const recipient = normalizePhilippineMobile(mobile)
  if (!/^639\d{9}$/.test(recipient)) throw new Error('Not a valid Philippine mobile number.')

  const form = new URLSearchParams({ apikey: apiKey, number: recipient, message })
  if (process.env.SEMAPHORE_SENDER_NAME) form.set('sendername', process.env.SEMAPHORE_SENDER_NAME)

  const response = await fetch('https://api.semaphore.co/api/v4/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
    cache: 'no-store',
  })

  if (!response.ok) throw new Error(`The SMS provider rejected the request (${response.status}).`)
  // Semaphore answers 200 with an array of messages; anything else (e.g. an error
  // object about credits or the sender name) means nothing was queued.
  const body = await response.json().catch(() => null)
  if (!Array.isArray(body) || body.length === 0) {
    throw new Error(`The SMS provider did not queue the message: ${JSON.stringify(body)?.slice(0, 200)}`)
  }
  if (body.some((m) => String(m?.status || '').toLowerCase() === 'failed')) {
    throw new Error('The SMS provider marked the message as failed.')
  }
  return recipient
}

// Credits left (one credit is one SMS), or null when the provider does not answer.
export async function smsCredits(): Promise<number | null> {
  const apiKey = process.env.SEMAPHORE_API_KEY
  if (!apiKey) return null
  try {
    const response = await fetch(`https://api.semaphore.co/api/v4/account?apikey=${encodeURIComponent(apiKey)}`, {
      cache: 'no-store',
      signal: AbortSignal.timeout(10_000),
    })
    const body = await response.json()
    const raw = (Array.isArray(body) ? body[0] : body)?.credit_balance
    const credits = raw === null || raw === undefined || raw === '' ? NaN : Number(raw)
    return response.ok && Number.isFinite(credits) ? credits : null
  } catch {
    return null
  }
}

// One message to many numbers (outage advisories). Semaphore takes up to 1,000
// comma-separated numbers per call. Returns how many were queued.
export async function sendBulkSms(mobiles: string[], message: string) {
  const apiKey = process.env.SEMAPHORE_API_KEY
  if (!apiKey) throw new Error('SEMAPHORE_API_KEY is not set.')
  const numbers = [...new Set(mobiles.map(normalizePhilippineMobile).filter((n) => /^639\d{9}$/.test(n)))]
  let queued = 0
  for (let i = 0; i < numbers.length; i += 1000) {
    const form = new URLSearchParams({ apikey: apiKey, number: numbers.slice(i, i + 1000).join(','), message })
    if (process.env.SEMAPHORE_SENDER_NAME) form.set('sendername', process.env.SEMAPHORE_SENDER_NAME)
    const response = await fetch('https://api.semaphore.co/api/v4/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
      cache: 'no-store',
    })
    const body = await response.json().catch(() => null)
    if (!response.ok || !Array.isArray(body)) {
      throw new Error(`The SMS provider did not queue the advisory: ${JSON.stringify(body)?.slice(0, 200)}`)
    }
    queued += body.filter((m) => String(m?.status || '').toLowerCase() !== 'failed').length
  }
  return queued
}

// ------------------------------------------------------------- billing texts
// Plain ASCII ("PHP", not the peso sign) so each text stays a cheap 160-char GSM message.

export type BillingSmsKind =
  | 'bill_new'
  | 'due_soon'
  | 'due_today'
  | 'grace_last'
  | 'disconnect'
  | 'terminated'
  | 'reconnected'
  | 'submitted'
  | 'paid'
  | 'rejected'
  | 'collected'

const php = (value: unknown) =>
  `PHP ${Number(value || 0).toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`

const shortDate = (iso: string | null | undefined) =>
  iso ? new Date(`${iso.slice(0, 10)}T00:00:00`).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) : ''

export function billingSmsText(
  kind: BillingSmsKind,
  d: {
    business?: string | null
    name?: string | null
    amount: unknown
    billRef?: string | null
    due?: string | null
    receipt?: string | null
    collector?: string | null
    hotline?: string | null
    billType?: string | null
    reason?: string | null
    /** Receipt link; added only when the text still fits one SMS (160 characters). */
    link?: string | null
  },
) {
  const biz = (d.business || 'PKC NetLink').trim()
  const first = (d.name || '').trim().split(/\s+/)[0]
  const hi = first ? `Hi ${first}, ` : 'Hi, '
  // "installation fee bill INS-0001", "bill SAM-00012" (monthly)
  const kindLabel = d.billType && d.billType !== 'Monthly' ? `${d.billType.toLowerCase()} bill` : 'bill'
  const bill = d.billRef ? `${kindLabel} ${d.billRef}` : `your ${kindLabel}`
  switch (kind) {
    case 'bill_new':
      return `${hi}${bill} for ${php(d.amount)} is out, due ${shortDate(d.due)}. Pay in the app under Plan & Bills.`
    case 'due_soon':
      return `${hi}reminder: ${bill} for ${php(d.amount)} is due on ${shortDate(d.due)}. Pay in the app under Plan & Bills.`
    case 'due_today':
      return `${hi}your ${bill} for ${php(d.amount)} is due today (${shortDate(d.due)}). Pay in the app under Plan & Bills.`
    case 'submitted':
      return `${hi}your payment of ${php(d.amount)}${d.billRef ? ` for ${bill}` : ''} is under review. We will text you once Accounting approves it.`
    case 'rejected':
      return `${hi}your payment of ${php(d.amount)} was not approved${d.reason ? ` (${d.reason})` : ''}. Please check it in the app and send it again.`
    case 'grace_last':
      return `${hi}${php(d.amount)} for ${bill} is still unpaid. Today is the last day to pay to avoid suspension tomorrow.`
    case 'disconnect':
      return `${hi}your service is suspended due to unpaid ${bill} (${php(d.amount)}). Pay in the app under Plan & Bills to reconnect.`
    case 'terminated':
      return `${hi}your account was terminated due to unpaid ${bill} (${php(d.amount)}). Please contact ${biz} to restore your service.`
    case 'reconnected':
      return `${hi}your internet service has been reconnected. Thank you for settling your account!`
    case 'paid': {
      const base = `${hi}payment approved! We have received your ${php(d.amount)}${d.receipt ? `, receipt ${d.receipt}` : ''}. Thank you!`
      const withLink = d.link ? `${base} Receipt: ${d.link.replace(/^https?:\/\//, '')}` : base
      return withLink.length <= 160 ? withLink : base
    }
    case 'collected': {
      // The customer is the check on the collector: if they did not pay, they call right away.
      const who = (d.collector || '').trim().split(/\s+/)[0] || 'Our collector'
      const call = d.hotline ? `call ${d.hotline.trim()}` : `contact ${biz}`
      return `${hi}${who} collected ${php(d.amount)} cash for ${bill}. Accounting will confirm it. Not you? Please ${call} right away.`
    }
  }
}
