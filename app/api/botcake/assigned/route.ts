import { after, NextRequest, NextResponse } from 'next/server'
import { adminClient } from '@/lib/serverSecurity'
import { assignedMessage, botcakeSecretOk, botcakeTenantId, replyFlowConfigured, sendReplyFlowSoon } from '@/lib/botcake'

// Called by the JSON API step of Botcake's "Technician assigned" flow, which
// Bizoft starts when a technician accepts a job reported in Messenger.
// Body: { psid }. Answers { reply } for the flow to show.
export async function POST(request: NextRequest) {
  if (!botcakeSecretOk(request.headers.get('x-bizoft-secret'))) {
    return NextResponse.json({ error: 'Not allowed.' }, { status: 401 })
  }
  const admin = adminClient()
  const tenantId = botcakeTenantId()
  if (!admin || !tenantId) return NextResponse.json({ error: 'Server configuration is missing.' }, { status: 500 })
  const body = await request.json().catch(() => ({}))
  const psid = typeof body.psid === 'string' || typeof body.psid === 'number' ? String(body.psid).trim() : ''
  if (!/^[\w-]{5,64}$/.test(psid)) return NextResponse.json({ error: 'A Messenger id is required.' }, { status: 400 })
  const reply = await assignedMessage(admin, tenantId, psid)

  // The assigned flow only saves this answer; the reply flow shows it.
  if (reply && replyFlowConfigured()) after(() => sendReplyFlowSoon(psid))

  return NextResponse.json({ reply: reply || '✅ Naay technician na nag-accept sa imong report. Moadto siya sa dili madugay.' })
}
