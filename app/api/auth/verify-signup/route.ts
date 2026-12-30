import { NextRequest, NextResponse } from 'next/server'
import { adminClient } from '@/lib/serverSecurity'
import { checkEmailCode } from '@/lib/emailCodes'
import { findUserByEmail } from '@/lib/signupCodes'

// Checks the emailed sign-up code and confirms the account so it can log in.
export async function POST(request: NextRequest) {
  const admin = adminClient()
  if (!admin) return NextResponse.json({ error: 'Server configuration is missing.' }, { status: 500 })

  const body = await request.json().catch(() => ({}))
  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : ''
  const code = typeof body.code === 'string' ? body.code.replace(/\s+/g, '') : ''
  if (!email || !/^\d{6}$/.test(code)) {
    return NextResponse.json({ error: 'Enter the 6-digit code from your email.' }, { status: 400 })
  }

  const user = await findUserByEmail(admin, email)
  if (!user) return NextResponse.json({ error: 'That code is wrong or has expired.' }, { status: 400 })
  if (user.email_confirmed_at) return NextResponse.json({ ok: true })

  const check = await checkEmailCode(admin, user.id, null, code)
  if (!check.ok) return NextResponse.json({ error: check.error }, { status: check.status })

  const { error } = await admin.auth.admin.updateUserById(user.id, { email_confirm: true })
  if (error) return NextResponse.json({ error: 'Unable to verify the account.' }, { status: 500 })

  await admin.from('signup_codes').delete().eq('user_id', user.id)
  return NextResponse.json({ ok: true })
}
