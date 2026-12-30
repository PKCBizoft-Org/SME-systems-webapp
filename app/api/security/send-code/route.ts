import { NextRequest, NextResponse } from 'next/server'
import { getCaller, isStaff, newCode, parsePurpose } from '@/lib/serverSecurity'
import { startEmailCode } from '@/lib/emailCodes'
import { sendCodeEmail, smtpConfigured } from '@/lib/mailer'

// Emails a 6-digit code to the signed-in staff member's own address.
export async function POST(request: NextRequest) {
  const caller = await getCaller(request)
  if (!caller) return NextResponse.json({ error: 'Your session is invalid or expired.' }, { status: 401 })

  const body = await request.json().catch(() => ({}))
  const purpose = parsePurpose(body.purpose)
  if (!purpose) return NextResponse.json({ error: 'Invalid request.' }, { status: 400 })

  if (!caller.user.email) return NextResponse.json({ error: 'This account has no email address.' }, { status: 400 })
  if (!(await isStaff(caller))) return NextResponse.json({ error: 'Not a staff account.' }, { status: 403 })

  if (!smtpConfigured()) {
    return NextResponse.json(
      { error: 'Email is not set up on the server yet. Add the SMTP_* settings to the environment.' },
      { status: 500 },
    )
  }

  const code = newCode()
  const issued = await startEmailCode(caller.admin, caller.user.id, purpose, code)
  if (!issued.ok) return NextResponse.json({ error: issued.error }, { status: issued.status })

  try {
    await sendCodeEmail(caller.user.email, code, purpose, issued.again)
  } catch (err) {
    console.error('Send code email failed:', err)
    return NextResponse.json({ error: 'The code could not be emailed right now. Please try again in a few minutes.' }, { status: 502 })
  }

  return NextResponse.json({ ok: true })
}
