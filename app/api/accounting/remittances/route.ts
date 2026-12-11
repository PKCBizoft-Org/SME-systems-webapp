import { NextRequest, NextResponse } from 'next/server'
import { getCaller, isSessionVerified, requireFeature } from '@/lib/serverSecurity'

// Collector remittances (cash handed in to Accounting).
//   GET  -> remittances of the caller's businesses (waiting first, then the last 30 days)
//   POST { id, received, note } -> mark it received (full) or short; the database checks
//        the caller is accounting/admin of that business and not the collector.
const STAFF = ['admin', 'accounting']

async function authorize(request: NextRequest) {
  const caller = await getCaller(request)
  if (!caller) return { error: NextResponse.json({ error: 'Your session is invalid or expired.' }, { status: 401 }) }
  const planBlock = await requireFeature(caller, 'collectors')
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
  const since = new Date(Date.now() - 30 * 24 * 3600_000).toISOString()

  const { data: rows, error } = await caller.admin
    .from('collector_remittances')
    .select('id, collector_id, amount, payments, status, received_amount, note, received_by, received_at, created_at')
    .in('tenant_id', tenants)
    .or(`status.eq.submitted,created_at.gte.${since}`)
    .order('created_at', { ascending: false })
    .limit(300)
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })

  const people = [...new Set((rows || []).flatMap((r) => [r.collector_id, r.received_by]).filter(Boolean))] as string[]
  const { data: profiles } = people.length
    ? await caller.admin.from('user_profiles').select('user_id, full_name, employee_number').in('user_id', people)
    : { data: [] }
  const label = new Map((profiles || []).map((p) => [p.user_id, [p.full_name, p.employee_number].filter(Boolean).join(' · ')]))

  // Cash still with collectors (collected, not remitted), so Accounting knows who to chase.
  const { data: holding } = await caller.admin.rpc('collector_cash_not_handed_in')

  return NextResponse.json({
    remittances: (rows || []).map((r) => ({
      ...r,
      collector: label.get(r.collector_id) || 'Collector',
      received_by_name: r.received_by ? label.get(r.received_by) || 'Staff' : null,
    })),
    notRemitted: ((holding || []) as { tenant_id: string; collector: string; payments: number; amount: number; oldest: string }[])
      .filter((h) => tenants.includes(h.tenant_id))
      .map(({ collector, payments, amount, oldest }) => ({ collector, payments, amount, oldest })),
  })
}

export async function POST(request: NextRequest) {
  const auth = await authorize(request)
  if ('error' in auth) return auth.error
  const { caller } = auth
  const body = await request.json().catch(() => ({}))
  const id = typeof body.id === 'string' ? body.id : ''
  const received = Number(body.received)
  const note = typeof body.note === 'string' ? body.note.trim().slice(0, 300) : ''
  if (!id || !Number.isFinite(received)) return NextResponse.json({ error: 'Missing remittance or amount.' }, { status: 400 })

  const { data, error } = await caller.admin.rpc('review_remittance_as', {
    p_id: id,
    p_actor: caller.user.id,
    p_received: received,
    p_note: note || null,
  })
  if (error) return NextResponse.json({ error: error.message }, { status: 400 })
  return NextResponse.json({ ok: true, result: data })
}
