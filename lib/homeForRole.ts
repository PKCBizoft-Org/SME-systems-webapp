import type { SupabaseClient } from '@supabase/supabase-js'

// Where a signed-in person should land (customers go to /welcome). Admins and technicians use the
// client directory; accounting and inventory staff go straight to their tool.
export async function homeForUser(supabase: SupabaseClient, userId: string): Promise<string> {
  const { data } = await supabase.from('tenant_users').select('role').eq('user_id', userId)
  const roles = (data || []).map((row) => row.role)

  if (roles.includes('admin')) return '/clients'
  if (roles.includes('accounting')) return '/accounting'
  if (roles.includes('inventory') || roles.includes('stockman')) return '/inventory'
  if (roles.includes('technician')) return '/clients'
  // Collectors work in the app, like customers.
  // No staff role in any business: the Bizoft owner account opens the Bizoft page.
  const { data: owner } = await supabase.rpc('user_is_global_admin')
  if (owner === true) return '/platform'
  // No staff role: a customer account. Customers use the app, so send them to /welcome.
  return '/welcome'
}
