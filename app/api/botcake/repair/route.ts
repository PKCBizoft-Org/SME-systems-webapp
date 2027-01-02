import { after, NextRequest, NextResponse } from 'next/server'
import { adminClient } from '@/lib/serverSecurity'
import { botcakeSecretOk, botcakeTenantId, replyFlowConfigured, reportRepair, sendReplyFlowSoon } from '@/lib/botcake'

// Called by Botcake's "JSON API" step when a customer reports a problem in
// Messenger. Body: { psid, mobile, problem }. Answers { reply } for Botcake to show.
// Only Botcake knows the secret, so nobody else can file jobs through here.
export async function POST(request: NextRequest) {
  if (!botcakeSecretOk(request.headers.get('x-bizoft-secret'))) {
    return NextResponse.json({ error: 'Not allowed.' }, { status: 401 })
  }
  const admin = adminClient()
  const tenantId = botcakeTenantId()
  if (!admin || !tenantId) return NextResponse.json({ error: 'Server configuration is missing.' }, { status: 500 })

  const body = await request.json().catch(() => ({}))
  const psid = typeof body.psid === 'string' || typeof body.psid === 'number' ? String(body.psid).trim() : ''
  const mobile = typeof body.mobile === 'string' || typeof body.mobile === 'number' ? String(body.mobile) : ''
  const problem = typeof body.problem === 'string' ? body.problem : ''
  if (!/^[\w-]{5,64}$/.test(psid)) return NextResponse.json({ error: 'A Messenger id is required.' }, { status: 400 })

  const { data: tenant } = await admin.from('tenants').select('hotline, support_contacts').eq('id', tenantId).maybeSingle()
  const techLine = String(tenant?.support_contacts || '').split('\n').find((l) => /technician/i.test(l)) || ''
  const techPhone = techLine.split(':').slice(1).join(':').trim() || String(tenant?.hotline || '')

  // The repair flow only saves the answer; the reply flow shows it.
  if (replyFlowConfigured()) after(() => sendReplyFlowSoon(psid))

  try {
    const result = await reportRepair(admin, { tenantId, psid, mobile, problem, techPhone })
    // The outcome stays server-side: the answer must not reveal whether the number is a customer.
    return NextResponse.json({ reply: result.reply })
  } catch (error) {
    console.error('Botcake repair report failed:', error)
    return NextResponse.json({
      reply: `Pasensya, naay problema sa among system karon. Palihog tawag sa Technician: ${techPhone}.`,
    })
  }
}
