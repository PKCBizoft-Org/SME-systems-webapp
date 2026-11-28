import { NextRequest, NextResponse } from 'next/server'
import { getCaller, isSessionVerified } from '@/lib/serverSecurity'

// Accounting approves or declines a customer's plan change (upgrade or downgrade).
// An approved change starts at the next billing; the database decides the date and
// checks the caller is accounting/admin of that customer's business.
export async function POST(request: NextRequest) {
  const caller = await getCaller(request)
  if (!caller) return NextResponse.json({ error: 'Your session is invalid or expired.' }, { status: 401 })
  if (!(await isSessionVerified(caller))) {
    return NextResponse.json({ error: 'Finish signing in (email code and secondary password) first.' }, { status: 403 })
  }

  const body = await request.json().catch(() => ({}))
  const requestId = typeof body.requestId === 'string' ? body.requestId : ''
  const approve = body.approve === true
  const note = typeof body.note === 'string' ? body.note.trim().slice(0, 300) : ''
  if (!requestId) return NextResponse.json({ error: 'Missing request.' }, { status: 400 })
  if (!approve && !note) return NextResponse.json({ error: 'Tell the customer why the plan change is declined.' }, { status: 400 })

  const { data, error } = await caller.admin.rpc('review_plan_change_as', {
    p_request_id: requestId,
    p_actor: caller.user.id,
    p_approve: approve,
    p_note: note || null,
  })
  if (error) return NextResponse.json({ error: error.message }, { status: 400 })

  return NextResponse.json({ ok: true, result: data })
}
