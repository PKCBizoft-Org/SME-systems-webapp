import { NextRequest, NextResponse } from 'next/server'
import { getCaller, isSessionVerified, type Caller, requireFeature } from '@/lib/serverSecurity'
import { sendUpdate } from '@/lib/messenger/graph'

// "I changed my number" requests from the Messenger bot. Staff (admin or accounting)
// check the person is really the customer (e.g. call the new number), change the
// number on the customer's page, then mark the request done here. The customer gets
// a Messenger message either way.
const STAFF = ['admin', 'accounting']

async function staffTenants(caller: Caller) {
  const { data } = await caller.admin.from('tenant_users').select('tenant_id, role').eq('user_id', caller.user.id)
  return [...new Set((data || []).filter((r) => STAFF.includes(String(r.role))).map((r) => r.tenant_id as string))]
}

async function authorize(request: NextRequest) {
  const caller = await getCaller(request)
  if (!caller) return { error: NextResponse.json({ error: 'Your session is invalid or expired.' }, { status: 401 }) }
  const planBlock = await requireFeature(caller, 'messenger')
  if (planBlock) return { error: planBlock }
  if (!(await isSessionVerified(caller))) {
    return { error: NextResponse.json({ error: 'Finish signing in (email code and secondary password) first.' }, { status: 403 }) }
  }
  const tenants = await staffTenants(caller)
  if (tenants.length === 0) return { error: NextResponse.json({ error: 'Only admin or accounting can do this.' }, { status: 403 }) }
  return { caller, tenants }
}

export async function GET(request: NextRequest) {
  const auth = await authorize(request)
  if ('error' in auth) return auth.error
  const { caller, tenants } = auth

  const { data: rows, error } = await caller.admin
    .from('messenger_number_requests')
    .select('id, tenant_id, client_id, full_name, address, new_mobile, status, staff_note, handled_at, created_at')
    .in('tenant_id', tenants)
    .neq('status', 'draft')
    .order('created_at', { ascending: false })
    .limit(100)
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })

  // Possible matching customers by name, so staff can open the right account.
  const out = []
  for (const row of rows || []) {
    let matches: { id: string; customer_name: string | null; mobile_number: string | null; area: string | null }[] = []
    if (row.client_id) {
      const { data } = await caller.admin.from('clients').select('id, customer_name, mobile_number, area').eq('id', row.client_id).limit(1)
      matches = data || []
    } else if (row.status === 'open' && row.full_name) {
      const words = String(row.full_name).split(/\s+/).filter((w) => w.length >= 3).slice(0, 3)
      const like = words.map((w) => `customer_name.ilike.%${w.replace(/[%_,()]/g, '')}%`).join(',')
      if (like) {
        const { data } = await caller.admin
          .from('clients')
          .select('id, customer_name, mobile_number, area')
          .eq('tenant_id', row.tenant_id)
          .or(like)
          .limit(5)
        matches = data || []
      }
    }
    out.push({ ...row, matches })
  }
  return NextResponse.json({ rows: out })
}

export async function POST(request: NextRequest) {
  const auth = await authorize(request)
  if ('error' in auth) return auth.error
  const { caller, tenants } = auth

  const body = await request.json().catch(() => ({}))
  const id = typeof body.id === 'string' ? body.id : ''
  const action = body.action === 'done' ? 'done' : body.action === 'declined' ? 'declined' : ''
  const note = typeof body.note === 'string' ? body.note.trim().slice(0, 300) : ''
  if (!id || !action) return NextResponse.json({ error: 'Missing request or action.' }, { status: 400 })

  const { data: row } = await caller.admin
    .from('messenger_number_requests')
    .select('id, tenant_id, psid, new_mobile, status')
    .eq('id', id)
    .maybeSingle()
  if (!row || !tenants.includes(row.tenant_id)) return NextResponse.json({ error: 'Request not found.' }, { status: 404 })
  if (row.status !== 'open') return NextResponse.json({ error: 'This request was already handled.' }, { status: 409 })

  const { error } = await caller.admin
    .from('messenger_number_requests')
    .update({ status: action, staff_note: note || null, handled_by: caller.user.id, handled_at: new Date().toISOString() })
    .eq('id', id)
    .eq('status', 'open')
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })

  const { data: tenant } = await caller.admin.from('tenants').select('hotline, office_hours').eq('id', row.tenant_id).maybeSingle()
  const last4 = String(row.new_mobile || '').slice(-4)
  const text =
    action === 'done'
      ? `Good news! ✅ Your number is updated (…${last4}). To link your account here, just send your new number and type the code we text you.`
      : `Sorry, we couldn't confirm your number change${note ? ` (${note})` : ''}. Please call ${tenant?.hotline || 'our office'}${tenant?.office_hours ? ` (${tenant.office_hours})` : ''} so we can help.`
  let messaged = true
  try {
    const { data: thread } = await caller.admin.from('messenger_threads').select('last_customer_at').eq('psid', row.psid).maybeSingle()
    await sendUpdate(row.psid, text, thread?.last_customer_at || null)
  } catch (err) {
    // Meta can still refuse (e.g. the person blocked the Page); staff can call instead.
    console.error('Number request Messenger reply failed:', err instanceof Error ? err.message : err)
    messaged = false
  }
  if (action === 'done') {
    await caller.admin.from('messenger_threads').update({ awaiting: 'mobile', needs_staff: false }).eq('psid', row.psid)
  }
  return NextResponse.json({ ok: true, messaged })
}
