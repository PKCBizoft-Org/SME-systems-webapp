import { NextRequest, NextResponse } from 'next/server'
import { getCaller, isSessionVerified, type Caller, requireFeature } from '@/lib/serverSecurity'
import { notifyLead } from '@/lib/messenger/leadUpdates'

// New-connection leads from Messenger, as a survey workflow:
//   new -> survey (technician + date) -> can_install | not_covered -> installed | closed
// Staff (admin / accounting, web 2-step done): see every lead, assign, change status.
// Technicians (web or the mobile app): see the surveys assigned to them and record the result.
//   GET                      { leads, technicians, staff }
//   POST assign              { id, technicianUserId, date }      staff
//   POST result              { id, result, note }                staff or the assigned technician
//   POST status              { id, status, note }                staff (installed | closed | new | contacted)

const STAFF = ['admin', 'accounting']
const OPEN = ['new', 'contacted', 'survey', 'can_install', 'not_covered']
const STAFF_STATUSES = ['new', 'contacted', 'installed', 'closed']
const clean = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '')

type Access = { caller: Caller; staffTenants: string[]; techTenants: string[] }

async function access(request: NextRequest): Promise<Access | { error: NextResponse }> {
  const caller = await getCaller(request)
  if (!caller) return { error: NextResponse.json({ error: 'Your session is invalid or expired.' }, { status: 401 }) }
  const planBlock = await requireFeature(caller, 'messenger')
  if (planBlock) return { error: planBlock }
  const { data } = await caller.admin.from('tenant_users').select('tenant_id, role').eq('user_id', caller.user.id)
  const rows = data || []
  const verified = rows.some((r) => STAFF.includes(String(r.role))) ? await isSessionVerified(caller) : false
  const staffTenants = verified ? [...new Set(rows.filter((r) => STAFF.includes(String(r.role))).map((r) => r.tenant_id as string))] : []
  const techTenants = [...new Set(rows.filter((r) => String(r.role) === 'technician').map((r) => r.tenant_id as string))]
  if (!staffTenants.length && !techTenants.length) {
    return { error: NextResponse.json({ error: 'Only admin, accounting or technicians can see surveys.' }, { status: 403 }) }
  }
  return { caller, staffTenants, techTenants }
}

export async function GET(request: NextRequest) {
  const auth = await access(request)
  if ('error' in auth) return auth.error
  const { caller, staffTenants, techTenants } = auth
  const db = caller.admin
  const cols = 'id, tenant_id, full_name, address, mobile, status, staff_note, survey_date, survey_note, surveyed_at, outside_coverage, technician_user_id, customer_notified, created_at, updated_at'

  const isStaff = staffTenants.length > 0
  const query = isStaff
    ? db.from('messenger_leads').select(cols).in('tenant_id', staffTenants).not('status', 'in', '(draft,cancelled)')
    : db.from('messenger_leads').select(cols).in('tenant_id', techTenants).eq('technician_user_id', caller.user.id).in('status', ['survey', 'can_install', 'not_covered'])
  const { data: leads, error } = await query.order('created_at', { ascending: false }).limit(200)
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })

  // Technicians of the business, for the assign dropdown and to show who has a survey.
  const tenantIds = isStaff ? staffTenants : techTenants
  const { data: techRows } = await db.from('tenant_users').select('user_id, tenant_id').in('tenant_id', tenantIds).eq('role', 'technician')
  const techIds = [...new Set((techRows || []).map((t) => t.user_id).filter(Boolean))] as string[]
  const { data: profiles } = techIds.length
    ? await db.from('user_profiles').select('user_id, full_name').in('user_id', techIds)
    : { data: [] as { user_id: string; full_name: string | null }[] }
  const names = new Map((profiles || []).map((p) => [p.user_id, p.full_name || 'Technician']))
  const technicians = (techRows || [])
    .filter((t) => t.user_id)
    .map((t) => ({ userId: t.user_id as string, tenantId: t.tenant_id as string, name: names.get(t.user_id as string) || 'Technician' }))

  return NextResponse.json({
    staff: isStaff,
    leads: (leads || []).map((l) => ({ ...l, technician_name: l.technician_user_id ? names.get(l.technician_user_id) || 'Technician' : null })),
    technicians: isStaff ? technicians : [],
  })
}

export async function POST(request: NextRequest) {
  const auth = await access(request)
  if ('error' in auth) return auth.error
  const { caller, staffTenants, techTenants } = auth
  const db = caller.admin
  const body = await request.json().catch(() => ({}))
  const action = clean(body.action, 20)
  const id = clean(body.id, 64)
  if (!id) return NextResponse.json({ error: 'Missing lead.' }, { status: 400 })

  const { data: lead } = await db.from('messenger_leads').select('id, tenant_id, status, technician_user_id').eq('id', id).maybeSingle()
  if (!lead) return NextResponse.json({ error: 'Lead not found.' }, { status: 404 })
  const isStaff = staffTenants.includes(lead.tenant_id)
  const isAssignedTech = techTenants.includes(lead.tenant_id) && lead.technician_user_id === caller.user.id
  if (!isStaff && !isAssignedTech) return NextResponse.json({ error: 'Lead not found.' }, { status: 404 })
  const now = new Date().toISOString()
  const note = clean(body.note, 300)

  if (action === 'assign') {
    if (!isStaff) return NextResponse.json({ error: 'Only admin or accounting can assign surveys.' }, { status: 403 })
    if (!OPEN.includes(lead.status)) return NextResponse.json({ error: 'This lead is already finished.' }, { status: 409 })
    const techId = clean(body.technicianUserId, 64)
    const date = clean(body.date, 10)
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return NextResponse.json({ error: 'Pick the survey date.' }, { status: 400 })
    const { data: tech } = await db.from('tenant_users').select('user_id').eq('tenant_id', lead.tenant_id).eq('user_id', techId).eq('role', 'technician').maybeSingle()
    if (!tech) return NextResponse.json({ error: 'Pick one of your technicians.' }, { status: 400 })
    const { error } = await db
      .from('messenger_leads')
      .update({ status: 'survey', technician_user_id: techId, survey_date: date, handled_by: caller.user.id, updated_at: now })
      .eq('id', id)
    if (error) return NextResponse.json({ error: error.message }, { status: 500 })
    return NextResponse.json({ ok: true, notified: await notifyLead(db, id, 'survey') })
  }

  if (action === 'result') {
    const result = clean(body.result, 20)
    if (result !== 'can_install' && result !== 'not_covered') return NextResponse.json({ error: 'Pick "Can install" or "Not covered".' }, { status: 400 })
    if (!OPEN.includes(lead.status)) return NextResponse.json({ error: 'This lead is already finished.' }, { status: 409 })
    const { error } = await db
      .from('messenger_leads')
      .update({ status: result, survey_note: note || null, surveyed_at: now, updated_at: now })
      .eq('id', id)
    if (error) return NextResponse.json({ error: error.message }, { status: 500 })
    return NextResponse.json({ ok: true, notified: await notifyLead(db, id, result) })
  }

  if (action === 'status') {
    if (!isStaff) return NextResponse.json({ error: 'Only admin or accounting can change this.' }, { status: 403 })
    const status = clean(body.status, 20)
    if (!STAFF_STATUSES.includes(status)) return NextResponse.json({ error: 'Unknown status.' }, { status: 400 })
    const { error } = await db
      .from('messenger_leads')
      .update({ status, ...(note ? { staff_note: note } : {}), handled_by: caller.user.id, updated_at: now })
      .eq('id', id)
    if (error) return NextResponse.json({ error: error.message }, { status: 500 })
    return NextResponse.json({ ok: true, notified: status === 'installed' ? await notifyLead(db, id, 'installed') : null })
  }

  return NextResponse.json({ error: 'Unknown action.' }, { status: 400 })
}
