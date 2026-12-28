import { NextRequest, NextResponse } from 'next/server'
import { getCaller, hashCode, newCode } from '@/lib/serverSecurity'
import { normalizePhilippineMobile, sendSms, smsConfigured } from '@/lib/sms'
import { pickClaimTargets } from '@/lib/claimMatch'

// An existing client (added by staff, no app login yet) links their real account to the
// app login they just made. Step "start": find the record with that mobile number in the
// same business and text a code to it. Step "verify": check the code, then move the login
// onto the real record (claim_client_lines). The SMS proves they own the number.
// A customer with several lines (records) on that number gets all of them at once.
const CODE_TTL_MIN = 10
const MAX_ATTEMPTS = 5
const MAX_SENDS_PER_HOUR = 3

const digits = (value: string | null | undefined) => normalizePhilippineMobile(String(value || ''))

export async function POST(request: NextRequest) {
  const caller = await getCaller(request)
  if (!caller) return NextResponse.json({ error: 'Please sign in again.' }, { status: 401 })
  const { admin, user } = caller
  const body = await request.json().catch(() => ({}))
  const step = body.step === 'verify' ? 'verify' : 'start'

  const { data: myLines } = await admin
    .from('clients')
    .select('id, tenant_id, installation_status')
    .eq('user_id', user.id)
  const mine = myLines?.[0] ?? null
  if ((myLines || []).some((l) => String(l.installation_status || 'pending').toLowerCase() !== 'pending')) {
    return NextResponse.json({ error: 'Your app account is already linked to a connection.' }, { status: 409 })
  }

  if (step === 'start') {
    const mobile = digits(typeof body.mobile === 'string' ? body.mobile : '')
    if (!/^639\d{9}$/.test(mobile)) {
      return NextResponse.json({ error: 'Enter the mobile number on your account, like 09123456789.' }, { status: 400 })
    }
    if (!smsConfigured()) return NextResponse.json({ error: 'Text messages are not set up yet. Please ask our staff to link your account.' }, { status: 503 })

    const { data: prior } = await admin
      .from('client_claim_codes')
      .select('sends, first_sent_at, last_sent_at')
      .eq('user_id', user.id)
      .maybeSingle()
    const hourAgo = Date.now() - 60 * 60 * 1000
    const windowOpen = prior && new Date(prior.first_sent_at).getTime() > hourAgo
    if (prior && windowOpen && prior.sends >= MAX_SENDS_PER_HOUR) {
      return NextResponse.json({ error: 'Too many codes sent. Please try again in an hour.' }, { status: 429 })
    }
    if (prior && Date.now() - new Date(prior.last_sent_at).getTime() < 45_000) {
      return NextResponse.json({ error: 'Please wait a minute before asking for another code.' }, { status: 429 })
    }

    let query = admin
      .from('clients')
      .select('id, tenant_id, mobile_number, customer_name, account_holder_id')
      .is('user_id', null)
      .limit(5000)
    if (mine?.tenant_id) query = query.eq('tenant_id', mine.tenant_id)
    const { data: candidates } = await query
    const pick = pickClaimTargets((candidates || []).filter((c) => digits(c.mobile_number) === mobile))
    if (!('ids' in pick)) {
      return NextResponse.json({
        ok: false,
        found: false,
        error: 'ask' in pick
          ? 'More than one account uses that number. Please ask our staff to link yours.'
          : 'We could not find an account with that number. Check the number, or ask our staff to link your account.',
      })
    }

    const code = newCode()
    const now = new Date().toISOString()
    const { error } = await admin.from('client_claim_codes').upsert({
      user_id: user.id,
      client_id: pick.ids[0],
      extra_client_ids: pick.ids.slice(1),
      code_hash: hashCode(user.id, code),
      expires_at: new Date(Date.now() + CODE_TTL_MIN * 60 * 1000).toISOString(),
      attempts: 0,
      sends: windowOpen ? prior!.sends + 1 : 1,
      first_sent_at: windowOpen ? prior!.first_sent_at : now,
      last_sent_at: now,
    })
    if (error) return NextResponse.json({ error: 'Could not start linking. Please try again.' }, { status: 500 })
    try {
      await sendSms(mobile, `Your code to link your account in the app is ${code}. It expires in ${CODE_TTL_MIN} minutes. Do not share it with anyone.`)
    } catch {
      return NextResponse.json({ error: 'The text message could not be sent. Please try again.' }, { status: 502 })
    }
    return NextResponse.json({ ok: true, found: true, last4: mobile.slice(-4), lines: pick.ids.length })
  }

  // verify
  const code = typeof body.code === 'string' ? body.code.replace(/\D/g, '') : ''
  if (code.length !== 6) return NextResponse.json({ error: 'Enter the 6-digit code.' }, { status: 400 })
  const { data: pending } = await admin
    .from('client_claim_codes')
    .select('client_id, extra_client_ids, code_hash, expires_at')
    .eq('user_id', user.id)
    .maybeSingle()
  if (!pending || new Date(pending.expires_at).getTime() < Date.now()) {
    return NextResponse.json({ error: 'That code has expired. Ask for a new one.' }, { status: 400 })
  }
  const { data: attempt } = await admin.rpc('client_claim_attempt', { p_uid: user.id })
  if (typeof attempt !== 'number' || attempt > MAX_ATTEMPTS) {
    await admin.from('client_claim_codes').delete().eq('user_id', user.id)
    return NextResponse.json({ error: 'Too many wrong codes. Ask for a new one.' }, { status: 429 })
  }
  if (hashCode(user.id, code) !== pending.code_hash) {
    return NextResponse.json({ error: 'That code is not right. Please check the text and try again.' }, { status: 400 })
  }
  const { data: linked, error } = await admin.rpc('claim_client_lines', {
    p_uid: user.id,
    p_targets: [pending.client_id, ...((pending.extra_client_ids as string[] | null) || [])],
  })
  if (error) {
    // Messages our own checks raise (P0001) are written for customers; anything else is a
    // database detail the customer should not see.
    const text = error.code === 'P0001' && error.message ? error.message : 'We could not link your account right now. Please try again, or ask our staff to link it for you.'
    if (error.code !== 'P0001') console.error('claim_client_lines failed', error.code, error.message)
    return NextResponse.json({ error: text }, { status: 400 })
  }
  return NextResponse.json({ ok: true, client: linked })
}
