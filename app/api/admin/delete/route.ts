import { NextRequest, NextResponse } from 'next/server'
import { getCaller, isSessionVerified } from '@/lib/serverSecurity'
import { verifyAdminPassword } from '@/lib/adminPassword'

// Every delete or remove in the web app comes here (PKC 2026-12-06): the admin types
// their password, the server checks it, then deletes with the service role. The database
// refuses the same deletes when they come straight from the browser.
const BUCKET = 'client-media'
const KINDS = ['customer', 'restore_customer', 'site_photo', 'repair', 'kit', 'item', 'staff', 'phrase', 'bill', 'receipt'] as const
type Kind = (typeof KINDS)[number]

const bad = (error: string, status = 400) => NextResponse.json({ error }, { status })
const str = (value: unknown, max = 80) => (typeof value === 'string' ? value.trim().slice(0, max) : '')

export async function POST(request: NextRequest) {
  const caller = await getCaller(request)
  if (!caller) return bad('Your session is invalid or expired.', 401)
  if (!(await isSessionVerified(caller))) return bad('Finish signing in (email code and secondary password) first.', 403)
  const db = caller.admin

  const body = await request.json().catch(() => ({}))
  const kind = str(body.kind) as Kind
  const id = str(body.id)
  const password = typeof body.password === 'string' ? body.password : ''
  if (!KINDS.includes(kind) || !id) return bad('Choose what to delete.')

  // Find the record's business first, so the password check is for that business's admin.
  let tenantId = ''
  let clientId: string | null = null
  let label = ''
  let customerUserId: string | null = null
  if (kind === 'customer' || kind === 'restore_customer') {
    const { data } = await db.from('clients').select('tenant_id, account_id, user_id').eq('id', id).maybeSingle()
    tenantId = data?.tenant_id ?? ''
    label = data?.account_id ?? ''
    customerUserId = data?.user_id ?? null
  } else if (kind === 'site_photo' || kind === 'repair') {
    const table = kind === 'site_photo' ? 'client_site_photos' : 'repair_records'
    const { data } = await db.from(table).select('client_id').eq('id', id).maybeSingle()
    clientId = data?.client_id ?? null
    if (clientId) {
      const { data: c } = await db.from('clients').select('tenant_id').eq('id', clientId).maybeSingle()
      tenantId = c?.tenant_id ?? ''
    }
  } else if (kind === 'kit' || kind === 'item' || kind === 'phrase') {
    const table = kind === 'kit' ? 'inventory_kits' : kind === 'item' ? 'inventory_items' : 'messenger_bot_phrases'
    const { data } = await db.from(table).select(kind === 'phrase' ? 'tenant_id, phrase' : 'tenant_id, name').eq('id', id).maybeSingle()
    const row = data as { tenant_id?: string; name?: string; phrase?: string } | null
    tenantId = row?.tenant_id ?? ''
    label = row?.name ?? row?.phrase ?? ''
  } else if (kind === 'staff') {
    tenantId = str(body.tenantId)
  } else if (kind === 'bill') {
    const { data } = await db.from('billing').select('tenant_id, bill_id').eq('id', id).maybeSingle()
    tenantId = data?.tenant_id ?? ''
    label = data?.bill_id ?? ''
  } else if (kind === 'receipt') {
    const { data } = await db.from('inventory_movements').select('tenant_id').eq('id', id).maybeSingle()
    tenantId = data?.tenant_id ?? ''
  }
  if (!tenantId) return bad('Not found.', 404)

  const check = await verifyAdminPassword(caller, tenantId, password)
  if (!check.ok) return bad(check.error, check.status)

  const actorEmail = caller.user.email || 'Unknown'
  const logStaffAction = async (action: string, detail: string, targetUserId: string | null = null) => {
    const { error } = await db.from('user_audit').insert({
      tenant_id: tenantId,
      actor_id: caller.user.id,
      actor_email: actorEmail,
      target_user_id: targetUserId,
      action,
      detail,
    })
    if (error) console.error('user_audit insert failed:', error.message)
  }
  const logClient = async (field: string, oldValue: string, newValue: string) => {
    await db.from('audit_log').insert({
      tenant_id: tenantId,
      client_id: clientId,
      changed_by_email: actorEmail,
      field_name: field,
      old_value: oldValue,
      new_value: newValue,
    })
  }

  // PKC 2026-12-15: removing a customer frees their email, so it can sign up again.
  // The login is NOT deleted (that would also delete their payment proofs): its email is
  // renamed to a dead address and sign-in is blocked. Only when the login is nothing else:
  // no other active line, not staff, not a platform admin.
  const DEAD_DOMAIN = '@removed.invalid'
  const freeCustomerLogin = async (userId: string, recordKept: boolean): Promise<string | null> => {
    const [{ count: lines }, { count: staff }, { count: platform }] = await Promise.all([
      db.from('clients').select('id', { count: 'exact', head: true }).eq('user_id', userId).is('removed_at', null),
      db.from('tenant_users').select('user_id', { count: 'exact', head: true }).eq('user_id', userId),
      db.from('platform_admins').select('user_id', { count: 'exact', head: true }).eq('user_id', userId),
    ])
    if (lines || staff || platform) return null
    const { data: target } = await db.auth.admin.getUserById(userId)
    const oldEmail = target?.user?.email ?? ''
    if (!oldEmail || oldEmail.endsWith(DEAD_DOMAIN)) return null
    // The old email is kept in app_metadata (only the server can write it) for a restore.
    const { error } = await db.auth.admin.updateUserById(userId, {
      email: `removed-${userId}${DEAD_DOMAIN}`,
      email_confirm: true,
      ban_duration: '876000h',
      app_metadata: { ...(target?.user?.app_metadata ?? {}), freed_email: oldEmail },
    })
    if (error) {
      console.error('freeing customer email failed:', error.message)
      return null
    }
    await db.from('audit_log').insert({
      tenant_id: tenantId, client_id: recordKept ? id : null, changed_by_email: actorEmail,
      field_name: 'login_email_freed', old_value: oldEmail, new_value: 'Email freed, sign-in blocked',
    })
    return oldEmail
  }
  // Restoring gives the old email and sign-in back, unless someone signed up with it since.
  const restoreCustomerLogin = async (userId: string): Promise<'restored' | 'email_taken' | null> => {
    const { data: target } = await db.auth.admin.getUserById(userId)
    if (!target?.user?.email?.endsWith(DEAD_DOMAIN)) return null
    // Only a login this removal flow freed is given back (freed_email is server-written).
    const meta = { ...(target.user.app_metadata ?? {}) } as Record<string, unknown>
    const oldEmail = typeof meta.freed_email === 'string' ? meta.freed_email : ''
    if (!oldEmail) return null
    delete meta.freed_email
    const { error } = await db.auth.admin.updateUserById(userId, {
      email: oldEmail, email_confirm: true, ban_duration: 'none', app_metadata: meta,
    })
    if (error) return 'email_taken'
    await db.from('audit_log').insert({
      tenant_id: tenantId, client_id: id, changed_by_email: actorEmail,
      field_name: 'login_email_restored', old_value: '', new_value: oldEmail,
    })
    return 'restored'
  }

  switch (kind) {
    case 'customer': {
      const { data, error } = await db.rpc('admin_remove_client_as', { p_actor: caller.user.id, p_client: id })
      if (error) return bad(error.message)
      const emailFreed = customerUserId ? await freeCustomerLogin(customerUserId, data !== 'deleted') : null
      return NextResponse.json({ ok: true, result: data, label, emailFreed })
    }
    case 'bill': {
      // Refuses bills that already have a payment or a sent payment (use Waive for those).
      const { data, error } = await db.rpc('admin_delete_bill_as', { p_actor: caller.user.id, p_bill: id })
      if (error) return bad(error.message)
      return NextResponse.json({ ok: true, result: data, label })
    }
    case 'receipt': {
      // A stock receipt entered by mistake: the row stays in the history, marked as cancelled.
      const { data, error } = await db.rpc('admin_void_receipt_as', { p_actor: caller.user.id, p_movement: id })
      if (error) return bad(error.message)
      return NextResponse.json({ ok: true, result: data })
    }
    case 'restore_customer': {
      const { error } = await db.rpc('admin_restore_client_as', { p_actor: caller.user.id, p_client: id })
      if (error) return bad(error.message)
      const loginBack = customerUserId ? await restoreCustomerLogin(customerUserId) : null
      return NextResponse.json({ ok: true, loginBack })
    }
    case 'site_photo': {
      const { data: photo } = await db.from('client_site_photos').select('storage_path').eq('id', id).maybeSingle()
      if (photo?.storage_path) await db.storage.from(BUCKET).remove([photo.storage_path])
      const { error } = await db.from('client_site_photos').delete().eq('id', id)
      if (error) return bad(error.message)
      await logClient('site_photo_deleted', photo?.storage_path ?? '', 'Deleted')
      return NextResponse.json({ ok: true })
    }
    case 'repair': {
      const { data: photos } = await db.from('repair_photos').select('storage_path').eq('repair_id', id)
      const paths = (photos ?? []).map((p) => p.storage_path).filter(Boolean) as string[]
      if (paths.length) await db.storage.from(BUCKET).remove(paths)
      const { data: repair } = await db.from('repair_records').select('problem_description, repair_date').eq('id', id).maybeSingle()
      const { error } = await db.from('repair_records').delete().eq('id', id)
      if (error) return bad(error.message)
      await logClient('repair_deleted', `${repair?.repair_date ?? ''} ${repair?.problem_description ?? ''}`.trim().slice(0, 200), 'Deleted')
      return NextResponse.json({ ok: true })
    }
    case 'kit': {
      const { error } = await db.from('inventory_kits').delete().eq('id', id)
      if (error) return bad(error.message)
      await logStaffAction('kit_deleted', label)
      return NextResponse.json({ ok: true })
    }
    case 'item': {
      const { error } = await db.from('inventory_items').update({ is_active: false }).eq('id', id)
      if (error) return bad(error.message)
      await logStaffAction('item_removed', label)
      return NextResponse.json({ ok: true })
    }
    case 'phrase': {
      const { error } = await db.from('messenger_bot_phrases').delete().eq('id', id)
      if (error) return bad(error.message)
      await logStaffAction('bot_phrase_deleted', label.slice(0, 200))
      return NextResponse.json({ ok: true })
    }
    case 'staff': {
      // Take the person off this business. Their past records stay. If they belong to no
      // other business, their sign-in is also blocked.
      if (id === caller.user.id) return bad('You cannot remove your own account.')
      const { data: membership } = await db.from('tenant_users').select('role').eq('tenant_id', tenantId).eq('user_id', id).maybeSingle()
      if (!membership) return bad('That person is not staff of this business.', 404)
      if (membership.role === 'admin') {
        const { count } = await db.from('tenant_users').select('user_id', { count: 'exact', head: true }).eq('tenant_id', tenantId).eq('role', 'admin')
        if ((count ?? 0) <= 1) return bad('You cannot remove the only admin.')
      }
      const { data: target } = await db.auth.admin.getUserById(id)
      const { error } = await db.from('tenant_users').delete().eq('tenant_id', tenantId).eq('user_id', id)
      if (error) return bad(error.message)
      // Block their sign-in only when this login is nothing else: not staff of another
      // business, not a customer's app login, not a platform admin.
      const [{ count: others }, { count: customer }, { count: platform }] = await Promise.all([
        db.from('tenant_users').select('user_id', { count: 'exact', head: true }).eq('user_id', id),
        db.from('clients').select('id', { count: 'exact', head: true }).eq('user_id', id),
        db.from('platform_admins').select('user_id', { count: 'exact', head: true }).eq('user_id', id),
      ])
      if (!others && !customer && !platform) await db.auth.admin.updateUserById(id, { ban_duration: '876000h' })
      await logStaffAction('staff_removed', `${target?.user?.email ?? id} (${membership.role})`, id)
      return NextResponse.json({ ok: true })
    }
  }
}
