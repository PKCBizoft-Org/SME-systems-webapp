import { NextRequest, NextResponse } from 'next/server'
import { getCaller, isSessionVerified, requireFeature } from '@/lib/serverSecurity'

// Collector remittances (cash a collector took at the customer's house).
//
// The source of truth is now the individual payment, remitted per-bill with a
// photo in the app. A payment is "received" once Accounting verifies it in
// Payment verification — there is no separate cash-received step.
//
//   GET  -> per-bill collector cash for the caller's businesses, bucketed:
//            withCollector (collected, not yet remitted),
//            toReceive     (remitted with a photo, waiting to be verified),
//            received      (verified), plus recently rejected.
//           Also any legacy batch remittances still waiting to be reviewed.
//   POST { id, received, note } -> review a *legacy batch* remittance (old flow);
//           the database checks the caller is accounting/admin and not the collector.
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

type Bucket = 'withCollector' | 'toReceive' | 'received' | 'rejected'

export async function GET(request: NextRequest) {
  const auth = await authorize(request)
  if ('error' in auth) return auth.error
  const { caller, tenants } = auth
  const since = new Date(Date.now() - 30 * 24 * 3600_000).toISOString()

  // Per-bill collector cash: every pending one, plus anything resolved in the last 30 days.
  const { data: subs, error } = await caller.admin
    .from('payment_submissions')
    .select(
      'id, client_id, billing_id, tenant_id, amount_claimed, status, collected_by, paid_by, remit_proof_path, remit_at, approved_at, reviewed_at, reviewed_by, reject_reason, created_at',
    )
    .in('tenant_id', tenants)
    .not('collected_by', 'is', null)
    .or(`status.eq.Pending,created_at.gte.${since}`)
    .order('created_at', { ascending: false })
    .limit(500)
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })

  const rows = subs || []
  const clientIds = [...new Set(rows.map((r) => r.client_id).filter(Boolean))] as string[]
  const billIds = [...new Set(rows.map((r) => r.billing_id).filter(Boolean))] as string[]
  const people = [...new Set(rows.flatMap((r) => [r.collected_by, r.reviewed_by]).filter(Boolean))] as string[]

  const [{ data: clients }, { data: bills }, { data: profiles }] = await Promise.all([
    clientIds.length
      ? caller.admin.from('clients').select('id, customer_name, account_id').in('id', clientIds)
      : Promise.resolve({ data: [] as { id: string; customer_name: string | null; account_id: string | null }[] }),
    billIds.length
      ? caller.admin.from('billing').select('id, bill_type').in('id', billIds)
      : Promise.resolve({ data: [] as { id: string; bill_type: string | null }[] }),
    people.length
      ? caller.admin.from('user_profiles').select('user_id, full_name, employee_number').in('user_id', people)
      : Promise.resolve({ data: [] as { user_id: string; full_name: string | null; employee_number: string | null }[] }),
  ])

  const clientById = new Map((clients || []).map((c) => [c.id, c]))
  const billType = new Map((bills || []).map((b) => [b.id, b.bill_type]))
  const personName = new Map(
    (profiles || []).map((p) => [p.user_id, [p.full_name, p.employee_number].filter(Boolean).join(' · ')]),
  )

  const entries = rows.map((r) => {
    const status = String(r.status || 'Pending')
    const bucket: Bucket =
      status === 'Verified'
        ? 'received'
        : status === 'Rejected'
          ? 'rejected'
          : r.remit_at
            ? 'toReceive'
            : 'withCollector'
    const client = r.client_id ? clientById.get(r.client_id) : undefined
    return {
      id: r.id,
      bucket,
      status,
      customer: client?.customer_name || 'Customer',
      account_id: client?.account_id || null,
      bill_type: (r.billing_id && billType.get(r.billing_id)) || (r.billing_id ? 'Bill' : 'Installation fee'),
      amount: Number(r.amount_claimed || 0),
      collector: (r.collected_by && personName.get(r.collected_by)) || 'Collector',
      paid_by: r.paid_by || null,
      remit_proof_path: r.remit_proof_path || null,
      remit_at: r.remit_at || null,
      reviewed_at: r.reviewed_at || null,
      reviewed_by_name: (r.reviewed_by && personName.get(r.reviewed_by)) || null,
      reject_reason: r.reject_reason || null,
      created_at: r.created_at,
    }
  })

  // Legacy batch remittances (old "Remit all" flow) still waiting to be reviewed.
  const { data: batchRows } = await caller.admin
    .from('collector_remittances')
    .select('id, collector_id, amount, payments, status, received_amount, note, received_by, received_at, created_at')
    .in('tenant_id', tenants)
    .eq('status', 'submitted')
    .order('created_at', { ascending: false })
    .limit(100)
  const batchPeople = [...new Set((batchRows || []).map((r) => r.collector_id).filter(Boolean))] as string[]
  const { data: batchProfiles } = batchPeople.length
    ? await caller.admin.from('user_profiles').select('user_id, full_name, employee_number').in('user_id', batchPeople)
    : { data: [] }
  const batchName = new Map((batchProfiles || []).map((p) => [p.user_id, [p.full_name, p.employee_number].filter(Boolean).join(' · ')]))
  const legacyBatches = (batchRows || []).map((r) => ({ ...r, collector: batchName.get(r.collector_id) || 'Collector' }))

  return NextResponse.json({ entries, legacyBatches })
}

export async function POST(request: NextRequest) {
  // Review a legacy batch remittance (old flow). New per-bill cash is received by
  // verifying the payment in Payment verification, not here.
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
