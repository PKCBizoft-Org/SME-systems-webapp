import type { SupabaseClient } from '@supabase/supabase-js'
import { billingSmsText, sendSms, smsConfigured, type BillingSmsKind } from '@/lib/sms'
import { tenantHasFeature } from '@/lib/serverSecurity'

// Sends one billing text at most once per (refId, kind): the row in sms_sent is
// claimed first, so a retry or a second cron run can never text the customer twice.
// A failed send removes the claim, so the next daily run tries again while the
// text is still relevant. Never throws: billing must not fail because of SMS.
export async function sendBillingSmsOnce(
  admin: SupabaseClient,
  row: { refId: string; kind: BillingSmsKind; tenantId?: string | null; clientId?: string | null; mobile: string; text: string },
): Promise<'sent' | 'skipped' | 'failed'> {
  if (!smsConfigured()) return 'skipped'
  // No texts when the business's plan has no SMS.
  if (row.tenantId && !(await tenantHasFeature(row.tenantId, 'sms', admin))) return 'skipped'

  const { data: claimed, error: claimError } = await admin
    .from('sms_sent')
    .upsert(
      { ref_id: row.refId, kind: row.kind, tenant_id: row.tenantId ?? null, client_id: row.clientId ?? null, mobile: row.mobile },
      { onConflict: 'ref_id,kind', ignoreDuplicates: true },
    )
    .select('ref_id')
  if (claimError) {
    console.error('SMS claim failed:', claimError.message)
    return 'failed'
  }
  if (!claimed || claimed.length === 0) return 'skipped' // already sent (or being sent)

  try {
    const number = await sendSms(row.mobile, row.text)
    await admin
      .from('sms_sent')
      .update({ status: 'sent', mobile: number, sent_at: new Date().toISOString() })
      .eq('ref_id', row.refId)
      .eq('kind', row.kind)
    return 'sent'
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    console.error(`Billing SMS (${row.kind}) failed:`, message)
    // Invalid numbers stay recorded as failed (retrying would not help); others retry tomorrow.
    if (/valid philippine mobile/i.test(message)) {
      await admin.from('sms_sent').update({ status: 'failed', error: message.slice(0, 300) }).eq('ref_id', row.refId).eq('kind', row.kind)
    } else {
      await admin.from('sms_sent').delete().eq('ref_id', row.refId).eq('kind', row.kind)
    }
    return 'failed'
  }
}

// The customer's mobile, and whether their business sends texts. Null when no text should go out.
export async function smsTargetForClient(admin: SupabaseClient, clientId: string) {
  const { data } = await admin
    .from('clients')
    .select('id, tenant_id, customer_name, mobile_number')
    .eq('id', clientId)
    .maybeSingle()
  const mobile = (data?.mobile_number || '').trim()
  if (!data || !mobile) return null
  const { data: tenant } = await admin.from('tenants').select('name, sms_enabled').eq('id', data.tenant_id).maybeSingle()
  if (!tenant?.sms_enabled) return null
  if (!(await tenantHasFeature(data.tenant_id, 'sms', admin))) return null
  return { tenantId: data.tenant_id as string, name: data.customer_name as string | null, business: tenant.name || null, mobile }
}

// Texts one customer about a bill or payment, once per (refId, kind). Looks up their
// number and business; does nothing when they have none or texts are off. Never throws.
export async function textCustomer(
  admin: SupabaseClient,
  row: { refId: string; kind: BillingSmsKind; clientId: string } & Omit<Parameters<typeof billingSmsText>[1], 'business' | 'name'>,
): Promise<'sent' | 'skipped' | 'failed'> {
  try {
    const target = await smsTargetForClient(admin, row.clientId)
    if (!target) return 'skipped'
    const { refId, kind, clientId, ...fields } = row
    return await sendBillingSmsOnce(admin, {
      refId,
      kind,
      tenantId: target.tenantId,
      clientId,
      mobile: target.mobile,
      text: billingSmsText(kind, { ...fields, business: target.business, name: target.name }),
    })
  } catch (err) {
    console.error(`Customer SMS (${row.kind}) failed:`, err)
    return 'failed'
  }
}

export { billingSmsText }
