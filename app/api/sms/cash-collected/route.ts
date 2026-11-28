import { NextRequest, NextResponse } from 'next/server'
import { adminClient } from '@/lib/serverSecurity'
import { billingSmsText, sendBillingSmsOnce, smsTargetForClient } from '@/lib/billingSms'

// Called by the database (collector_submit_cash) the moment a collector sends cash
// they took. Texts the customer who collected how much, with the business hotline,
// so a customer who did not pay can report it right away. Same shared secret as the
// job-accepted text (public.push_config). At most one text per payment.
export async function POST(request: NextRequest) {
  const admin = adminClient()
  if (!admin) return NextResponse.json({ error: 'Server configuration is missing.' }, { status: 500 })

  const provided = request.headers.get('x-push-secret') || ''
  const { data: config } = await admin.from('push_config').select('secret').limit(1).maybeSingle()
  if (!config?.secret || provided !== config.secret) {
    return NextResponse.json({ error: 'Not allowed.' }, { status: 401 })
  }

  const body = await request.json().catch(() => ({}))
  const submissionId = typeof body.submission_id === 'string' ? body.submission_id : ''
  if (!submissionId) return NextResponse.json({ error: 'A payment is required.' }, { status: 400 })

  const { data: sub } = await admin
    .from('payment_submissions')
    .select('id, client_id, billing_id, amount_claimed, collected_by')
    .eq('id', submissionId)
    .maybeSingle()
  if (!sub?.collected_by) return NextResponse.json({ ok: true, skipped: 'not a collected payment' })

  const target = await smsTargetForClient(admin, sub.client_id)
  if (!target) return NextResponse.json({ ok: true, skipped: 'no mobile number or texts are off' })

  const [{ data: bill }, { data: tenant }, { data: collector }] = await Promise.all([
    admin.from('billing').select('bill_id').eq('id', sub.billing_id).maybeSingle(),
    admin.from('tenants').select('hotline').eq('id', target.tenantId).maybeSingle(),
    admin.auth.admin.getUserById(sub.collected_by),
  ])
  const meta = (collector?.user?.user_metadata || {}) as { full_name?: string }

  const result = await sendBillingSmsOnce(admin, {
    refId: sub.id,
    kind: 'collected',
    tenantId: target.tenantId,
    clientId: sub.client_id,
    mobile: target.mobile,
    text: billingSmsText('collected', {
      business: target.business,
      name: target.name,
      amount: sub.amount_claimed,
      billRef: bill?.bill_id || null,
      collector: meta.full_name || null,
      hotline: tenant?.hotline || null,
    }),
  })
  return NextResponse.json({ ok: true, result })
}
