import { NextRequest, NextResponse } from 'next/server'
import { getCaller, hasTenantRole, isSessionVerified } from '@/lib/serverSecurity'

// Lines of a customer (multi-line accounts, PLDT model). A line is a client record; the
// lines of one customer share the app login, or point to the same holder record.
// GET ?clientId=…  -> the customer's lines with open balances.
// POST {action:'add'|'link'|'unlink', …} -> admin_add_line_as / admin_link_line_as /
// admin_unlink_line_as (the database checks the roles again).

type LineRow = {
  id: string
  account_id: string | null
  line_label: string | null
  area: string | null
  plan_name: string | null
  installation_status: string | null
  account_status: string | null
  account_holder_id: string | null
  user_id: string | null
}

async function caller(request: NextRequest) {
  const c = await getCaller(request)
  if (!c) return { error: NextResponse.json({ error: 'Your session is invalid or expired.' }, { status: 401 }) }
  if (!(await isSessionVerified(c))) {
    return { error: NextResponse.json({ error: 'Finish signing in (email code and secondary password) first.' }, { status: 403 }) }
  }
  return { c }
}

export async function GET(request: NextRequest) {
  const r = await caller(request)
  if (r.error) return r.error
  const { admin } = r.c
  const clientId = request.nextUrl.searchParams.get('clientId') || ''
  const { data: me } = await admin
    .from('clients')
    .select('id, tenant_id, user_id, account_holder_id')
    .eq('id', clientId)
    .maybeSingle()
  if (!me) return NextResponse.json({ error: 'Customer not found.' }, { status: 404 })
  if (!(await hasTenantRole(r.c, me.tenant_id, ['admin', 'accounting', 'technician']))) {
    return NextResponse.json({ error: 'Not allowed.' }, { status: 403 })
  }

  const holder = me.account_holder_id || me.id
  const cols = 'id, account_id, line_label, area, plan_name, installation_status, account_status, account_holder_id, user_id, install_date'
  const filters = [`id.eq.${holder}`, `account_holder_id.eq.${holder}`]
  if (me.user_id) filters.push(`user_id.eq.${me.user_id}`)
  const { data: rows, error } = await admin
    .from('clients')
    .select(cols)
    .eq('tenant_id', me.tenant_id)
    .or(filters.join(','))
    .order('install_date', { ascending: true, nullsFirst: false })
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  const lines = (rows || []) as LineRow[]

  const ids = lines.map((l) => l.id)
  const { data: open } = ids.length
    ? await admin.from('billing_balances').select('client_id, balance').in('client_id', ids).eq('closed', false).gt('balance', 0)
    : { data: [] as { client_id: string; balance: number }[] }
  const due = new Map<string, number>()
  for (const b of open || []) due.set(b.client_id, (due.get(b.client_id) || 0) + Number(b.balance || 0))

  const canEdit = await hasTenantRole(r.c, me.tenant_id, ['admin', 'accounting'])
  const isAdmin = await hasTenantRole(r.c, me.tenant_id, ['admin'])
  const { data: plans } = await admin
    .from('internet_plans')
    .select('plan_name, price, speed')
    .eq('tenant_id', me.tenant_id)
    .eq('active', true)
    .order('price')
  return NextResponse.json({
    plans: plans || [],
    holderId: holder,
    canAdd: canEdit,
    canLink: isAdmin,
    lines: lines
      .map((l) => ({ ...l, is_holder: l.id === holder, balance: due.get(l.id) || 0 }))
      .sort((a, b) => Number(b.is_holder) - Number(a.is_holder)),
  })
}

export async function POST(request: NextRequest) {
  const r = await caller(request)
  if (r.error) return r.error
  const { admin, user } = r.c
  const body = await request.json().catch(() => ({}))
  const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null)

  let result
  if (body.action === 'add') {
    const day = Number(body.billingDay)
    result = await admin.rpc('admin_add_line_as', {
      p_actor: user.id,
      p_client: str(body.clientId),
      p_label: str(body.label),
      p_area: str(body.area),
      p_address: str(body.address),
      p_plan: str(body.plan),
      p_billing_day: Number.isFinite(day) && day > 0 ? day : null,
    })
  } else if (body.action === 'link') {
    // The other customer is given by account number (PKC-00042).
    const { data: line } = await admin.from('clients').select('tenant_id').eq('id', str(body.lineId) || '').maybeSingle()
    const { data: other } = line
      ? await admin
          .from('clients')
          .select('id')
          .eq('tenant_id', line.tenant_id)
          .ilike('account_id', (str(body.holderAccountId) || '').replace(/[%_]/g, ''))
          .maybeSingle()
      : { data: null }
    if (!other) return NextResponse.json({ error: 'No customer with that account number.' }, { status: 404 })
    result = await admin.rpc('admin_link_line_as', { p_actor: user.id, p_line: str(body.lineId), p_holder: other.id })
  } else if (body.action === 'unlink') {
    result = await admin.rpc('admin_unlink_line_as', { p_actor: user.id, p_line: str(body.lineId) })
  } else {
    return NextResponse.json({ error: 'Unknown action.' }, { status: 400 })
  }
  if (result.error) return NextResponse.json({ error: result.error.message }, { status: 400 })
  return NextResponse.json({ ok: true, result: result.data })
}
