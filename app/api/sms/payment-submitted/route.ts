import { NextRequest, NextResponse } from 'next/server'
import { adminClient } from '@/lib/serverSecurity'
import { billingSmsText, sendBillingSmsOnce, smsTargetForClient } from '@/lib/billingSms'

// Called by the database when a customer sends a payment proof from the app.
// Texts them that it arrived and is being checked. A payment split over several
// bills (one receipt) gets one text for the whole amount. Same shared secret as
// the other database-triggered texts.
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
    .select('id, group_id, client_id, billing_id, amount_claimed, collected_by, status')
    .eq('id', submissionId)
    .maybeSingle()
  if (!sub || sub.collected_by || sub.status !== 'Pending') return NextResponse.json({ ok: true, skipped: 'nothing to text' })

  const target = await smsTargetForClient(admin, sub.client_id)
  if (!target) return NextResponse.json({ ok: true, skipped: 'no mobile number or texts are off' })

  // All parts of one receipt share the group id: one text with the total.
  let amount = Number(sub.amount_claimed || 0)
  let billRef: string | null = null
  if (sub.group_id) {
    const { data: parts } = await admin.from('payment_submissions').select('amount_claimed').eq('group_id', sub.group_id)
    amount = (parts || []).reduce((sum, p) => sum + Number(p.amount_claimed || 0), 0)
  } else if (sub.billing_id) {
    const { data: bill } = await admin.from('billing').select('bill_id, bill_type').eq('id', sub.billing_id).maybeSingle()
    billRef = bill?.bill_id || null
  }

  const result = await sendBillingSmsOnce(admin, {
    refId: sub.group_id || sub.id,
    kind: 'submitted',
    tenantId: target.tenantId,
    clientId: sub.client_id,
    mobile: target.mobile,
    text: billingSmsText('submitted', { business: target.business, name: target.name, amount, billRef }),
  })
  return NextResponse.json({ ok: true, result })
}
