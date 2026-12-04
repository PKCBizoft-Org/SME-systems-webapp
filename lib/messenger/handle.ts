import type { SupabaseClient } from '@supabase/supabase-js'
import { createHash, randomBytes, randomInt } from 'node:crypto'
import { classify, detectLang, disconnectNote, extractAmount, extractCode, extractMobile, extractRef, expandShort, feeText, APP_DOWNLOAD_URL, APP_GUIDE_URL, inCoverage, issueType, normalize, notRegistered, peso, say, unsureOfAccount, wantsNewConnection, type Intent, type Lang } from './brain'
import { normalizePhilippineMobile, sendSms, smsConfigured } from '@/lib/sms'
import { emailNewLead } from '@/lib/messenger/leadEmail'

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
  pay_proof_path?: string | null
  pay_proof_hash?: string | null
  pay_proof_at?: string | null
  pay_ref?: string | null
  after_link?: string | null
}

type Client = {
  id: string
  user_id: string | null
  customer_name: string | null
  plan_name: string | null
  mobile_number: string | null
  disconnection_flag: boolean | null
}

export type Outcome = { reply: string | null; intent: string; quick?: string[]; image?: string | null }

const PROOF_BUCKET = 'payment-proofs'

// Total still open on the customer's bills (what the app calls the balance).
async function openBalance(admin: SupabaseClient, clientId: string): Promise<number> {
  const { data } = await admin.from('billing_balances').select('balance, closed').eq('client_id', clientId)
  const open = (data || []).filter((b) => !b.closed && Number(b.balance) > 0)
  return Math.round(open.reduce((s, b) => s + Number(b.balance), 0) * 100) / 100
}

// The language the customer has been writing in (for photos, which have no words).
async function threadLang(admin: SupabaseClient, psid: string): Promise<Lang> {
  const { data: recent } = await admin
    .from('messenger_messages')
    .select('body')
    .eq('psid', psid)
    .eq('direction', 'in')
    .order('created_at', { ascending: false })
    .limit(6)
  const worded = (recent || []).map((r) => String(r.body || '')).find((b) => /[a-z]{2,}/i.test(b) && b !== '[attachment]')
  return worded ? detectLang(worded) : 'ceb'
}

// "How to pay" with the balance and the business's GCash QR (sent as a picture).
async function payStart(admin: SupabaseClient, thread: Thread, client: Client, lang: Lang, qr: string | null): Promise<Outcome> {
  const balance = await openBalance(admin, client.id)
  // Start clean: an older photo in the chat is not this payment's receipt.
  await admin.from('messenger_threads').update({
    awaiting: 'pay_proof', after_link: null, pay_ref: null, pay_proof_path: null, pay_proof_hash: null, pay_proof_at: null,
  }).eq('psid', thread.psid)
  return { reply: say('pay', lang, { amount: balance > 0 ? peso(balance) : undefined }), intent: 'pay', image: qr }
}

// Receipt + reference + amount -> a Pending payment in the Accounting queue.
async function submitPayment(admin: SupabaseClient, thread: Thread, client: Client, amount: number, lang: Lang): Promise<Outcome> {
  const update = (patch: Record<string, unknown>) => admin.from('messenger_threads').update(patch).eq('psid', thread.psid)
  let path = thread.pay_proof_path || ''
  if (!path || !thread.pay_ref) {
    await update({ awaiting: 'pay_proof' })
    return { reply: say('pay', lang, {}), intent: 'pay_missing_proof' }
  }
  // A photo sent before the account was linked sits under messenger/pending/: move it to the customer.
  if (!path.startsWith(`messenger/${client.id}/`)) {
    const moved = `messenger/${client.id}/${path.split('/').pop()}`
    const { error } = await admin.storage.from(PROOF_BUCKET).move(path, moved)
    if (error) throw error
    path = moved
  }
  const { data, error } = await admin.rpc('messenger_submit_payment', {
    p_client_id: client.id, p_amount: amount, p_reference_number: thread.pay_ref,
    p_proof_path: path, p_proof_hash: thread.pay_proof_hash || null, p_psid: thread.psid,
  })
  if (error) {
    await update({ awaiting: null, needs_staff: true })
    return { reply: say('payFailed', lang, { detail: error.message.replace(/\.$/, '') }), intent: 'pay_failed' }
  }
  await update({ awaiting: null, pay_proof_path: null, pay_proof_hash: null, pay_proof_at: null, pay_ref: null })
  return {
    reply: say('payDone', lang, { name: client.customer_name, amount: peso(Number((data as { amount?: number })?.amount ?? amount)), ref: thread.pay_ref }),
    intent: 'pay_submitted',
  }
}

// Tap buttons offered after greetings and when the bot did not understand.
const QUICK: Record<Lang, string[]> = {
  ceb: ['Akong bill', 'Report a problem', 'Repair status', 'Magpa-install', 'Plans', 'Coverage', 'Contact'],
  en: ['Check my bill', 'Report a problem', 'Repair status', 'New connection', 'Plans', 'Coverage', 'Contact'],
}

// Is the office closed right now (Manila time)? Reads hours like "7:00 AM to 7:00 PM".
export function officeClosed(hoursText: string | null, now = new Date()): boolean {
  const times = [...String(hoursText || '').matchAll(/(\d{1,2})(?::(\d{2}))?\s*(am|pm)/gi)].map((m) => {
    let h = Number(m[1]) % 12
    if (m[3].toLowerCase() === 'pm') h += 12
    return h * 60 + Number(m[2] || 0)
  })
  if (times.length < 2) return false
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Manila', hour: 'numeric', minute: 'numeric', hourCycle: 'h23' }).formatToParts(now)
  const mins = Number(parts.find((p) => p.type === 'hour')?.value || 0) * 60 + Number(parts.find((p) => p.type === 'minute')?.value || 0)
  return mins < times[0] || mins >= times[1]
}

// 639171234567 -> 09171234567, the way people write it.
const localMobile = (m: string | null | undefined) => (m ? '0' + String(m).slice(-10) : '')

const shortDay = (iso: string | null) =>
  iso ? new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'Asia/Manila' }) : ''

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
  opts: { getStarted?: boolean } = {},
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
    .select('name, hotline, coverage_text, office_hours, support_contacts, install_fee, install_fee_regular, coverage_keywords, gcash_qr_url')
    .eq('id', thread.tenant_id)
    .maybeSingle()
  const biz = (tenant?.name || 'PKC NetLink').trim()
  const hotline = tenant?.hotline || null
  const coverage = (tenant?.coverage_text || '').trim() || null
  const hours = (tenant?.office_hours || '').trim() || (lang === 'ceb' ? 'sa adlaw' : 'during the day')
  const contacts = (tenant?.support_contacts || '').trim() || hotline || (lang === 'ceb' ? 'I-message lang mi diri.' : 'Just message us here.')
  const fee = feeText(lang, tenant?.install_fee != null ? Number(tenant.install_fee) : null, tenant?.install_fee_regular != null ? Number(tenant.install_fee_regular) : null)
  const closedNote = officeClosed(tenant?.office_hours || null) ? say('afterHours', lang, { hours }) : ''
  const qr = (tenant?.gcash_qr_url as string | null) || null
  const planListText = async () => {
    const { data: plans } = await admin
      .from('internet_plans')
      .select('speed, price')
      .eq('tenant_id', thread.tenant_id)
      .eq('active', true)
      .is('only_barangay_code', null) // area-only plans (e.g. P500 Tagnanan) show only in the app
      .eq('promote', true) // PKC advertises only P750 / P1000 / P1500
      .order('price')
    return (plans || []).length
      ? (plans || []).map((p) => `\n• ${p.speed} — ${peso(Number(p.price))}${lang === 'ceb' ? ' kada bulan' : '/month'}`).join('')
      : lang === 'ceb' ? ' makita sa PKC app (Plan & Bills).' : ' see the PKC app (Plan & Bills).'
  }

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
  const yesNo = lang === 'ceb' ? ['Oo', 'Wala pa'] : ['Yes', 'Not yet']
  const flowReset = {
    awaiting: null, after_link: null, link_code_hash: null, pending_client_id: null,
    pay_ref: null, pay_proof_path: null, pay_proof_hash: null, pay_proof_at: null,
  }

  // ---- Get Started button: a fresh start. Linked chats get the menu; everyone else is
  // asked first whether they are already a client (yes -> app + link, no -> app / new connection).
  if (opts.getStarted) {
    if (client) {
      await update(flowReset)
      return { reply: say('greet', lang, { name }), intent: 'greet', quick: QUICK[lang] }
    }
    await update({ ...flowReset, awaiting: 'customer_q' })
    return { reply: say('greetAskCustomer', lang, { name: name || '', biz }).replace('Hi !', 'Hi!'), intent: 'greet', quick: yesNo }
  }

  // ---- 0a. new connection: active contact number, then installation address; a technician calls to survey
  if (thread.awaiting?.startsWith('ld_')) {
    const { data: lead } = await admin
      .from('messenger_leads')
      .select('id, full_name')
      .eq('psid', thread.psid)
      .eq('status', 'draft')
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle()
    if (classify(text) === 'cancel' || !lead) {
      if (lead) await admin.from('messenger_leads').update({ status: 'cancelled' }).eq('id', lead.id)
      await update({ awaiting: null })
      return { reply: say('cancelled', lang), intent: 'lead_cancelled', quick: QUICK[lang] }
    }
    // Asking about plans or prices mid-way: answer, then repeat the question.
    const step = thread.awaiting === 'ld_address' ? 'leadAskInstallAddress' : 'leadStart'
    if (!extractMobile(text) && classify(text) === 'plans') {
      // Fee is already in the plans text, so leave it out of the repeated question.
      const again = step === 'leadStart' ? say('leadStart', lang, { biz }) : say(step, lang)
      return { reply: say('plans', lang, { plan: client?.plan_name || null, planList: await planListText(), fee }) + '\n\n' + again, intent: 'lead_plans' }
    }
    if (thread.awaiting === 'ld_address') {
      const address = text.trim().slice(0, 200)
      const covered = inCoverage(address, (tenant?.coverage_keywords as string[] | null) || [])
      const { data: done } = await admin.from('messenger_leads')
        .update({ address, status: 'new', outside_coverage: covered === false, lang, updated_at: new Date().toISOString() })
        .eq('id', lead.id).select('mobile').maybeSingle()
      await update({ awaiting: null, needs_staff: true })
      try {
        await emailNewLead(admin, thread.tenant_id, { name: lead.full_name || fbName, mobile: localMobile(done?.mobile) || null, address, outsideCoverage: covered === false })
      } catch (err) {
        console.error('New lead email failed:', err instanceof Error ? err.message : err)
      }
      const vars = { name: lead.full_name || fbName, mobile: localMobile(done?.mobile), coverage: coverage || '' }
      return { reply: say(covered === false && coverage ? 'leadOutside' : 'leadSurvey', lang, vars) + closedNote, intent: 'lead_sent' }
    }
    // ld_mobile (and older drafts still on ld_name / ld_plan): get an active number first.
    const leadMobile = extractMobile(text)
    if (!leadMobile) {
      if (thread.awaiting !== 'ld_mobile') {
        await update({ awaiting: 'ld_mobile' })
        return { reply: say('leadStart', lang, { biz, fee }), intent: 'lead_restart' }
      }
      return { reply: say('ncBadMobile', lang), intent: 'lead_bad_mobile' }
    }
    await admin.from('messenger_leads').update({ mobile: leadMobile, full_name: lead.full_name || fbName || null }).eq('id', lead.id)
    await update({ awaiting: 'ld_address' })
    return { reply: say('leadAskInstallAddress', lang), intent: 'lead_mobile' }
  }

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
    return { reply: say('ncDone', lang, { mobile: newMobile, hours }) + closedNote, intent: 'numchange_sent' }
  }
  if (classify(text) === 'numchange') {
    await admin.from('messenger_number_requests').update({ status: 'cancelled' }).eq('psid', thread.psid).eq('status', 'draft')
    await admin.from('messenger_number_requests').insert({ tenant_id: thread.tenant_id, psid: thread.psid, client_id: thread.client_id })
    await update({ awaiting: 'nc_name', link_code_hash: null, pending_client_id: null })
    return { reply: say('ncAskName', lang), intent: 'numchange' }
  }

  // ---- 0b. paying in Messenger: receipt photo -> reference number -> amount ----
  if (thread.awaiting === 'pay_ref' || thread.awaiting === 'pay_amount' || thread.awaiting === 'pay_proof') {
    const asked = classify(text)
    if (asked === 'cancel') {
      await update({ awaiting: null, pay_ref: null })
      return { reply: say('cancelled', lang), intent: 'pay_cancelled', quick: QUICK[lang] }
    }
    // Words with no number and a clear other question: leave the payment steps.
    const leave = !/\d/.test(text) && asked !== 'fallback' && asked !== 'pay'
    if (!leave && thread.awaiting !== 'pay_proof') {
      if (!client) {
        await update({ awaiting: 'mobile', after_link: 'pay_ref' })
        return { reply: say('payNeedLink', lang, { biz }), intent: 'pay_need_link' }
      }
      if (thread.awaiting === 'pay_ref') {
        const ref = extractRef(text)
        if (!ref) return { reply: say('payBadRef', lang), intent: 'pay_bad_ref' }
        await update({ pay_ref: ref, awaiting: 'pay_amount' })
        const balance = await openBalance(admin, client.id)
        return {
          reply: say('payAskAmount', lang, { amount: balance > 0 ? peso(balance) : undefined }),
          intent: 'pay_ref',
          quick: balance > 0 ? [String(balance)] : [],
        }
      }
      const amount = extractAmount(text)
      if (!amount) return { reply: say('payBadAmount', lang), intent: 'pay_bad_amount' }
      return submitPayment(admin, thread, client, amount, lang)
    }
    if (leave) await update({ awaiting: null })
  }

  // ---- 0c. "Are you already a customer?" (asked before the number when someone wants to
  // pay or see a bill and the chat is not linked yet) ----------------------------------
  const YES_NO = lang === 'ceb' ? ['Oo', 'Wala pa'] : ['Yes', 'Not yet']
  const guide = APP_GUIDE_URL
    ? `\n🎥 ${APP_GUIDE_URL}`
    : lang === 'ceb'
      ? `\n1. I-download ang app: ${APP_DOWNLOAD_URL}\n2. Ablihi ug i-tap ang "Create an account", ug i-verify ang imong email.\n3. Sa home, i-tap ang "Already a ${biz} client?" ug i-type ang mobile number nga naa sa imong account.\n4. I-type ang code nga i-text namo. Makita na nimo imong bill. ✅`
      : `\n1. Download the app: ${APP_DOWNLOAD_URL}\n2. Open it, tap "Create an account" and verify your email.\n3. On the home screen, tap "Already a ${biz} client?" and enter the mobile number on your account.\n4. Enter the code we text you. Your bill shows up. ✅`
  const saidYes = (t: string) => /\b(oo|o|opo|oh|yes|yup|yep|yeah|oum|uu|naa|na|meron|mayroon|existing|customer|client|registered|installed|done|nahuman)\b/.test(t) && !/\b(wala|dili|di|wa|not|no|hindi|nope|dipa)\b/.test(t)
  const saidNo = (t: string) => /\b(wala|dili|di|wa|no|not|hindi|nope|dipa|wala pa|dili pa)\b/.test(t)

  // ---- 0c'. "Is this photo a payment receipt?" (asked when a photo comes in outside a payment)
  if (thread.awaiting === 'img_q') {
    const t = expandShort(normalize(text))
    const isYes = /\b(oo|o|opo|oh|yes|yup|yep|yeah|uu|oum|resibo|receipt|bayad|payment|mobayad)\b/.test(t) && !/\b(dili|di|no|not|hindi|nope|wala)\b/.test(t)
    if (isYes && thread.pay_proof_path) {
      if (client) {
        await update({ awaiting: 'pay_ref' })
        return { reply: say('payProofSaved', lang), intent: 'img_receipt' }
      }
      await update({ awaiting: 'customer_q', after_link: 'pay_ref' })
      return { reply: say('askCustomer', lang, { biz }), intent: 'img_receipt', quick: YES_NO }
    }
    if (saidNo(t) || classify(text) === 'cancel') {
      await update({ awaiting: null, needs_staff: true, pay_proof_path: null, pay_proof_hash: null, pay_proof_at: null })
      return { reply: say('imageNotReceipt', lang) + closedNote, intent: 'img_not_receipt' }
    }
    // Something else entirely: drop the question and answer that instead.
    await update({ awaiting: null, pay_proof_path: null, pay_proof_hash: null, pay_proof_at: null })
    thread.awaiting = null
  }
  if (thread.awaiting === 'customer_q' || thread.awaiting === 'app_q') {
    const t = expandShort(normalize(text))
    const step = thread.awaiting
    if (extractMobile(text)) {
      thread.awaiting = 'mobile'                       // they skipped ahead: step 2 sends the code
    } else if (classify(text) === 'cancel') {
      await update({ awaiting: null, after_link: null })
      return { reply: say('cancelled', lang), intent: 'cancelled', quick: QUICK[lang] }
    } else if (unsureOfAccount(text)) {
      await update({ awaiting: 'who' })
      return { reply: say('whoAreYou', lang, { biz }), intent: 'who_are_you', quick: lang === 'ceb' ? ['Customer na ko', 'Magpa-install'] : ['I’m a customer', 'New connection'] }
    } else if (step === 'customer_q' && /\b(app|apps|apk|application)\b/.test(t) && saidNo(t)) {
      // "client ko pero wala pa ko app": skip straight to the guide
      await update({ awaiting: 'mobile' })
      return { reply: say('appGuide', lang, { guide }), intent: 'app_guide' }
    } else if (saidYes(t)) {
      if (step === 'customer_q') {
        await update({ awaiting: 'app_q' })
        return { reply: say('askApp', lang, { biz }), intent: 'customer_yes', quick: YES_NO }
      }
      await update({ awaiting: 'mobile' })
      return { reply: say('askMobile', lang), intent: 'app_yes' }
    } else if (saidNo(t) || wantsNewConnection(text)) {
      if (step === 'customer_q') {
        // Not a client yet = an inquiry: contact number, then installation address (survey lead).
        await admin.from('messenger_leads').update({ status: 'cancelled' }).eq('psid', thread.psid).eq('status', 'draft')
        await admin.from('messenger_leads').insert({ tenant_id: thread.tenant_id, psid: thread.psid, full_name: fbName || null })
        await update({ awaiting: 'ld_mobile', after_link: null })
        return { reply: say('leadStart', lang, { biz, fee }), intent: 'customer_no' }
      }
      await update({ awaiting: 'mobile' })
      return { reply: say('appGuide', lang, { guide }), intent: 'app_guide' }
    } else {
      await update({ awaiting: null })
      thread.awaiting = null
    }
  }

  // ---- 0d. "I'm not registered / I don't know" while we ask for their number ----
  // Existing customers who don't know the registered number get staff help finding the
  // account (same queue as a number change); people without internet yet become a lead.
  if (thread.awaiting === 'who') {
    await update({ awaiting: null })
    if (/\b(customer|kustomer|client|existing|naa na|naa nay|subscriber|member)\b/.test(normalize(text)) && !wantsNewConnection(text)) {
      await admin.from('messenger_number_requests').update({ status: 'cancelled' }).eq('psid', thread.psid).eq('status', 'draft')
      await admin.from('messenger_number_requests').insert({ tenant_id: thread.tenant_id, psid: thread.psid, client_id: thread.client_id })
      await update({ awaiting: 'nc_name', link_code_hash: null, pending_client_id: null, after_link: null })
      return { reply: say('findAskName', lang), intent: 'find_account' }
    }
    thread.awaiting = null
  }
  const inLinkFlow = thread.awaiting === 'mobile' || thread.awaiting === 'code' || !!thread.after_link
  if (!client && !extractMobile(text) && !extractCode(text) &&
      inLinkFlow && (unsureOfAccount(text) || notRegistered(text))) {
    if (/(app|apps|apk|application)/.test(normalize(text)) && !unsureOfAccount(text)) {
      await update({ awaiting: 'mobile' })
      return { reply: say('appGuide', lang, { guide }), intent: 'app_guide' }
    }
    await update({ awaiting: 'who', link_code_hash: null, pending_client_id: null })
    return {
      reply: say('whoAreYou', lang, { biz }),
      intent: 'who_are_you',
      quick: lang === 'ceb' ? ['Customer na ko', 'Magpa-install'] : ['I’m a customer', 'New connection'],
    }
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
    const { data: linked } = await admin
      .from('clients')
      .select('id, user_id, customer_name, plan_name, mobile_number, disconnection_flag')
      .eq('id', thread.pending_client_id)
      .maybeSingle()
    const linkedReply = say('linked', lang, { name: linked?.customer_name || fbName })
    // They were paying when we asked them to link: carry on with the payment.
    if (linked && thread.after_link === 'pay_ref' && thread.pay_proof_path) {
      await update({ awaiting: 'pay_ref', after_link: null })
      return { reply: `${linkedReply}\n\n${say('payProofSaved', lang)}`, intent: 'linked' }
    }
    if (linked && (thread.after_link === 'pay' || thread.after_link === 'pay_ref')) {
      const next = await payStart(admin, thread, linked as Client, lang, qr)
      return { ...next, reply: `${linkedReply}\n\n${next.reply}`, intent: 'linked' }
    }
    return { reply: linkedReply, intent: 'linked', quick: QUICK[lang] }
  }

  // ---- 2. a mobile number while not linked: send a code --------------------
  const mobile = extractMobile(text)
  if (!client && mobile && (thread.awaiting === 'mobile' || thread.awaiting === 'code' || classify(text) === 'fallback' || classify(text) === 'link')) {
    return sendLinkCode(admin, thread, mobile, lang, biz, update)
  }

  // ---- 3. normal questions ---------------------------------------------------
  let intent: Intent = classify(text)
  // Phrases staff taught on the Messenger page win over the built-in guess.
  const { data: taught } = await admin
    .from('messenger_bot_phrases')
    .select('phrase, intent, answer_ceb, answer_en')
    .eq('tenant_id', thread.tenant_id)
    .limit(500)
  const said = ` ${normalize(text)} `
  const hit = (taught || [])
    .filter((t) => normalize(t.phrase) && said.includes(` ${normalize(t.phrase)} `))
    .sort((a, b) => b.phrase.length - a.phrase.length)[0]
  if (hit) {
    const custom = lang === 'ceb' ? hit.answer_ceb || hit.answer_en : hit.answer_en || hit.answer_ceb
    if (custom) return { reply: custom, intent: 'taught' }
    if (hit.intent) intent = hit.intent as Intent
  }
  const needsAccount = intent === 'bill' || intent === 'repair' || intent === 'verify' || intent === 'status'

  if (intent === 'unlink') {
    await update({ client_id: null, linked_at: null, awaiting: null })
    return { reply: say('unlinked', lang), intent }
  }
  if (intent === 'link' && client) return { reply: say('linked', lang, { name }), intent: 'already_linked' }
  if ((intent === 'link' || needsAccount) && !client) {
    if (intent === 'verify') return { reply: say('verify', lang, { name }), intent }
    if (intent === 'bill' || intent === 'link') {
      await update({ awaiting: 'customer_q' })
      return { reply: say('askCustomer', lang, { biz }), intent, quick: YES_NO }
    }
    await update({ awaiting: 'mobile' })
    return { reply: say(intent === 'repair' ? 'repairNeedLink' : 'needLink', lang, { biz }), intent }
  }

  switch (intent) {
    case 'coverage':
      return { reply: coverage ? say('coverage', lang, { coverage }) : say('coverageUnknown', lang), intent }
    case 'apply':
      await admin.from('messenger_leads').update({ status: 'cancelled' }).eq('psid', thread.psid).eq('status', 'draft')
      await admin.from('messenger_leads').insert({ tenant_id: thread.tenant_id, psid: thread.psid, full_name: client?.customer_name || fbName || null })
      await update({ awaiting: 'ld_mobile' })
      return { reply: say('leadStart', lang, { biz, fee }), intent }
    case 'contact':
      return { reply: say('contact', lang, { contacts, hours }), intent }
    case 'cancel':
      if (thread.awaiting) await update({ awaiting: null, link_code_hash: null, pending_client_id: null })
      return { reply: say('cancelled', lang), intent, quick: QUICK[lang] }
    case 'greet':
      if (!client) {
        await update({ ...flowReset, awaiting: 'customer_q' })
        return { reply: say('greetAskCustomer', lang, { name: name || '', biz }).replace('Hi !', 'Hi!'), intent, quick: yesNo }
      }
      await update(flowReset)
      return { reply: say(intent, lang, { name }), intent, quick: QUICK[lang] }
    case 'pay': {
      if (!client) {
        await update({ awaiting: 'customer_q', after_link: 'pay' })
        return { reply: say('askCustomer', lang, { biz }), intent, quick: YES_NO }
      }
      // Always start with the QR + "send the receipt": an earlier photo may not be a receipt.
      return payStart(admin, thread, client, lang, qr)
    }
    case 'app':
      return { reply: say('app', lang), intent }
    case 'thanks':
    case 'verify':
      return { reply: say(intent, lang, { name }), intent }
    case 'status':
      return { reply: await statusReply(admin, client!, lang), intent }
    case 'plans':
      // The business's real plans, so prices are never made up.
      return { reply: say('plans', lang, { plan: client?.plan_name || null, planList: await planListText(), fee }), intent }
    case 'bill':
      return { reply: await billReply(admin, client!, lang), intent }
    case 'repair': {
      // A known outage in their area: tell them instead of filing another report.
      const { data: outage } = await admin.rpc('messenger_active_outage', { p_client: client!.id })
      const o = Array.isArray(outage) ? outage[0] : null
      if (o) {
        const detail = String(o.message || '').replace(/\s+/g, ' ').trim().slice(0, 160)
        const until = o.ends_at
          ? (lang === 'ceb' ? ' Gidahom nga mobalik sa ' : ' Expected back by ') +
            new Date(o.ends_at).toLocaleString('en-US', { timeZone: 'Asia/Manila', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) + '.'
          : ''
        return { reply: say('outageNow', lang, { name: client!.customer_name, title: String(o.title || 'Service interruption'), detail: detail ? ` ${detail}` : '', until }), intent: 'outage_known' }
      }
      return { reply: await createRepair(admin, client!, text, lang), intent }
    }
    case 'human':
      await update({ needs_staff: true })
      return { reply: say('human', lang, { hotline }) + closedNote, intent }
    default:
      await update({ needs_staff: true })
      return { reply: say('fallback', lang) + closedNote, intent: 'fallback', quick: QUICK[lang] }
  }
}

// A photo from the customer. Kept as a possible payment receipt (private bucket,
// same one the app uses); if they are in the middle of paying, it moves them on.
export async function handleImage(admin: SupabaseClient, thread: Thread, url: string): Promise<Outcome> {
  const lang = await threadLang(admin, thread.psid)
  const update = (patch: Record<string, unknown>) => admin.from('messenger_threads').update(patch).eq('psid', thread.psid)
  const { data: tenant } = await admin.from('tenants').select('name').eq('id', thread.tenant_id).maybeSingle()
  const biz = (tenant?.name || 'PKC NetLink').trim()

  let saved = false
  try {
    const res = await fetch(url, { cache: 'no-store' })
    const type = res.headers.get('content-type') || ''
    const buf = res.ok && type.startsWith('image/') ? Buffer.from(await res.arrayBuffer()) : null
    if (buf && buf.length > 0 && buf.length <= 8 * 1024 * 1024) {
      const ext = type.includes('png') ? 'png' : type.includes('webp') ? 'webp' : 'jpg'
      const file = `${Date.now()}-${randomBytes(4).toString('hex')}.${ext}`
      const path = thread.client_id ? `messenger/${thread.client_id}/${file}` : `messenger/pending/${thread.psid}/${file}`
      const { error } = await admin.storage.from(PROOF_BUCKET).upload(path, buf, { contentType: type, upsert: false })
      if (!error) {
        await update({
          pay_proof_path: path,
          pay_proof_hash: createHash('sha256').update(buf).digest('hex'),
          pay_proof_at: new Date().toISOString(),
        })
        saved = true
      } else {
        console.error('Messenger receipt upload failed:', error.message)
      }
    }
  } catch (err) {
    console.error('Messenger receipt download failed:', err instanceof Error ? err.message : err)
  }

  const yesNo = lang === 'ceb' ? ['Oo', 'Dili'] : ['Yes', 'No']
  const paying = thread.awaiting === 'pay_proof' || thread.after_link === 'pay' || thread.after_link === 'pay_ref'
  if (saved && paying) {
    if (!thread.client_id) {
      // Still answering "existing client?" / "on the app?": keep that order, the photo waits.
      if (thread.awaiting === 'customer_q' || thread.awaiting === 'app_q') {
        await update({ after_link: 'pay_ref' })
        const again = say(thread.awaiting === 'customer_q' ? 'askCustomer' : 'askApp', lang, { biz })
        return { reply: `${lang === 'ceb' ? 'Nadawat ang picture! 📷' : 'Got the picture! 📷'} ${again}`, intent: 'pay_proof_unlinked', quick: lang === 'ceb' ? ['Oo', 'Wala pa'] : ['Yes', 'Not yet'] }
      }
      await update({ awaiting: 'mobile', after_link: 'pay_ref' })
      return { reply: say('payProofUnlinked', lang, { biz }), intent: 'pay_proof_unlinked' }
    }
    await update({ awaiting: 'pay_ref' })
    return { reply: say('payProofSaved', lang), intent: 'pay_proof' }
  }
  // Not mid-payment and not in another step: ask whether it is a receipt.
  if (saved && (!thread.awaiting || ['img_q', 'customer_q', 'app_q'].includes(thread.awaiting))) {
    await update({ awaiting: 'img_q' })
    return { reply: say('imageAsk', lang), intent: 'image_ask', quick: yesNo }
  }
  // Otherwise staff take a look; the earlier step stays as it was.
  await update({ needs_staff: true })
  return { reply: say('attachment', lang), intent: 'attachment' }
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

// Where their latest repair stands, in the words customers use.
async function statusReply(admin: SupabaseClient, client: Client, lang: Lang): Promise<string> {
  const { data } = await admin
    .from('repair_records')
    .select('status, problem_description, technician, accepted_at, started_at, arrived_at, completed_at, created_at')
    .eq('client_id', client.id)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle()
  if (!data) return say('statusNone', lang, { name: client.customer_name })
  const issue = String(data.problem_description || 'repair').split(':')[0].slice(0, 60)
  const tech = data.technician ? ` (${String(data.technician).split(/\s+/)[0]})` : ''
  const status = String(data.status || '').toLowerCase()
  if (status === 'completed' || data.completed_at) return say('statusDone', lang, { issue, when: shortDay(data.completed_at || data.created_at) })
  if (data.started_at || data.arrived_at || status === 'in progress') return say('statusWorking', lang, { issue, tech })
  if (data.accepted_at) return say('statusAccepted', lang, { issue, tech })
  return say('statusPending', lang, { issue, when: shortDay(data.created_at) })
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
