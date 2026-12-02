import { NextRequest, NextResponse } from 'next/server'
import { getCaller, isSessionVerified, type Caller } from '@/lib/serverSecurity'

// Staff side of the Messenger bot (admin or accounting of the business):
//   GET ?view=needs    chats the bot handed to staff (unknown question, "agent", photo…)
//   GET ?view=leads    people who want a new connection
//   GET ?view=teach    questions the bot did not understand + what staff already taught
//   GET ?view=insights last 30 days: messages, topics, leads, most-missed questions
//   POST               handled | lead | teach | ignore | forget
const STAFF = ['admin', 'accounting']
const TEACHABLE = ['bill', 'pay', 'verify', 'repair', 'status', 'plans', 'apply', 'coverage', 'contact', 'human', 'greet', 'thanks', 'numchange']
const LEAD_STATUSES = ['new', 'contacted', 'installed', 'closed']

async function authorize(request: NextRequest): Promise<{ caller: Caller; tenants: string[] } | { error: NextResponse }> {
  const caller = await getCaller(request)
  if (!caller) return { error: NextResponse.json({ error: 'Your session is invalid or expired.' }, { status: 401 }) }
  if (!(await isSessionVerified(caller))) {
    return { error: NextResponse.json({ error: 'Finish signing in (email code and secondary password) first.' }, { status: 403 }) }
  }
  const { data } = await caller.admin.from('tenant_users').select('tenant_id, role').eq('user_id', caller.user.id)
  const tenants = [...new Set((data || []).filter((r) => STAFF.includes(String(r.role))).map((r) => r.tenant_id as string))]
  if (tenants.length === 0) return { error: NextResponse.json({ error: 'Only admin or accounting can do this.' }, { status: 403 }) }
  return { caller, tenants }
}

// The bot's detailed outcome names, grouped into topics people can read.
function topic(intent: string | null): string {
  const i = intent || 'other'
  if (i === 'apply' || i.startsWith('lead_')) return 'New connection'
  if (i === 'repair' || i === 'outage_known') return 'Internet problem'
  if (i === 'status') return 'Repair status'
  if (i === 'link' || i.startsWith('link') || i === 'linked' || i === 'already_linked' || i === 'unlink') return 'Account linking'
  if (i.startsWith('numchange')) return 'Changed number'
  if (i === 'bill') return 'Bill / balance'
  if (i === 'pay' || i === 'verify') return 'Payments'
  if (i === 'plans') return 'Plans and prices'
  if (i === 'coverage') return 'Coverage'
  if (i === 'contact' || i === 'human') return 'Contact / staff'
  if (i === 'greet' || i === 'thanks') return 'Greetings'
  if (i === 'fallback') return 'Not understood'
  if (i === 'taught') return 'Taught answers'
  if (i === 'attachment') return 'Photos'
  return 'Other'
}

const clean = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '')

export async function GET(request: NextRequest) {
  const auth = await authorize(request)
  if ('error' in auth) return auth.error
  const { caller, tenants } = auth
  const view = request.nextUrl.searchParams.get('view') || 'needs'
  const db = caller.admin

  if (view === 'leads') {
    const { data, error } = await db
      .from('messenger_leads')
      .select('id, full_name, address, plan, mobile, status, staff_note, created_at, updated_at')
      .in('tenant_id', tenants)
      .neq('status', 'draft')
      .neq('status', 'cancelled')
      .order('created_at', { ascending: false })
      .limit(200)
    if (error) return NextResponse.json({ error: error.message }, { status: 500 })
    return NextResponse.json({ leads: data || [] })
  }

  const { data: threads } = await db
    .from('messenger_threads')
    .select('psid, client_id, needs_staff, last_customer_at, awaiting')
    .in('tenant_id', tenants)
    .order('last_customer_at', { ascending: false, nullsFirst: false })
    .limit(500)
  const psids = (threads || []).map((t) => t.psid)

  if (view === 'insights') {
    // Last 30 days: how busy the bot is, what people ask, and what it keeps missing.
    const since = new Date(Date.now() - 30 * 86400_000).toISOString()
    const [{ data: inbound }, { data: leadRows }] = await Promise.all([
      psids.length
        ? db
            .from('messenger_messages')
            .select('id, psid, body, intent, created_at')
            .in('psid', psids)
            .eq('direction', 'in')
            .gte('created_at', since)
            .order('created_at', { ascending: false })
            .limit(5000)
        : Promise.resolve({ data: [] as { id: number; psid: string; body: string | null; intent: string | null; created_at: string }[] }),
      db.from('messenger_leads').select('status, outside_coverage').in('tenant_id', tenants).gte('created_at', since).not('status', 'in', '(draft,cancelled)'),
    ])
    const rows = inbound || []
    const intents: Record<string, number> = {}
    const days: Record<string, number> = {}
    const missed = new Map<string, { text: string; count: number; messageId: number }>()
    for (const m of rows) {
      const intent = m.intent || 'other'
      const t = topic(intent)
      intents[t] = (intents[t] || 0) + 1
      const day = new Date(m.created_at).toLocaleDateString('en-CA', { timeZone: 'Asia/Manila' })
      days[day] = (days[day] || 0) + 1
      if (intent === 'fallback' && m.body) {
        const key = m.body.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80)
        if (!key) continue
        const hit = missed.get(key)
        if (hit) hit.count++
        else missed.set(key, { text: m.body.slice(0, 160), count: 1, messageId: m.id })
      }
    }
    const leadsByStatus: Record<string, number> = {}
    for (const l of leadRows || []) leadsByStatus[l.status] = (leadsByStatus[l.status] || 0) + 1
    return NextResponse.json({
      messages: rows.length,
      people: new Set(rows.map((r) => r.psid)).size,
      fallback: intents['Not understood'] || 0,
      intents,
      days,
      leads: (leadRows || []).length,
      leadsByStatus,
      outsideCoverage: (leadRows || []).filter((l) => l.outside_coverage).length,
      topMissed: [...missed.values()].sort((a, b) => b.count - a.count).slice(0, 10),
    })
  }

  if (view === 'teach') {
    const [{ data: unknown }, { data: taught }] = await Promise.all([
      psids.length
        ? db
            .from('messenger_messages')
            .select('id, psid, body, created_at')
            .in('psid', psids)
            .eq('direction', 'in')
            .eq('intent', 'fallback')
            .eq('reviewed', false)
            .order('created_at', { ascending: false })
            .limit(100)
        : Promise.resolve({ data: [] }),
      db.from('messenger_bot_phrases').select('id, phrase, intent, answer_ceb, answer_en, created_at').in('tenant_id', tenants).order('created_at', { ascending: false }),
    ])
    return NextResponse.json({ unknown: unknown || [], taught: taught || [], intents: TEACHABLE })
  }

  // needs reply
  const waiting = (threads || []).filter((t) => t.needs_staff).slice(0, 100)
  const clientIds = waiting.map((t) => t.client_id).filter(Boolean) as string[]
  const [{ data: clients }, { data: messages }] = await Promise.all([
    clientIds.length ? db.from('clients').select('id, customer_name, area, mobile_number').in('id', clientIds) : Promise.resolve({ data: [] }),
    waiting.length
      ? db
          .from('messenger_messages')
          .select('psid, direction, body, intent, created_at')
          .in('psid', waiting.map((t) => t.psid))
          .order('created_at', { ascending: false })
          .limit(waiting.length * 6)
      : Promise.resolve({ data: [] }),
  ])
  const byClient = new Map((clients || []).map((c) => [c.id, c]))
  const chats = waiting.map((t) => ({
    psid: t.psid,
    last_customer_at: t.last_customer_at,
    client: t.client_id ? byClient.get(t.client_id) || null : null,
    messages: (messages || []).filter((m) => m.psid === t.psid).slice(0, 5).reverse(),
  }))
  return NextResponse.json({ chats })
}

export async function POST(request: NextRequest) {
  const auth = await authorize(request)
  if ('error' in auth) return auth.error
  const { caller, tenants } = auth
  const db = caller.admin
  const body = await request.json().catch(() => ({}))
  const action = clean(body.action, 20)

  // The thread a psid or message belongs to must be in one of the caller's businesses.
  async function threadTenant(psid: string) {
    const { data } = await db.from('messenger_threads').select('tenant_id').eq('psid', psid).maybeSingle()
    return data && tenants.includes(data.tenant_id) ? (data.tenant_id as string) : null
  }
  async function messageThread(id: number) {
    const { data } = await db.from('messenger_messages').select('psid').eq('id', id).maybeSingle()
    return data ? threadTenant(data.psid) : null
  }

  if (action === 'handled') {
    const psid = clean(body.psid, 64)
    if (!psid || !(await threadTenant(psid))) return NextResponse.json({ error: 'Chat not found.' }, { status: 404 })
    await db.from('messenger_threads').update({ needs_staff: false }).eq('psid', psid)
    return NextResponse.json({ ok: true })
  }

  if (action === 'lead') {
    const id = clean(body.id, 64)
    const status = clean(body.status, 20)
    if (!id || !LEAD_STATUSES.includes(status)) return NextResponse.json({ error: 'Missing lead or status.' }, { status: 400 })
    const { data: lead } = await db.from('messenger_leads').select('tenant_id').eq('id', id).maybeSingle()
    if (!lead || !tenants.includes(lead.tenant_id)) return NextResponse.json({ error: 'Lead not found.' }, { status: 404 })
    const note = clean(body.note, 300)
    await db
      .from('messenger_leads')
      .update({ status, ...(note ? { staff_note: note } : {}), handled_by: caller.user.id, updated_at: new Date().toISOString() })
      .eq('id', id)
    return NextResponse.json({ ok: true })
  }

  if (action === 'ignore') {
    const id = Number(body.messageId)
    if (!id || !(await messageThread(id))) return NextResponse.json({ error: 'Message not found.' }, { status: 404 })
    await db.from('messenger_messages').update({ reviewed: true }).eq('id', id)
    return NextResponse.json({ ok: true })
  }

  if (action === 'teach') {
    const phrase = clean(body.phrase, 120)
    const intent = clean(body.intent, 20)
    const answerCeb = clean(body.answerCeb, 1000)
    const answerEn = clean(body.answerEn, 1000)
    if (phrase.length < 2) return NextResponse.json({ error: 'Type the words customers use (at least 2 letters).' }, { status: 400 })
    if (intent && !TEACHABLE.includes(intent)) return NextResponse.json({ error: 'Pick one of the listed answers.' }, { status: 400 })
    if (!intent && !answerCeb && !answerEn) return NextResponse.json({ error: 'Pick an existing answer or write a new one.' }, { status: 400 })
    const messageId = Number(body.messageId) || 0
    let tenantId = tenants[0]
    if (messageId) {
      const t = await messageThread(messageId)
      if (!t) return NextResponse.json({ error: 'Message not found.' }, { status: 404 })
      tenantId = t
    }
    const { error } = await db.from('messenger_bot_phrases').insert({
      tenant_id: tenantId,
      phrase,
      intent: intent || null,
      answer_ceb: intent ? null : answerCeb || null,
      answer_en: intent ? null : answerEn || null,
      created_by: caller.user.id,
    })
    if (error) {
      if (/duplicate|unique/i.test(error.message)) return NextResponse.json({ error: 'The bot already knows that phrase.' }, { status: 409 })
      return NextResponse.json({ error: error.message }, { status: 500 })
    }
    if (messageId) await db.from('messenger_messages').update({ reviewed: true }).eq('id', messageId)
    return NextResponse.json({ ok: true })
  }

  if (action === 'forget') {
    const id = clean(body.phraseId, 64)
    const { data: row } = await db.from('messenger_bot_phrases').select('tenant_id').eq('id', id).maybeSingle()
    if (!row || !tenants.includes(row.tenant_id)) return NextResponse.json({ error: 'Phrase not found.' }, { status: 404 })
    await db.from('messenger_bot_phrases').delete().eq('id', id)
    return NextResponse.json({ ok: true })
  }

  return NextResponse.json({ error: 'Unknown action.' }, { status: 400 })
}
