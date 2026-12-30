import { NextRequest, NextResponse } from 'next/server'
import { getCaller, parsePurpose } from '@/lib/serverSecurity'
import { checkEmailCode } from '@/lib/emailCodes'

// Checks the emailed code and marks this session as email-verified.
export async function POST(request: NextRequest) {
  const caller = await getCaller(request)
  if (!caller) return NextResponse.json({ error: 'Your session is invalid or expired.' }, { status: 401 })
  if (!caller.sessionId) return NextResponse.json({ error: 'Unable to identify this session.' }, { status: 400 })

  const body = await request.json().catch(() => ({}))
  const purpose = parsePurpose(body.purpose)
  const code = typeof body.code === 'string' ? body.code.replace(/\s+/g, '') : ''
  if (!purpose || !/^\d{6}$/.test(code)) {
    return NextResponse.json({ error: 'Enter the 6-digit code from your email.' }, { status: 400 })
  }

  const check = await checkEmailCode(caller.admin, caller.user.id, purpose, code)
  if (!check.ok) return NextResponse.json({ error: check.error }, { status: check.status })

  // One use only.
  await caller.admin.from('staff_email_codes').delete().eq('user_id', caller.user.id).eq('purpose', purpose)

  const { error } = await caller.admin.from('staff_email_verified').upsert({
    session_id: caller.sessionId,
    user_id: caller.user.id,
    purpose,
    verified_at: new Date().toISOString(),
  })
  if (error) return NextResponse.json({ error: 'Unable to complete verification.' }, { status: 500 })

  return NextResponse.json({ ok: true })
}
