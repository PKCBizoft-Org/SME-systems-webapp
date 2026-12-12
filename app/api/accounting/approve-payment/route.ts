import { NextRequest, NextResponse } from 'next/server'
import { getCaller, hasTenantRole, isSessionVerified } from '@/lib/serverSecurity'

// Collected cash, step 1 of 2 (PKC 2026-12-12): accounting approves the details.
// The bill is NOT paid yet; "Verify payment" unlocks after the collector remits the cash.
export async function POST(request: NextRequest) {
  const caller = await getCaller(request)
  if (!caller) return NextResponse.json({ error: 'Your session is invalid or expired.' }, { status: 401 })
  if (!(await isSessionVerified(caller))) {
    return NextResponse.json({ error: 'Finish signing in (email code and secondary password) first.' }, { status: 403 })
  }

  const body = await request.json().catch(() => ({}))
  const submissionId = typeof body.submissionId === 'string' ? body.submissionId : ''
  if (!submissionId) return NextResponse.json({ error: 'Missing payment.' }, { status: 400 })

  const { data: sub } = await caller.admin
    .from('payment_submissions')
    .select('id, tenant_id')
    .eq('id', submissionId)
    .maybeSingle()
  if (!sub) return NextResponse.json({ error: 'Payment submission not found.' }, { status: 404 })
  if (!(await hasTenantRole(caller, sub.tenant_id, ['admin', 'accounting']))) {
    return NextResponse.json({ error: 'Only accounting or admin staff can approve payments.' }, { status: 403 })
  }

  const { data, error } = await caller.admin.rpc('approve_collected_payment_as', {
    p_submission_id: submissionId,
    p_actor: caller.user.id,
  })
  if (error) return NextResponse.json({ error: error.message }, { status: 400 })
  return NextResponse.json({ ok: true, result: data })
}
