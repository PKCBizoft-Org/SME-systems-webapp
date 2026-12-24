import { NextRequest, NextResponse } from 'next/server'
import { getCaller, isSessionVerified } from '@/lib/serverSecurity'
import { findUserByEmail } from '@/lib/signupCodes'

// PKC 2026-12-15: the customer's email is visible and editable on the customer page.
// When the customer has an app login, its sign-in email changes too (it is the same person
// on every line), so this runs on the server with the service role.
const bad = (error: string, status = 400) => NextResponse.json({ error }, { status })
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

export async function POST(request: NextRequest) {
  const caller = await getCaller(request)
  if (!caller) return bad('Your session is invalid or expired.', 401)
  if (!(await isSessionVerified(caller))) return bad('Finish signing in (email code and secondary password) first.', 403)
  const db = caller.admin

  const body = await request.json().catch(() => ({}))
  const clientId = typeof body.clientId === 'string' ? body.clientId : ''
  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase().slice(0, 254) : ''
  if (!clientId) return bad('Choose a customer.')
  if (email && !EMAIL.test(email)) return bad('Enter a valid email, like name@gmail.com.')

  const { data: client } = await db.from('clients').select('tenant_id, user_id, email').eq('id', clientId).maybeSingle()
  if (!client) return bad('Customer not found.', 404)
  const { data: role } = await db.from('tenant_users').select('role')
    .eq('tenant_id', client.tenant_id).eq('user_id', caller.user.id).maybeSingle()
  if (role?.role !== 'admin') return bad('Only an admin can change a customer email.', 403)

  let loginChanged = false
  if (client.user_id) {
    if (!email) return bad('This customer signs in to the app with their email, so it cannot be empty.')
    const { data: target } = await db.auth.admin.getUserById(client.user_id)
    const current = target?.user?.email?.toLowerCase() ?? ''
    if (current !== email) {
      // One business must not change a login another business also uses.
      const { count: otherBusiness } = await db.from('clients').select('id', { count: 'exact', head: true })
        .eq('user_id', client.user_id).neq('tenant_id', client.tenant_id)
      if (otherBusiness) {
        return bad('This login is also a customer of another business, so only the customer can change its email (in the app).', 403)
      }
      // A staff or platform login is not changed from a customer page.
      const [{ count: staff }, { count: platform }] = await Promise.all([
        db.from('tenant_users').select('user_id', { count: 'exact', head: true }).eq('user_id', client.user_id),
        db.from('platform_admins').select('user_id', { count: 'exact', head: true }).eq('user_id', client.user_id),
      ])
      if (staff || platform) return bad('This customer signs in with a staff account. Change that email on the Users page.')
      const taken = await findUserByEmail(db, email)
      if (taken && taken.id !== client.user_id) return bad('That email is already used by another account.')
      const { error } = await db.auth.admin.updateUserById(client.user_id, { email, email_confirm: true })
      if (error) return bad(`Could not change the sign-in email: ${error.message}`)
      loginChanged = true
    }
    // Every line of this login shows the same email.
    const { error } = await db.from('clients').update({ email }).eq('user_id', client.user_id).eq('tenant_id', client.tenant_id)
    if (error) return bad(error.message)
  } else {
    const { error } = await db.from('clients').update({ email: email || null }).eq('id', clientId)
    if (error) return bad(error.message)
  }
  // This runs without a signed-in database user, so the history row is written here.
  if ((client.email || '') !== email) {
    await db.from('audit_log').insert({
      tenant_id: client.tenant_id, client_id: clientId, changed_by_email: caller.user.email || 'Unknown',
      field_name: 'email', old_value: client.email, new_value: email || null,
    })
  }
  return NextResponse.json({ ok: true, email: email || null, loginChanged })
}
