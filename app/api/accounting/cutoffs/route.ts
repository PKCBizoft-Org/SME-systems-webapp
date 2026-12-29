import { NextRequest, NextResponse } from 'next/server'
import { getCaller, isSessionVerified } from '@/lib/serverSecurity'

// Pause or restart the automatic cut-off of unpaid customers.
//   GET                       -> the caller's businesses: paused until when, and how many customers the next run cuts off
//   POST { tenantId, resume } -> resume = the date (YYYY-MM-DD) cut-offs start again, or null to start them now
// The database checks the role (accounting can look, only an admin can change) and keeps a log entry.
async function authorize(request: NextRequest) {
  const caller = await getCaller(request)
  if (!caller) return { error: NextResponse.json({ error: 'Your session is invalid or expired.' }, { status: 401 }) }
  if (!(await isSessionVerified(caller))) {
    return { error: NextResponse.json({ error: 'Finish signing in (email code and secondary password) first.' }, { status: 403 }) }
  }
  return { caller }
}

export async function GET(request: NextRequest) {
  const auth = await authorize(request)
  if ('error' in auth) return auth.error
  const { data, error } = await auth.caller.admin.rpc('cutoff_status_as', { p_actor: auth.caller.user.id })
  if (error) return NextResponse.json({ error: 'Could not check the automatic cut-off.' }, { status: 500 })
  return NextResponse.json({ businesses: data ?? [] })
}

export async function POST(request: NextRequest) {
  const auth = await authorize(request)
  if ('error' in auth) return auth.error
  const body = await request.json().catch(() => ({}))
  const tenantId = typeof body.tenantId === 'string' ? body.tenantId : ''
  // Only an explicit null restarts cut-offs, so a broken request can never do it.
  const resume = body.resume === null ? null : typeof body.resume === 'string' ? body.resume : undefined
  if (!tenantId || resume === undefined || (resume !== null && !/^\d{4}-\d{2}-\d{2}$/.test(resume))) {
    return NextResponse.json({ error: 'Choose the date cut-offs start again.' }, { status: 400 })
  }
  const { error } = await auth.caller.admin.rpc('set_cutoff_pause_as', {
    p_actor: auth.caller.user.id,
    p_tenant: tenantId,
    p_resume: resume,
  })
  if (error) {
    return NextResponse.json({ error: error.message }, { status: error.code === '42501' ? 403 : 400 })
  }
  return NextResponse.json({ ok: true })
}
