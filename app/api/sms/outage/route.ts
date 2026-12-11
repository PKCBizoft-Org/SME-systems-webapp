import { NextRequest, NextResponse } from 'next/server'
import { adminClient } from '@/lib/serverSecurity'
import { sendBulkSms, smsConfigured } from '@/lib/sms'
import { tenantHasFeature } from '@/lib/serverSecurity'

// Called by the database when an outage is posted or marked fixed. Texts every
// active customer in those areas (app or no app) once per outage and event.
// Same shared secret as the other database-triggered texts.
const MAX_RECIPIENTS = Number(process.env.SMS_MAX_ADVISORY || 2000)

export async function POST(request: NextRequest) {
  const admin = adminClient()
  if (!admin) return NextResponse.json({ error: 'Server configuration is missing.' }, { status: 500 })

  const provided = request.headers.get('x-push-secret') || ''
  const { data: config } = await admin.from('push_config').select('secret').limit(1).maybeSingle()
  if (!config?.secret || provided !== config.secret) {
    return NextResponse.json({ error: 'Not allowed.' }, { status: 401 })
  }
  if (!smsConfigured()) return NextResponse.json({ ok: true, skipped: 'sms not configured' })

  const body = await request.json().catch(() => ({}))
  const outageId = typeof body.outage_id === 'string' ? body.outage_id : ''
  const event = body.event === 'resolved' ? 'resolved' : 'new'
  if (!outageId) return NextResponse.json({ error: 'An outage is required.' }, { status: 400 })

  const { data: outage } = await admin
    .from('outages')
    .select('id, tenant_id, title, message, areas, ends_at')
    .eq('id', outageId)
    .maybeSingle()
  if (!outage) return NextResponse.json({ ok: true, skipped: 'outage not found' })

  const { data: tenant } = await admin.from('tenants').select('name, sms_enabled').eq('id', outage.tenant_id).maybeSingle()
  if (!tenant?.sms_enabled) return NextResponse.json({ ok: true, skipped: 'texts are off for this business' })
  if (!(await tenantHasFeature(outage.tenant_id, 'sms', admin))) return NextResponse.json({ ok: true, skipped: 'sms_not_in_plan' })

  const { data: audience, error } = await admin.rpc('outage_sms_audience', { p_outage: outageId })
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  const mobiles = ((audience || []) as { mobile: string }[]).map((r) => r.mobile).slice(0, MAX_RECIPIENTS)
  if (mobiles.length === 0) return NextResponse.json({ ok: true, skipped: 'nobody to text' })

  // Claim it first, so a retry never texts the whole area twice.
  const kind = event === 'resolved' ? 'outage_resolved' : 'outage_new'
  const { data: claimed } = await admin
    .from('sms_sent')
    .upsert({ ref_id: outageId, kind, tenant_id: outage.tenant_id, mobile: `${mobiles.length} customers` }, { onConflict: 'ref_id,kind', ignoreDuplicates: true })
    .select('ref_id')
  if (!claimed || claimed.length === 0) return NextResponse.json({ ok: true, skipped: 'already sent' })

  const biz = (tenant.name || 'PKC NetLink').trim()
  const until = outage.ends_at
    ? ` Expected back by ${new Date(outage.ends_at).toLocaleString('en-US', { timeZone: 'Asia/Manila', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}.`
    : ''
  // Kept short (about 2 texts at most): the full details are in the app.
  const detail = String(outage.message || '').replace(/\s+/g, ' ').trim().slice(0, 180)
  const text =
    event === 'resolved'
      ? `${biz}: Service is back to normal in your area (${String(outage.title || 'outage').slice(0, 60)}). Thank you for your patience! If you still have no internet, restart your modem.`
      : `${biz} advisory: ${String(outage.title || 'Service interruption').slice(0, 60)}. ${detail}${until}`

  try {
    const queued = await sendBulkSms(mobiles, text)
    await admin.from('sms_sent').update({ status: 'sent', sent_at: new Date().toISOString(), mobile: `${queued} customers` }).eq('ref_id', outageId).eq('kind', kind)
    return NextResponse.json({ ok: true, queued })
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    await admin.from('sms_sent').delete().eq('ref_id', outageId).eq('kind', kind)
    console.error('Outage SMS failed:', message)
    return NextResponse.json({ error: message }, { status: 502 })
  }
}
