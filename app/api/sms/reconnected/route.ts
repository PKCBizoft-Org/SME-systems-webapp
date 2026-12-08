import { NextRequest, NextResponse } from 'next/server'
import { adminClient } from '@/lib/serverSecurity'
import { smtpConfigured } from '@/lib/mailer'
import { sendReconnectedEmail } from '@/lib/notifyEmail'
import { billingSmsText, sendBillingSmsOnce } from '@/lib/billingSms'
import { smsConfigured, type BillingSmsKind } from '@/lib/sms'

// Called by the database trigger when a client's service is restored from suspension or termination.
// Sends both the reconnection SMS (if SMS is enabled) and reconnection email (if email is on file).
export async function POST(request: NextRequest) {
  const admin = adminClient()
  if (!admin) return NextResponse.json({ error: 'Server configuration is missing.' }, { status: 500 })

  const provided = request.headers.get('x-push-secret') || ''
  const { data: config } = await admin.from('push_config').select('secret').limit(1).maybeSingle()
  if (!config?.secret || provided !== config.secret) {
    return NextResponse.json({ error: 'Not allowed.' }, { status: 401 })
  }

  const body = await request.json().catch(() => ({}))
  const clientId = typeof body.client_id === 'string' ? body.client_id : ''
  if (!clientId) return NextResponse.json({ error: 'A client is required.' }, { status: 400 })

  const { data: client } = await admin
    .from('clients')
    .select('id, tenant_id, customer_name, mobile_number, email, account_id')
    .eq('id', clientId)
    .maybeSingle()
  if (!client) return NextResponse.json({ ok: true, skipped: 'client not found' })

  const { data: tenant } = await admin
    .from('tenants')
    .select('name, sms_enabled')
    .eq('id', client.tenant_id)
    .maybeSingle()

  const todayPh = new Date(Date.now() + 8 * 3_600_000).toISOString().slice(0, 10)
  const mobile = (client.mobile_number || '').trim()
  let smsStatus: string = 'skipped'

  if (smsConfigured() && tenant?.sms_enabled && mobile) {
    smsStatus = await sendBillingSmsOnce(admin, {
      refId: client.id,
      kind: `reconnected_${todayPh}` as BillingSmsKind,
      tenantId: client.tenant_id,
      clientId: client.id,
      mobile,
      text: billingSmsText('reconnected', {
        business: tenant.name,
        name: client.customer_name,
        amount: 0,
      }),
    })
  }

  let emailed = false
  const email = (client.email || '').trim()
  if (smtpConfigured() && /[^\s@]+@[^\s@]+\.[^\s@]+/.test(email)) {
    try {
      await sendReconnectedEmail(email, {
        name: client.customer_name,
        accountId: client.account_id,
        business: tenant?.name,
      })
      emailed = true
    } catch (err) {
      console.error('Reconnection email failed:', err)
    }
  }

  return NextResponse.json({ ok: true, sms: smsStatus, emailed })
}
