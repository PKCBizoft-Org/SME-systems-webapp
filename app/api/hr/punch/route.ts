import { NextRequest, NextResponse } from 'next/server'
import { getCaller, isSessionVerified, requireFeature } from '@/lib/serverSecurity'
import { requestIp } from '@/lib/requestIp'

// Office staff time in / out on a computer. Allowed only from a saved office network
// (checked here) and near the office (checked in attendance_punch_office).
//   GET  -> { canPunch, last, onOfficeNetwork }
//   POST { kind: 'in'|'out', lat, lng, accuracy }
const OFFICE = ['admin', 'accounting', 'inventory']

async function staff(request: NextRequest) {
  const caller = await getCaller(request)
  if (!caller) return { error: NextResponse.json({ error: 'Your session is invalid or expired.' }, { status: 401 }) }
  const planBlock = await requireFeature(caller, 'attendance')
  if (planBlock) return { error: planBlock }
  if (!(await isSessionVerified(caller))) {
    return { error: NextResponse.json({ error: 'Finish signing in (email code and secondary password) first.' }, { status: 403 }) }
  }
  const { data } = await caller.admin.from('tenant_users').select('tenant_id, role').eq('user_id', caller.user.id)
  const row = (data || []).find((r) => OFFICE.includes(String(r.role)))
  if (!row) return { error: NextResponse.json({ canPunch: false }) }
  return { caller, tenantId: row.tenant_id as string }
}

export async function GET(request: NextRequest) {
  const auth = await staff(request)
  if ('error' in auth) return auth.error
  const { caller, tenantId } = auth
  const day = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Manila' })
  const [{ data: last }, { data: tenant }] = await Promise.all([
    caller.admin
      .from('attendance_logs')
      .select('kind, at')
      .eq('user_id', caller.user.id)
      .eq('work_day', day)
      .order('at', { ascending: false })
      .limit(1)
      .maybeSingle(),
    caller.admin.from('tenants').select('office_ips').eq('id', tenantId).maybeSingle(),
  ])
  const ip = requestIp(request)
  return NextResponse.json({
    canPunch: true,
    last: last || null,
    onOfficeNetwork: Boolean(ip && ((tenant?.office_ips as string[] | null) || []).includes(ip)),
  })
}

export async function POST(request: NextRequest) {
  const auth = await staff(request)
  if ('error' in auth) return auth.error
  const { caller } = auth
  const body = await request.json().catch(() => ({}))
  const kind = body.kind === 'in' || body.kind === 'out' ? body.kind : null
  if (!kind) return NextResponse.json({ error: 'Choose time in or time out.' }, { status: 400 })
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null)
  const { data, error } = await caller.admin.rpc('attendance_punch_office', {
    p_user: caller.user.id,
    p_kind: kind,
    p_lat: num(body.lat),
    p_lng: num(body.lng),
    p_accuracy: num(body.accuracy),
    p_ip: requestIp(request),
  })
  if (error) return NextResponse.json({ error: error.message }, { status: 400 })
  return NextResponse.json({ ok: true, result: data })
}
