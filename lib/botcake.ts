import type { SupabaseClient } from '@supabase/supabase-js'
import { timingSafeEqual } from 'node:crypto'
import { issueType } from '@/lib/messenger/brain'
import { normalizePhilippineMobile } from '@/lib/sms'

// Botcake is the Messenger bot PKC runs on its Facebook Page. Two links with Bizoft:
//  1. Botcake's "JSON API" step calls /api/botcake/repair with the customer's
//     Messenger id, registered mobile number and problem. We file the repair the
//     same way the app's Report form does, so technicians see and accept it as usual.
//  2. When a technician accepts that job, the job-accepted alert asks Botcake to
//     send the "technician assigned" flow to the same Messenger user.
//
// Server settings (Vercel):
//   BOTCAKE_INBOUND_SECRET    shared secret Botcake sends in the x-bizoft-secret header
//   BOTCAKE_API_TOKEN         Botcake public API key (Settings > Integrations > API)
//   BOTCAKE_PAGE_ID           Facebook Page id the bot runs on
//   BOTCAKE_ASSIGNED_FLOW_ID  Botcake flow id of the "technician assigned" message
//   BOTCAKE_REPLY_FLOW_ID     Botcake flow that only shows {{bizoft_reply}}; sent a
//                             moment after the assigned flow saved the new text
//   BOTCAKE_TENANT_ID         business the page belongs to (falls back to MESSENGER_TENANT_ID)

export function botcakeTenantId() {
  return process.env.BOTCAKE_TENANT_ID || process.env.MESSENGER_TENANT_ID || ''
}

export function botcakeSecretOk(provided: string | null | undefined) {
  const expected = process.env.BOTCAKE_INBOUND_SECRET || ''
  if (expected.length < 16 || !provided) return false
  const a = Buffer.from(provided)
  const b = Buffer.from(expected)
  return a.length === b.length && timingSafeEqual(a, b)
}

// Every answer reads the same whether or not the number is a customer, so the bot
// can't be used to check which numbers belong to PKC customers.
export const REPLY = {
  received:
    '✅ Na-receive na namo imong report. Kung naay technician nga mo-accept, ma-message ka diri dayon sa iyang pangalan ug number.\n' +
    'Kung dinalian, tawag sa Technician: {tech}.',
  badNumber: 'Murag dili sakto ang number. I-type ang 11 digits nga number nga naka-register sa PKC (e.g. 09171234567), o tawag sa Technician: {tech}.',
  limit: 'Daghan na kaayo ka report karon. Tawag lang sa Technician: {tech} o maghulat sa among staff. Salamat!',
  outage: '⚠️ Naay kasamtangang problema sa linya sa inyong lugar: {title}.{until} Gi-ayo na kini sa among technicians, dili na kinahanglan mag-report. Salamat sa pasensya!',
} as const

export function fill(text: string, vars: Record<string, string>) {
  return text.replace(/\{(\w+)\}/g, (_, k) => vars[k] ?? '')
}

type Outcome = 'created' | 'duplicate' | 'not_found' | 'outage' | 'bad_number' | 'limit'
export type ReportResult = { reply: string; outcome: Outcome; repairId: string | null }

export async function reportRepair(
  admin: SupabaseClient,
  input: { tenantId: string; psid: string; mobile: string; problem: string; techPhone: string },
): Promise<ReportResult> {
  const vars = { tech: input.techPhone }
  const mobile = normalizePhilippineMobile(input.mobile || '')
  if (!/^639\d{9}$/.test(mobile)) return { reply: fill(REPLY.badNumber, vars), outcome: 'bad_number', repairId: null }

  const { data: requestId } = await admin.rpc('botcake_claim_request', {
    p_tenant: input.tenantId, p_psid: input.psid, p_mobile: mobile,
  })
  if (!requestId) return { reply: fill(REPLY.limit, vars), outcome: 'limit', repairId: null }
  const mark = (outcome: Outcome) => admin.from('botcake_requests').update({ outcome }).eq('id', requestId)

  // Match on the last 4 digits in SQL, then compare the full normalized number.
  const { data: candidates } = await admin
    .from('clients')
    .select('id, user_id, customer_name, mobile_number, account_status')
    .eq('tenant_id', input.tenantId)
    .ilike('mobile_number', `%${mobile.slice(-4)}`)
    .limit(50)
  const matches = (candidates || []).filter((c) => c.mobile_number && normalizePhilippineMobile(c.mobile_number) === mobile)
  const client = matches.find((c) => /active/i.test(String(c.account_status || ''))) || matches[0] || null
  if (!client) {
    await mark('not_found')
    return { reply: fill(REPLY.received, vars), outcome: 'not_found', repairId: null }
  }

  // A known outage in their area: say so instead of filing another report.
  const { data: outage } = await admin.rpc('messenger_active_outage', { p_client: client.id })
  const o = Array.isArray(outage) ? outage[0] : null
  if (o) {
    await mark('outage')
    const until = o.ends_at
      ? ' Gidahom nga mobalik sa ' + new Date(o.ends_at).toLocaleString('en-US', { timeZone: 'Asia/Manila', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) + '.'
      : ''
    return { reply: fill(REPLY.outage, { title: String(o.title || 'Service interruption'), until }), outcome: 'outage', repairId: null }
  }

  const text = String(input.problem || '').replace(/\s+/g, ' ').trim().slice(0, 300) || 'No internet'
  const issue = issueType(text)
  const description = `Reported via Messenger (Botcake): ${text}`.slice(0, 500)
  let repairId: string | null = null
  let duplicate = false

  if (client.user_id) {
    // Same insert as the app's Report form; a trigger creates the technician job
    // and refuses a duplicate open report of the same issue.
    const { data: req, error } = await admin.from('service_requests').insert({
      user_id: client.user_id, client_id: client.id, request_type: 'repair',
      issue_type: issue, description, status: 'Pending',
    }).select('id').maybeSingle()
    if (error) {
      if (!/already reported/i.test(error.message)) throw error
      duplicate = true
    } else if (req) {
      const { data: job } = await admin.from('repair_records').select('id').eq('service_request_id', req.id).maybeSingle()
      repairId = job?.id ?? null
    }
  } else {
    // No app account: create the technician job directly (same shape the trigger makes).
    const { data: open } = await admin
      .from('repair_records')
      .select('id, status')
      .eq('client_id', client.id)
      .eq('job_type', 'repair')
      .ilike('problem_description', `${issue}%`)
    if ((open || []).some((r) => !/complete|resolved|done|fixed|cancel/i.test(String(r.status || '')))) {
      duplicate = true
    } else {
      const { data: job, error } = await admin.from('repair_records').insert({
        client_id: client.id, repair_date: new Date().toISOString().slice(0, 10),
        problem_description: `${issue}: ${description}`, status: 'Pending', job_type: 'repair',
      }).select('id').maybeSingle()
      if (error) throw error
      repairId = job?.id ?? null
    }
  }

  if (duplicate) {
    // Message them when the open job is accepted, if nobody has yet.
    const { data: openJob } = await admin
      .from('repair_records')
      .select('id, technician_user_id, status')
      .eq('client_id', client.id)
      .eq('job_type', 'repair')
      .is('technician_user_id', null)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle()
    if (openJob && !/complete|resolved|done|fixed|cancel/i.test(String(openJob.status || ''))) repairId = openJob.id
  }

  if (repairId) {
    await admin.from('botcake_repair_links').upsert(
      { repair_id: repairId, tenant_id: input.tenantId, psid: input.psid },
      { onConflict: 'repair_id' },
    )
  }
  await mark(duplicate ? 'duplicate' : 'created')
  return { reply: fill(REPLY.received, vars), outcome: duplicate ? 'duplicate' : 'created', repairId }
}

export function botcakeSendConfigured() {
  return Boolean(process.env.BOTCAKE_API_TOKEN && process.env.BOTCAKE_PAGE_ID && process.env.BOTCAKE_ASSIGNED_FLOW_ID)
}

// Start a Botcake flow for one Messenger user.
export async function sendBotcakeFlow(psid: string, flowId: number) {
  const res = await fetch(
    `https://botcake.io/api/public_api/v1/pages/${process.env.BOTCAKE_PAGE_ID}/flows/send_flow`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'access-token': process.env.BOTCAKE_API_TOKEN! },
      body: JSON.stringify({ psid, flow_id: flowId }),
    },
  )
  const body = await res.json().catch(() => ({}))
  if (!res.ok || body?.success === false) throw new Error(`Botcake ${res.status}: ${JSON.stringify(body).slice(0, 200)}`)
}

// A flow shows custom fields as Botcake loaded them when the flow began, so
// text that the flow's JSON API step saves into {{bizoft_reply}} is not shown
// reliably by that same run. The flows therefore only save it, and Bizoft
// starts the reply flow (which just shows {{bizoft_reply}}) once it is saved.
export function replyFlowConfigured() {
  return Boolean(Number(process.env.BOTCAKE_REPLY_FLOW_ID)) && botcakeSendConfigured()
}

export async function sendReplyFlowSoon(psid: string) {
  await new Promise((resolve) => setTimeout(resolve, 4000))
  try {
    await sendBotcakeFlow(psid, Number(process.env.BOTCAKE_REPLY_FLOW_ID))
  } catch (err) {
    console.error('Botcake reply flow send failed:', err instanceof Error ? err.message : err)
  }
}

// Meta only lets a page message someone within 24 hours of their last message.
const WINDOW_MS = 24 * 60 * 60 * 1000

// Tell the Messenger user who reported this job which technician accepted it.
// At most once per job; a failed send is released so a retry can try again.
export async function notifyAcceptedViaBotcake(
  admin: SupabaseClient,
  job: { id: string; technician: string | null; technician_phone: string | null },
): Promise<'sent' | 'no_link' | 'not_configured' | 'expired' | 'failed'> {
  if (!botcakeSendConfigured()) return 'not_configured'
  const { data: link } = await admin
    .from('botcake_repair_links')
    .update({ notified_at: new Date().toISOString() })
    .eq('repair_id', job.id)
    .is('notified_at', null)
    .select('psid, created_at')
    .maybeSingle()
  if (!link) return 'no_link'
  if (Date.now() - new Date(link.created_at).getTime() > WINDOW_MS) return 'expired'

  try {
    // The flow itself calls /api/botcake/assigned to fetch the message text.
    await sendBotcakeFlow(link.psid, Number(process.env.BOTCAKE_ASSIGNED_FLOW_ID))
    return 'sent'
  } catch (err) {
    console.error('Botcake technician-assigned send failed:', err instanceof Error ? err.message : err)
    await admin.from('botcake_repair_links').update({ notified_at: null }).eq('repair_id', job.id)
    return 'failed'
  }
}

// The message the "technician assigned" flow shows: the latest job of this
// Messenger user that a technician accepted and we just told Botcake about.
export async function assignedMessage(admin: SupabaseClient, tenantId: string, psid: string) {
  const since = new Date(Date.now() - 60 * 60 * 1000).toISOString()
  const { data: link } = await admin
    .from('botcake_repair_links')
    .select('repair_id')
    .eq('tenant_id', tenantId)
    .eq('psid', psid)
    .gte('notified_at', since)
    .order('notified_at', { ascending: false })
    .limit(1)
    .maybeSingle()
  if (!link) return null
  const { data: job } = await admin
    .from('repair_records')
    .select('technician, technician_phone')
    .eq('id', link.repair_id)
    .maybeSingle()
  if (!job) return null
  const tech = String(job.technician || '').trim() || 'Usa sa among technician'
  const phone = String(job.technician_phone || '').trim()
  return `✅ Naay technician na na-assign sa imong report: ${tech}${phone ? ` (${phone})` : ''}. Moadto siya sa inyong balay sa dili madugay. Kung naa kay pangutana, tawag lang sa iyang number.`
}
