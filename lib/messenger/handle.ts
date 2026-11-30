import type { SupabaseClient } from '@supabase/supabase-js'
import { createHash, randomBytes, randomInt } from 'node:crypto'
import { classify, detectLang, disconnectNote, extractCode, extractMobile, issueType, peso, say, type Lang } from './brain'
import { normalizePhilippineMobile, sendSms, smsConfigured } from '@/lib/sms'

// What the Messenger bot does with one customer message. Everything that touches
// customer data goes through the linked client_id, which is only set after the
// customer proves they own the registered mobile number (SMS code).

export const PAUSE_HOURS = 12          // bot stays quiet this long after a staff reply
const CODE_TTL_MIN = 10
const MAX_CODE_ATTEMPTS = 5

type Thread = {
  psid: string
  tenant_id: string
  client_id: string | null
  pending_client_id: string | null
  link_code_hash: string | null
  link_code_expires_at: string | null
  link_attempts: number
  codes_sent_day: string | null
  codes_sent_count: number
  awaiting: string | null
  bot_paused_until: string | null
  last_customer_at: string | null
}

type Client = {
  id: string
  user_id: string | null
  customer_name: string | null
  plan_name: string | null
  mobile_number: string | null
  disconnection_flag: boolean | null
}

export type Outcome = { reply: string | null; intent: string }

const hashCode = (psid: string, code: string) =>
  createHash('sha256').update(`${psid}:${code}:${process.env.META_APP_SECRET || ''}`).digest('hex')

const manilaDay = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Manila' })

function dueLabel(d: string | null) {
  if (!d) return null
  const date = new Date(`${d.slice(0, 10)}T00:00:00+08:00`)
  return Number.isNaN(date.getTime()) ? d : date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'Asia/Manila' })
}

export async function getThread(admin: SupabaseClient, tenantId: string, psid: string): Promise<Thread> {
  const { data } = await admin.from('messenger_threads').select('*').eq('psid', psid).maybeSingle()
  if (data) return data as Thread
  const { data: created, error } = await admin
    .from('messenger_threads')
    .upsert({ psid, tenant_id: tenantId }, { onConflict: 'psid', ignoreDuplicates: false })
    .select('*')
    .single()
  if (error) throw error
  return created as Thread
}

export function isPaused(t: Pick<Thread, 'bot_paused_until'>, now = Date.now()) {
  return Boolean(t.bot_paused_until && new Date(t.bot_paused_until).getTime() > now)
}

export async function handleMessage(
  admin: SupabaseClient,
  thread: Thread,
  text: string,
  fbName: string | null,
): Promise<Outcome> {
  let lang: Lang = detectLang(text)
  // A bare number or code has no language: keep the one the customer was using.
  if (!/[a-z]{2,}/i.test(text)) {
    const { data: recent } = await admin
      .from('messenger_messages')
      .select('body')
      .eq('psid', thread.psid)
      .eq('direction', 'in')
      .order('created_at', { ascending: false })
      .limit(6)
    const worded = (recent || []).map((r) => String(r.body || '')).find((b) => /[a-z]{2,}/i.test(b))
    if (worded) lang = detectLang(worded)
  }
  const update = (patch: Record<string, unknown>) => admin.from('messenger_threads').update(patch).eq('psid', thread.psid)

  const { data: tenant } = await admin
    .from('tenants')
    .select('name, hotline, coverage_text, office_hours, support_contacts')
    .eq('id', thread.tenant_id)
    .maybeSingle()
  const biz = (tenant?.name || 'PKC NetLink').trim()
  const hotline = tenant?.hotline || null
  const coverage = (tenant?.coverage_text || '').trim() || null
  const hours = (tenant?.office_hours || '').trim() || (lang === 'ceb' ? 'sa adlaw' : 'during the day')
  const contacts = (tenant?.support_contacts || '').trim() || hotline || (lang === 'ceb' ? 'I-message lang mi diri.' : 'Just message us here.')

  let client: Client | null = null
  if (thread.client_id) {
    const { data } = await admin
      .from('clients')
      .select('id, user_id, customer_name, plan_name, mobile_number, disconnection_flag')
      .eq('id', thread.client_id)
      .eq('tenant_id', thread.tenant_id)
      .maybeSingle()
    client = (data as Client) || null
  }
  const name = client?.customer_name || fbName

  // ---- 0. "I changed my number": collect name, address, new number for staff ----
  if (thread.awaiting?.startsWith('nc_')) {
    const { data: draft } = await admin
      .from('messenger_number_requests')
      .select('id')
      .eq('psid', thread.psid)
      .eq('status', 'draft')
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle()
    if (classify(text) === 'cancel' || !draft) {
      if (draft) await admin.from('messenger_number_requests').update({ status: 'cancelled' }).eq('id', draft.id)
      await update({ awaiting: null })
      return { reply: say('cancelled', lang), intent: 'numchange_cancelled' }
    }
    const answer = text.trim().slice(0, 200)
    if (thread.awaiting === 'nc_name') {
      await admin.from('messenger_number_requests').update({ full_name: answer }).eq('id', draft.id)
      await update({ awaiting: 'nc_address' })
      return { reply: say('ncAskAddress', lang), intent: 'numchange_name' }
    }
    if (thread.awaiting === 'nc_address') {
      await admin.from('messenger_number_requests').update({ address: answer }).eq('id', draft.id)
      await update({ awaiting: 'nc_mobile' })
      return { reply: say('ncAskMobile', lang), intent: 'numchange_address' }
    }
    const newMobile = extractMobile(text)
    if (!newMobile) return { reply: say('ncBadMobile', lang), intent: 'numchange_bad_mobile' }
    await admin.from('messenger_number_requests')
      .update({ new_mobile: newMobile, status: 'open', client_id: thread.client_id })
      .eq('id', draft.id)
    await update({ awaiting: null, needs_staff: true })
    return { reply: say('ncDone', lang, { mobile: newMobile, hours }), intent: 'numchange_sent' }
  }
  if (classify(text) === 'numchange') {
    await admin.from('messenger_number_requests').update({ status: 'cancelled' }).eq('psid', thread.psid).eq('status', 'draft')
    await admin.from('messenger_number_requests').insert({ tenant_id: thread.tenant_id, psid: thread.psid, client_id: thread.client_id })
    await update({ awaiting: 'nc_name', link_code_hash: null, pending_client_id: null })
    return { reply: say('ncAskName', lang), intent: 'numchange' }
  }

  // ---- 1. waiting for the SMS code -----------------------------------------
  const code = extractCode(text)
  if (thread.awaiting === 'code' && code) {
    if (!thread.link_code_hash || !thread.link_code_expires_at || new Date(thread.link_code_expires_at).getTime() < Date.now()) {
      await update({ awaiting: 'mobile', link_code_hash: null })
      return { reply: say('codeExpired', lang), intent: 'link_code_expired' }
    }
    // Count the guess in the database first (atomic), so parallel guesses can't beat the limit.
    const { data: attempt } = await admin.rpc('messenger_code_attempt', { p_psid: thread.psid })
    if (typeof attempt !== 'number') {
      await update({ awaiting: null, link_code_hash: null, needs_staff: true })
      return { reply: say('tooManyCodes', lang), intent: 'link_locked' }
    }
    if (!thread.pending_client_id || hashCode(thread.psid, code) !== thread.link_code_hash) {
      if (attempt >= MAX_CODE_ATTEMPTS) await update({ awaiting: null, link_code_hash: null, needs_staff: true })
      return { reply: say(attempt >= MAX_CODE_ATTEMPTS ? 'tooManyCodes' : 'codeWrong', lang), intent: 'link_code_wrong' }
    }
    await update({
      client_id: thread.pending_client_id, linked_at: new Date().toISOString(), pending_client_id: null,
      link_code_hash: null, link_code_expires_at: null, link_attempts: 0, awaiting: null,
    })
    const { data: linked } = await admin.from('clients').select('customer_name').eq('id', thread.pending_client_id).maybeSingle()
    return { reply: say('linked', lang, { name: linked?.customer_name || fbName }), intent: 'linked' }
  }

  // ---- 2. a mobile number while not linked: send a code --------------------
  const mobile = extractMobile(text)
  if (!client && mobile && (thread.awaiting === 'mobile' || thread.awaiting === 'code' || classify(text) === 'fallback' || classify(text) === 'link')) {
    return sendLinkCode(admin, thread, mobile, lang, biz, update)
  }

  // ---- 3. normal questions ---------------------------------------------------
  const intent = classify(text)
  const needsAccount = intent === 'bill' || intent === 'repair' || intent === 'verify'

  if (intent === 'unlink') {
    await update({ client_id: null, linked_at: null, awaiting: null })
    return { reply: say('unlinked', lang), intent }
  }
  if (intent === 'link' && client) return { reply: say('linked', lang, { name }), intent: 'already_linked' }
  if ((intent === 'link' || needsAccount) && !client) {
    if (intent === 'verify') return { reply: say('verify', lang, { name }), intent }
    await update({ awaiting: 'mobile' })
    return { reply: say(intent === 'repair' ? 'repairNeedLink' : 'needLink', lang, { biz }), intent }
  }

  switch (intent) {
    case 'coverage':
      return { reply: coverage ? say('coverage', lang, { coverage }) : say('coverageUnknown', lang), intent }
    case 'apply':
      return { reply: say('apply', lang, { coverage: coverage || (lang === 'ceb' ? 'pangutan-a among staff' : 'ask our staff') }), intent }
    case 'contact':
      return { reply: say('contact', lang, { contacts, hours }), intent }
    case 'cancel':
      if (thread.awaiting) await update({ awaiting: null, link_code_hash: null, pending_client_id: null })
      return { reply: say('cancelled', lang), intent }
    case 'greet':
    case 'thanks':
    case 'pay':
    case 'verify':
      return { reply: say(intent, lang, { name }), intent }
    case 'plans':
    {
      // The business's real plans, so prices are never made up.
      const { data: plans } = await admin
        .from('internet_plans')
        .select('speed, price')
        .eq('tenant_id', thread.tenant_id)
        .eq('active', true)
        .order('price')
      const planList = (plans || []).length
        ? (plans || []).map((p) => `
• ${p.speed} — ${peso(Number(p.price))}${lang === 'ceb' ? ' kada bulan' : '/month'}`).join('')
        : lang === 'ceb' ? ' makita sa PKC app (Plan & Bills).' : ' see the PKC app (Plan & Bills).'
      return { reply: say('plans', lang, { plan: client?.plan_name || null, planList }), intent }
    }
    case 'bill':
      return { reply: await billReply(admin, client!, lang), intent }
    case 'repair':
      return { reply: await createRepair(admin, client!, text, lang), intent }
    case 'human':
      await update({ needs_staff: true })
      return { reply: say('human', lang, { hotline }), intent }
    default:
      await update({ needs_staff: true })
      return { reply: say('fallback', lang), intent: 'fallback' }
  }
}

async function sendLinkCode(
  admin: SupabaseClient,
  thread: Thread,
  mobile: string,
  lang: Lang,
  biz: string,
  update: (p: Record<string, unknown>) => PromiseLike<unknown>,
): Promise<Outcome> {
  const today = manilaDay()
  const sentToday = thread.codes_sent_day === today ? thread.codes_sent_count : 0
  const codeSent: Outcome = { reply: say('codeSent', lang, { last4: mobile.slice(-4) }), intent: 'link_code_sent' }

  // Match on the last 4 digits in SQL, then compare the full normalized number.
  const { data: candidates } = await admin
    .from('clients')
    .select('id, mobile_number, account_status')
    .eq('tenant_id', thread.tenant_id)
    .ilike('mobile_number', `%${mobile.slice(-4)}`)
    .limit(50)
  const matches = (candidates || []).filter((c) => c.mobile_number && normalizePhilippineMobile(c.mobile_number) === mobile)
  // Several accounts on one number: prefer an active one; staff can relink by hand.
  const pick = matches.find((c) => /active/i.test(String(c.account_status || ''))) || matches[0] || null
  const willSend = Boolean(pick) && smsConfigured()

  // Limits, under one database lock: 5 requests a day per Messenger user (any number),
  // and only for texts that really go out, 5 a day per number and 30 an hour per business.
  // Not-found numbers can't use up a real customer's or the business's quota.
  const { data: claim, error: claimError } = await admin.rpc('messenger_claim_link_request', {
    p_tenant: thread.tenant_id, p_mobile: mobile, p_psid: thread.psid, p_send: willSend,
  })
  if (claimError || claim !== 'ok') return { reply: say('tooManyCodes', lang), intent: 'link_rate_limited' }

  // From here every path looks the same to the person chatting: "code sent", then
  // guesses count as wrong until the limit. Only a real send can ever link.
  const code = String(randomInt(0, 1_000_000)).padStart(6, '0')
  await update({
    pending_client_id: willSend ? pick!.id : null,
    link_code_hash: willSend ? hashCode(thread.psid, code) : hashCode(thread.psid, randomBytes(16).toString('hex')),
    link_code_expires_at: new Date(Date.now() + CODE_TTL_MIN * 60_000).toISOString(),
    link_attempts: 0,
    awaiting: 'code',
    ...(willSend ? {} : { needs_staff: true }),
    codes_sent_day: today,
    codes_sent_count: sentToday + 1,
  })
  if (!willSend) return { ...codeSent, intent: pick ? 'link_sms_off' : 'link_not_found' }
  try {
    await sendSms(mobile, `${biz}: Your Messenger link code is ${code}. It expires in ${CODE_TTL_MIN} minutes. Do not share it with anyone.`)
  } catch (err) {
    console.error('Messenger link SMS failed:', err instanceof Error ? err.message : err)
    await update({ pending_client_id: null, needs_staff: true })
    return { ...codeSent, intent: 'link_sms_failed' }
  }
  return codeSent
}

async function billReply(admin: SupabaseClient, client: Client, lang: Lang): Promise<string> {
  const { data } = await admin
    .from('billing_balances')
    .select('balance, closed, due_date')
    .eq('client_id', client.id)
  const open = (data || []).filter((b) => !b.closed && Number(b.balance) > 0)
  const total = Math.round(open.reduce((s, b) => s + Number(b.balance), 0) * 100) / 100
  if (total <= 0) return say('billNone', lang, { name: client.customer_name })
  const due = open.map((b) => b.due_date).filter(Boolean).sort()[0] || null
  let text = say('bill', lang, { name: client.customer_name, amount: peso(total), due: dueLabel(due) })
  if (client.disconnection_flag) text += disconnectNote(lang)
  return text
}

async function createRepair(admin: SupabaseClient, client: Client, text: string, lang: Lang): Promise<string> {
  const issue = issueType(text)
  const description = `Reported via Messenger: ${text.trim()}`.slice(0, 500)

  if (client.user_id) {
    // Same insert as the app's Report form; a trigger creates the technician job
    // and refuses a duplicate open report of the same issue.
    const { error } = await admin.from('service_requests').insert({
      user_id: client.user_id, client_id: client.id, request_type: 'repair',
      issue_type: issue, description, status: 'Pending',
    })
    if (error) {
      if (/already reported/i.test(error.message)) return say('repairDuplicate', lang, { name: client.customer_name })
      throw error
    }
  } else {
    // No app account: create the technician job directly (same shape the trigger makes).
    const { data: open } = await admin
      .from('repair_records')
      .select('id, status, problem_description')
      .eq('client_id', client.id)
      .eq('job_type', 'repair')
      .ilike('problem_description', `${issue}%`)
    if ((open || []).some((r) => !/complete|resolved|done|fixed|cancel/i.test(String(r.status || '')))) {
      return say('repairDuplicate', lang, { name: client.customer_name })
    }
    const { error } = await admin.from('repair_records').insert({
      client_id: client.id, repair_date: new Date().toISOString().slice(0, 10),
      problem_description: `${issue}: ${description}`, status: 'Pending', job_type: 'repair',
    })
    if (error) throw error
  }
  return say('repairCreated', lang, { name: client.customer_name, issue })
}
