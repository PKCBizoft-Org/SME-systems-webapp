import { NextRequest, NextResponse } from 'next/server'
import { getCaller, hasTenantRole, isSessionVerified } from '@/lib/serverSecurity'
import { verifyAdminPassword } from '@/lib/adminPassword'

// Delete with history (PKC 2026-12-11). Admins type their admin password and may delete
// anything; other staff may delete only their own entries from the last 24 hours (the
// database decides). Every delete keeps a copy in deleted_records; admins can restore.
const TABLES = ['payments', 'payment_submissions', 'expenses', 'cash_movements', 'collector_remittances',
  'collection_visits', 'staff_referral_rewards', 'billing'] as const
type Table = (typeof TABLES)[number]

const bad = (error: string, status = 400) => NextResponse.json({ error }, { status })
const str = (value: unknown, max = 80) => (typeof value === 'string' ? value.trim().slice(0, max) : '')

export async function POST(request: NextRequest) {
  const caller = await getCaller(request)
  if (!caller) return bad('Your session is invalid or expired.', 401)
  if (!(await isSessionVerified(caller))) return bad('Finish signing in (email code and secondary password) first.', 403)
  const db = caller.admin

  const body = await request.json().catch(() => ({}))
  const action = str(body.action)
  const id = str(body.id)
  const password = typeof body.password === 'string' ? body.password : ''
  if (!id || (action !== 'delete' && action !== 'restore')) return bad('Choose what to delete.')

  if (action === 'restore') {
    const { data: row } = await db.from('deleted_records').select('tenant_id').eq('id', id).maybeSingle()
    if (!row) return bad('Not found.', 404)
    const check = await verifyAdminPassword(caller, row.tenant_id, password)
    if (!check.ok) return bad(check.error, check.status)
    const { data, error } = await db.rpc('restore_record_as', { p_actor: caller.user.id, p_deleted: id })
    if (error) return bad(error.message)
    return NextResponse.json({ ok: true, result: data })
  }

  const table = str(body.table) as Table
  if (!TABLES.includes(table)) return bad('This kind of record cannot be deleted here.')
  const { data: row } = await db.from(table).select('tenant_id').eq('id', id).maybeSingle()
  const tenantId = (row as { tenant_id?: string } | null)?.tenant_id
  if (!tenantId) return bad('Not found.', 404)

  // Admins always go through the password; everyone else goes through the own-entry rule.
  const isAdmin = await hasTenantRole(caller, tenantId, ['admin'])
  if (isAdmin) {
    const check = await verifyAdminPassword(caller, tenantId, password)
    if (!check.ok) return bad(check.error, check.status)
  }
  const { data, error } = await db.rpc('delete_record_as', {
    p_actor: caller.user.id,
    p_table: table,
    p_id: id,
    p_reason: str(body.reason, 20),
    p_note: str(body.note, 300) || null,
    p_admin_checked: isAdmin,
  })
  if (error) return bad(error.message)
  return NextResponse.json({ ok: true, result: data })
}
