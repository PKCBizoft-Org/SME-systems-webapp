import { NextRequest, NextResponse } from 'next/server'
import { getCaller, isSessionVerified, requireFeature } from '@/lib/serverSecurity'

// Staff referral rewards (a staff member's code brought in a customer who got installed).
//   GET  -> rewards of the caller's businesses, unpaid first
//   POST { id, note } -> paid in cash; the database checks accounting/admin and not their own
const STAFF = ['admin', 'accounting']

async function authorize(request: NextRequest) {
  const caller = await getCaller(request)
  if (!caller) return { error: NextResponse.json({ error: 'Your session is invalid or expired.' }, { status: 401 }) }
  const planBlock = await requireFeature(caller, 'referrals')
  if (planBlock) return { error: planBlock }
  if (!(await isSessionVerified(caller))) {
    return { error: NextResponse.json({ error: 'Finish signing in (email code and secondary password) first.' }, { status: 403 }) }
  }
  const { data } = await caller.admin.from('tenant_users').select('tenant_id, role').eq('user_id', caller.user.id)
  const tenants = [...new Set((data || []).filter((r) => STAFF.includes(String(r.role))).map((r) => r.tenant_id as string))]
  if (tenants.length === 0) return { error: NextResponse.json({ error: 'Only admin or accounting can do this.' }, { status: 403 }) }
  return { caller, tenants }
}

export async function GET(request: NextRequest) {
  const auth = await authorize(request)
  if ('error' in auth) return auth.error
  const { caller, tenants } = auth

  const { data: rows, error } = await caller.admin
    .from('staff_referral_rewards')
    .select('id, tenant_id, staff_user_id, client_id, amount, status, eligible_at, paid_at, paid_by, note, payout_proof_path')
    .in('tenant_id', tenants)
    .order('status', { ascending: true })
    .order('eligible_at', { ascending: false })
    .limit(300)
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })

  const people = [...new Set((rows || []).flatMap((r) => [r.staff_user_id, r.paid_by]).filter(Boolean))] as string[]
  const clientIds = (rows || []).map((r) => r.client_id)
  const [{ data: profiles }, { data: clients }] = await Promise.all([
    people.length
      ? caller.admin.from('user_profiles').select('user_id, full_name, employee_number').in('user_id', people)
      : Promise.resolve({ data: [] }),
    clientIds.length ? caller.admin.from('clients').select('id, customer_name, account_id').in('id', clientIds) : Promise.resolve({ data: [] }),
  ])
  const who = new Map((profiles || []).map((p) => [p.user_id, [p.full_name, p.employee_number].filter(Boolean).join(' · ')]))
  const cust = new Map((clients || []).map((c) => [c.id, [c.customer_name, c.account_id].filter(Boolean).join(' · ')]))

  return NextResponse.json({
    rewards: (rows || []).map((r) => ({
      ...r,
      staff: who.get(r.staff_user_id) || 'Staff',
      customer: cust.get(r.client_id) || 'Customer',
      paid_by_name: r.paid_by ? who.get(r.paid_by) || 'Staff' : null,
    })),
  })
}

export async function POST(request: NextRequest) {
  const auth = await authorize(request)
  if ('error' in auth) return auth.error
  const { caller } = auth
  const body = await request.json().catch(() => ({}))
  const id = typeof body.id === 'string' ? body.id : ''
  const note = typeof body.note === 'string' ? body.note.trim().slice(0, 300) : ''
  const proofPath = typeof body.proofPath === 'string' ? body.proofPath.trim().slice(0, 300) : ''
  if (!id) return NextResponse.json({ error: 'Missing reward.' }, { status: 400 })
  if (!proofPath) return NextResponse.json({ error: 'Take a photo of the cash payout as proof before marking it paid.' }, { status: 400 })
  const { error } = await caller.admin.rpc('staff_referral_mark_paid_as', { p_id: id, p_actor: caller.user.id, p_note: note || null, p_proof_path: proofPath })
  if (error) return NextResponse.json({ error: error.message }, { status: 400 })
  return NextResponse.json({ ok: true })
}
