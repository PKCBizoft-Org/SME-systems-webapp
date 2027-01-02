import { after, NextRequest, NextResponse } from 'next/server'
import { adminClient } from '@/lib/serverSecurity'
import { assignedMessage, botcakeSecretOk, botcakeSendConfigured, botcakeTenantId, sendBotcakeFlow } from '@/lib/botcake'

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

  // A flow that Bizoft starts shows the custom field as it was when the flow
  // began, so the text saved from this answer is not shown by the same run.
  // The assigned flow therefore only saves it, and once it is saved Bizoft
  // starts a second flow that just shows {{bizoft_reply}}.
  const replyFlowId = Number(process.env.BOTCAKE_REPLY_FLOW_ID)
  if (reply && replyFlowId && botcakeSendConfigured()) {
    after(async () => {
      await new Promise((resolve) => setTimeout(resolve, 4000))
      try {
        await sendBotcakeFlow(psid, replyFlowId)
      } catch (err) {
        console.error('Botcake reply flow send failed:', err instanceof Error ? err.message : err)
      }
    })
  }

  return NextResponse.json({ reply: reply || '✅ Naay technician na nag-accept sa imong report. Moadto siya sa dili madugay.' })
}
