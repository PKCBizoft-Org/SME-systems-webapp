import { NextRequest, NextResponse } from 'next/server'
import { adminClient } from '@/lib/serverSecurity'
import { smtpConfigured } from '@/lib/mailer'
import { findUserByEmail, issueSignupCode } from '@/lib/signupCodes'
import { LEAKED_PASSWORD_MESSAGE, isLeakedPassword } from '@/lib/pwnedPassword'

// Only these profile fields are accepted from the app.
const META_KEYS = [
  'full_name',
  'purok',
  'region_code',
  'province_code',
  'city_municipality_code',
  'barangay_code',
  'area',
  'referral_code',
  'business',
  'mobile_number',
  'birthday',
  'gender',
]

// Customer sign-up from the mobile app. The account is created UNCONFIRMED and
// Supabase sends no email; our own 6-digit code (sent from Gmail) confirms it.
export async function POST(request: NextRequest) {
  const admin = adminClient()
  if (!admin) return NextResponse.json({ error: 'Server configuration is missing.' }, { status: 500 })
  if (!smtpConfigured()) return NextResponse.json({ error: 'Email is not set up on the server yet.' }, { status: 500 })

  const body = await request.json().catch(() => ({}))
  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : ''
  const password = typeof body.password === 'string' ? body.password : ''

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return NextResponse.json({ error: 'Enter a valid email address.' }, { status: 400 })
  }
  if (password.length < 8) {
    return NextResponse.json({ error: 'Your password must be at least 8 characters.' }, { status: 400 })
  }
  if (await isLeakedPassword(password)) {
    return NextResponse.json({ error: LEAKED_PASSWORD_MESSAGE, leaked: true }, { status: 400 })
  }

  // First step of the sign-up: only the email and password. Someone who started before but never
  // entered the code (it came late, or not at all) gets a new one here, not "already registered".
  if (body.email_only === true) {
    const existing = await findUserByEmail(admin, email)
    if (existing?.email_confirmed_at) {
      return NextResponse.json({ error: 'This email already has an account. Please sign in instead.' }, { status: 409 })
    }
    const user_metadata = {
      registration_pending: true,
      ...(typeof body.business === 'string' ? { business: body.business.trim() } : {}),
      ...(typeof body.referral_code === 'string' ? { referral_code: body.referral_code.trim().toUpperCase() } : {}),
    }
    const { data, error } = existing
      ? await admin.auth.admin.updateUserById(existing.id, { password, user_metadata })
      : await admin.auth.admin.createUser({ email, password, email_confirm: false, user_metadata })
    if (error || !data.user) return NextResponse.json({ error: error?.message || 'Could not start registration.' }, { status: 400 })
    const issued = await issueSignupCode(admin, data.user.id, email)
    if (!issued.ok) return NextResponse.json({ error: issued.error }, { status: issued.status })
    return NextResponse.json({ ok: true, email })
  }

  const metadata: Record<string, unknown> = {}
  const incoming = body.metadata && typeof body.metadata === 'object' ? body.metadata : {}
  for (const key of META_KEYS) {
    if (incoming[key] !== undefined && incoming[key] !== null) metadata[key] = incoming[key]
  }

  // Proof that the customer agreed to the Terms and Privacy Policy; the time is set here, not by the phone.
  if (incoming.terms_accepted !== true) {
    return NextResponse.json({ error: 'Please accept the Terms and Conditions and the Privacy Policy to create an account.' }, { status: 400 })
  }
  metadata.terms_accepted_at = new Date().toISOString()
  metadata.terms_version = '2026-10-15'

  // The mobile number doubles as the GCash / online payment number.
  const rawMobile = typeof metadata.mobile_number === 'string' ? metadata.mobile_number.replace(/[\s-]/g, '') : ''
  if (!/^(\+63|0)9\d{9}$/.test(rawMobile)) {
    return NextResponse.json({ error: 'Enter a valid mobile number, like 09123456789.' }, { status: 400 })
  }
  metadata.mobile_number = rawMobile.startsWith('+63') ? `0${rawMobile.slice(3)}` : rawMobile

  let user = await findUserByEmail(admin, email)

  if (user?.email_confirmed_at) {
    return NextResponse.json({ error: 'An account with this email already exists. Please log in instead.' }, { status: 409 })
  }

  if (user) {
    // Started signing up before but never verified: take the newest details.
    const { error } = await admin.auth.admin.updateUserById(user.id, { password, user_metadata: metadata })
    if (error) return NextResponse.json({ error: 'Unable to update your sign-up details.' }, { status: 500 })
  } else {
    const { data, error } = await admin.auth.admin.createUser({
      email,
      password,
      email_confirm: false,
      user_metadata: metadata,
    })
    if (error || !data.user) {
      return NextResponse.json({ error: error?.message || 'The account could not be created.' }, { status: 400 })
    }
    user = data.user
  }

  // Make sure the number is saved even if the sign-up trigger ignored it.
  await admin.from('user_profiles').update({ mobile_number: metadata.mobile_number }).eq('user_id', user.id)
  await admin.from('clients').update({ mobile_number: metadata.mobile_number }).eq('user_id', user.id)

  const issued = await issueSignupCode(admin, user.id, email)
  if (!issued.ok) return NextResponse.json({ error: issued.error }, { status: issued.status })

  return NextResponse.json({ ok: true, email })
}
