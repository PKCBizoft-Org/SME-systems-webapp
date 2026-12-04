import type { SupabaseClient } from '@supabase/supabase-js'
import { sendMail } from '@/lib/notifyEmail'
import { smtpConfigured } from '@/lib/mailer'

// A new connection inquiry from Messenger: email the business's admin and accounting
// staff (not technicians or collectors) so someone schedules the survey.
export async function emailNewLead(
  admin: SupabaseClient,
  tenantId: string,
  lead: { name: string | null; mobile: string | null; address: string; outsideCoverage: boolean },
): Promise<number> {
  if (!smtpConfigured()) return 0
  const { data: staff } = await admin
    .from('tenant_users')
    .select('user_id, role')
    .eq('tenant_id', tenantId)
    .not('user_id', 'is', null)
  const ids = [...new Set((staff || []).filter((s) => ['admin', 'accounting'].includes(String(s.role).toLowerCase())).map((s) => s.user_id as string))]
  const emails = new Set<string>()
  for (const id of ids) {
    const { data } = await admin.auth.admin.getUserById(id)
    if (data?.user?.email) emails.add(data.user.email)
  }
  if (!emails.size) return 0

  const { data: tenant } = await admin.from('tenants').select('name').eq('id', tenantId).maybeSingle()
  const biz = (tenant?.name || 'PKC NetLink').trim()
  const who = lead.name?.trim() || 'Someone'
  const link = 'https://bizoftph.com/accounting/messenger'
  const esc = (v: string) => v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  const coverageNote = lead.outsideCoverage ? 'The address may be outside your coverage list. Please check.' : ''
  const text = [
    `New connection inquiry from Messenger (${biz})`,
    `Name: ${who}`,
    `Mobile: ${lead.mobile || 'not given'}`,
    `Installation address: ${lead.address}`,
    coverageNote,
    `Assign a technician and survey date: ${link} (New connection leads)`,
  ].filter(Boolean).join('\n')
  const html = `<div style="font-family:Segoe UI,Arial,sans-serif;max-width:520px;background:#07131b;color:#eaf7ff;padding:22px;border-radius:12px">
  <div style="font-size:12px;letter-spacing:2px;color:#22d3ee;font-weight:700">NEW CONNECTION INQUIRY</div>
  <h2 style="margin:8px 0 14px;font-size:20px">${esc(who)} wants ${esc(biz)} internet</h2>
  <p style="margin:4px 0"><b>Mobile:</b> ${esc(lead.mobile || 'not given')}</p>
  <p style="margin:4px 0"><b>Installation address:</b> ${esc(lead.address)}</p>
  ${coverageNote ? `<p style="margin:10px 0;color:#fbbf24">${coverageNote}</p>` : ''}
  <p style="margin:18px 0 6px"><a href="${link}" style="background:#22d3ee;color:#04202b;padding:10px 16px;border-radius:8px;text-decoration:none;font-weight:700">Assign a survey</a></p>
  <p style="font-size:12px;color:#8fa8b8;margin-top:14px">Accounting → Messenger → New connection leads. Sent by PKC BIZOFT.</p>
</div>`
  await sendMail({ to: [...emails].join(', '), subject: `New inquiry: ${who} · ${lead.address.slice(0, 60)}`, text, html })
  return emails.size
}
