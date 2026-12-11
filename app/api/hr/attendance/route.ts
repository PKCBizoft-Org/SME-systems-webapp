import { NextRequest, NextResponse } from 'next/server'
import QRCode from 'qrcode'
import { getCaller, isSessionVerified, requireFeature } from '@/lib/serverSecurity'
import { requestIp } from '@/lib/requestIp'

// HR > Attendance. Admin and accounting can see it; only admin changes settings.
//   GET ?from=YYYY-MM-DD&to=YYYY-MM-DD -> settings, office QR (SVG) and one row per person per day
//   POST { action: 'settings', lat, lng, radius, start } | { action: 'new_qr' }
const VIEW = ['admin', 'accounting']

async function authorize(request: NextRequest) {
  const caller = await getCaller(request)
  if (!caller) return { error: NextResponse.json({ error: 'Your session is invalid or expired.' }, { status: 401 }) }
  const planBlock = await requireFeature(caller, 'attendance')
  if (planBlock) return { error: planBlock }
  if (!(await isSessionVerified(caller))) {
    return { error: NextResponse.json({ error: 'Finish signing in (email code and secondary password) first.' }, { status: 403 }) }
  }
  const { data } = await caller.admin.from('tenant_users').select('tenant_id, role').eq('user_id', caller.user.id)
  const row = (data || []).find((r) => VIEW.includes(String(r.role)))
  if (!row) return { error: NextResponse.json({ error: 'Only admin or accounting can see attendance.' }, { status: 403 }) }
  return { caller, tenantId: row.tenant_id as string, isAdmin: row.role === 'admin' }
}

const dayOk = (d: string | null) => (d && /^\d{4}-\d{2}-\d{2}$/.test(d) ? d : null)
const manilaToday = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Manila' })
const minutesOf = (iso: string) => {
  const [h, m] = new Date(iso).toLocaleTimeString('en-GB', { timeZone: 'Asia/Manila', hour12: false }).split(':').map(Number)
  return h * 60 + m
}

export async function GET(request: NextRequest) {
  const auth = await authorize(request)
  if ('error' in auth) return auth.error
  const { caller, tenantId, isAdmin } = auth
  const db = caller.admin
  const to = dayOk(request.nextUrl.searchParams.get('to')) || manilaToday()
  const from = dayOk(request.nextUrl.searchParams.get('from')) || to

  const { data: tenant } = await db
    .from('tenants')
    .select('name, office_lat, office_lng, office_radius_m, work_start, office_ips')
    .eq('id', tenantId)
    .maybeSingle()
  await db.from('attendance_qr').upsert({ tenant_id: tenantId }, { onConflict: 'tenant_id', ignoreDuplicates: true })
  const { data: qr } = await db.from('attendance_qr').select('token').eq('tenant_id', tenantId).maybeSingle()
  const qrSvg = qr?.token
    ? await QRCode.toString(`PKCATT1:${tenantId}:${qr.token}`, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' })
    : null

  const { data: logs, error } = await db
    .from('attendance_logs')
    .select('user_id, kind, method, at, work_day, latitude, longitude, distance_m')
    .eq('tenant_id', tenantId)
    .gte('work_day', from)
    .lte('work_day', to)
    .order('at')
    .limit(5000)
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })

  const { data: staff } = await db.from('tenant_users').select('user_id, role').eq('tenant_id', tenantId).in('role', ['technician', 'collector', 'inventory', 'stockman', 'accounting', 'admin'])
  const ids = (staff || []).map((s) => s.user_id)
  const { data: profiles } = ids.length
    ? await db.from('user_profiles').select('user_id, full_name, employee_number').in('user_id', ids)
    : { data: [] }
  const who = new Map((profiles || []).map((p) => [p.user_id, { name: p.full_name || 'Staff', id: p.employee_number || '' }]))
  const roleOf = new Map((staff || []).map((s) => [s.user_id, s.role]))

  const [sh, sm] = String(tenant?.work_start || '08:00').split(':').map(Number)
  const startMin = sh * 60 + sm

  type Row = {
    user_id: string; name: string; employee: string; role: string; day: string
    first_in: string | null; last_out: string | null; minutes: number; late: boolean; open: boolean
    methods: string[]; in_lat: number | null; in_lng: number | null; in_distance: number | null
  }
  const rows = new Map<string, Row>()
  const openIn = new Map<string, string>()
  for (const l of logs || []) {
    const key = `${l.user_id}|${l.work_day}`
    let r = rows.get(key)
    if (!r) {
      const p = who.get(l.user_id)
      r = {
        user_id: l.user_id, name: p?.name || 'Staff', employee: p?.id || '', role: roleOf.get(l.user_id) || '', day: l.work_day,
        first_in: null, last_out: null, minutes: 0, late: false, open: false, methods: [], in_lat: null, in_lng: null, in_distance: null,
      }
      rows.set(key, r)
    }
    if (!r.methods.includes(l.method)) r.methods.push(l.method)
    if (l.kind === 'in') {
      if (!r.first_in) {
        r.first_in = l.at
        r.late = minutesOf(l.at) > startMin
        r.in_lat = l.latitude
        r.in_lng = l.longitude
        r.in_distance = l.distance_m
      }
      openIn.set(key, l.at)
    } else {
      r.last_out = l.at
      const started = openIn.get(key)
      if (started) r.minutes += Math.max(0, Math.round((new Date(l.at).getTime() - new Date(started).getTime()) / 60000))
      openIn.delete(key)
    }
  }
  for (const key of openIn.keys()) {
    const r = rows.get(key)
    if (r) r.open = true
  }

  return NextResponse.json({
    isAdmin,
    from,
    to,
    settings: {
      business: tenant?.name || '',
      lat: tenant?.office_lat ?? null,
      lng: tenant?.office_lng ?? null,
      radius: tenant?.office_radius_m ?? 150,
      start: String(tenant?.work_start || '08:00:00').slice(0, 5),
      officeIps: (tenant?.office_ips as string[] | null) || [],
      currentIp: requestIp(request),
    },
    qrSvg,
    rows: [...rows.values()].sort((a, b) => (a.day === b.day ? a.name.localeCompare(b.name) : b.day.localeCompare(a.day))),
    staffCount: ids.length,
  })
}

export async function POST(request: NextRequest) {
  const auth = await authorize(request)
  if ('error' in auth) return auth.error
  const { caller, tenantId, isAdmin } = auth
  if (!isAdmin) return NextResponse.json({ error: 'Only admin can change attendance settings.' }, { status: 403 })
  const body = await request.json().catch(() => ({}))

  if (body.action === 'new_qr') {
    const token = crypto.randomUUID().replace(/-/g, '')
    const { error } = await caller.admin
      .from('attendance_qr')
      .upsert({ tenant_id: tenantId, token, updated_at: new Date().toISOString() }, { onConflict: 'tenant_id' })
    if (error) return NextResponse.json({ error: error.message }, { status: 500 })
    return NextResponse.json({ ok: true })
  }

  // Office internet for web time-in (office staff on a computer).
  if (body.action === 'add_ip' || body.action === 'clear_ips') {
    const ip = requestIp(request)
    if (body.action === 'add_ip' && !ip) return NextResponse.json({ error: 'Could not read this network address.' }, { status: 400 })
    const { data: t } = await caller.admin.from('tenants').select('office_ips').eq('id', tenantId).maybeSingle()
    const now = ((t?.office_ips as string[] | null) || []).filter((x) => x !== ip)
    const next = body.action === 'clear_ips' ? [] : [...now, ip as string].slice(-5)
    const { error } = await caller.admin.from('tenants').update({ office_ips: next }).eq('id', tenantId)
    if (error) return NextResponse.json({ error: error.message }, { status: 500 })
    return NextResponse.json({ ok: true, officeIps: next })
  }

  if (body.action === 'settings') {
    const lat = Number(body.lat)
    const lng = Number(body.lng)
    const radius = Math.round(Number(body.radius))
    const start = typeof body.start === 'string' && /^\d{2}:\d{2}$/.test(body.start) ? body.start : null
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
      return NextResponse.json({ error: 'Set the office location first.' }, { status: 400 })
    }
    if (!Number.isFinite(radius) || radius < 30 || radius > 2000) {
      return NextResponse.json({ error: 'Radius must be between 30 and 2000 meters.' }, { status: 400 })
    }
    if (!start) return NextResponse.json({ error: 'Enter the start time like 08:00.' }, { status: 400 })
    const { error } = await caller.admin
      .from('tenants')
      .update({ office_lat: lat, office_lng: lng, office_radius_m: radius, work_start: start })
      .eq('id', tenantId)
    if (error) return NextResponse.json({ error: error.message }, { status: 500 })
    return NextResponse.json({ ok: true })
  }

  return NextResponse.json({ error: 'Unknown action.' }, { status: 400 })
}
