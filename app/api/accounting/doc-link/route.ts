import { NextRequest, NextResponse } from 'next/server'
import { getCaller, hasTenantRole, isSessionVerified } from '@/lib/serverSecurity'
import { docUrl } from '@/lib/docLinks'

// Staff: the shareable link of a receipt (kind 'r', payment id) or a billing
// statement (kind 'i', bill id), to print or send to the customer.
export async function POST(request: NextRequest) {
  const caller = await getCaller(request)
  if (!caller) return NextResponse.json({ error: 'Your session is invalid or expired.' }, { status: 401 })
  if (!(await isSessionVerified(caller))) {
    return NextResponse.json({ error: 'Finish signing in (email code and secondary password) first.' }, { status: 403 })
  }
  const body = await request.json().catch(() => ({}))
  const kind = body.kind === 'r' || body.kind === 'i' ? body.kind : null
  const id = typeof body.id === 'string' && /^[0-9a-f-]{36}$/i.test(body.id) ? body.id : null
  if (!kind || !id) return NextResponse.json({ error: 'Missing document.' }, { status: 400 })

  const { data: row } = await caller.admin
    .from(kind === 'r' ? 'payments' : 'billing')
    .select('tenant_id')
    .eq('id', id)
    .maybeSingle()
  if (!row) return NextResponse.json({ error: 'Not found.' }, { status: 404 })
  if (!(await hasTenantRole(caller, row.tenant_id, ['admin', 'accounting', 'collector']))) {
    return NextResponse.json({ error: 'Only accounting or admin staff can open this.' }, { status: 403 })
  }
  return NextResponse.json({ url: docUrl(kind, id) })
}
