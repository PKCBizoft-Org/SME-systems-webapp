import type { SupabaseClient } from '@supabase/supabase-js'
import { feeText, firstName, say, type Lang } from './brain'
import { sendUpdate } from './graph'
import { sendSms, smsConfigured } from '@/lib/sms'

// Tells a Messenger lead what happened with their new-connection request:
// survey scheduled, can / can't install, installed. Messenger first (with the
// ACCOUNT_UPDATE tag when the chat is older than a day); SMS if Meta refuses.
export type LeadUpdate = 'survey' | 'can_install' | 'not_covered' | 'installed'

const KEY: Record<LeadUpdate, string> = {
  survey: 'updSurvey',
  can_install: 'updCanInstall',
  not_covered: 'updNotCovered',
  installed: 'updInstalled',
}

export async function notifyLead(admin: SupabaseClient, leadId: string, kind: LeadUpdate): Promise<'messenger' | 'sms' | 'failed'> {
  const { data: lead } = await admin
    .from('messenger_leads')
    .select('id, tenant_id, psid, full_name, mobile, lang, survey_date, survey_note, technician_user_id')
    .eq('id', leadId)
    .maybeSingle()
  if (!lead) return 'failed'

  const [{ data: tenant }, { data: thread }, { data: tech }] = await Promise.all([
    admin.from('tenants').select('name, install_fee, install_fee_regular').eq('id', lead.tenant_id).maybeSingle(),
    admin.from('messenger_threads').select('last_customer_at').eq('psid', lead.psid).maybeSingle(),
    lead.technician_user_id
      ? admin.from('user_profiles').select('full_name').eq('user_id', lead.technician_user_id).maybeSingle()
      : Promise.resolve({ data: null }),
  ])
  const lang: Lang = lead.lang === 'en' ? 'en' : 'ceb'
  const biz = (tenant?.name || 'PKC NetLink').trim()
  const when = lead.survey_date
    ? (lang === 'ceb' ? ' sa ' : ' for ') +
      new Date(`${lead.survey_date}T00:00:00+08:00`).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'Asia/Manila' })
    : ''
  const techName = tech?.full_name ? ` (${firstName(String(tech.full_name))})` : ''
  const note = lead.survey_note ? ` (${String(lead.survey_note).slice(0, 120)})` : ''
  const fee = kind === 'can_install'
    ? feeText(lang, tenant?.install_fee != null ? Number(tenant.install_fee) : null, tenant?.install_fee_regular != null ? Number(tenant.install_fee_regular) : null)
    : ''
  const text = say(KEY[kind], lang, { name: lead.full_name, biz, when, tech: techName, note, fee })

  let via: 'messenger' | 'sms' | 'failed' = 'failed'
  try {
    await sendUpdate(lead.psid, text, thread?.last_customer_at || null)
    via = 'messenger'
  } catch (err) {
    console.error('Lead update on Messenger failed:', err instanceof Error ? err.message : err)
    if (lead.mobile && smsConfigured()) {
      try {
        await sendSms(lead.mobile, `${biz}: ${text}`.slice(0, 450))
        via = 'sms'
      } catch (smsErr) {
        console.error('Lead update SMS failed:', smsErr instanceof Error ? smsErr.message : smsErr)
      }
    }
  }
  await admin.from('messenger_leads').update({ customer_notified: `${kind}:${via}` }).eq('id', lead.id)
  return via
}
