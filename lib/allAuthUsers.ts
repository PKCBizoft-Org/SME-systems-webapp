import type { SupabaseClient, User } from '@supabase/supabase-js'

const PER_PAGE = 1000
const MAX_PAGES = 50

// auth.admin.listUsers() returns one page at a time. Reading only the first
// page silently misses every login after it, so read all of them.
export async function listAllAuthUsers(admin: SupabaseClient): Promise<{ users: User[]; error: Error | null }> {
  const users: User[] = []
  for (let page = 1; page <= MAX_PAGES; page++) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage: PER_PAGE })
    if (error) return { users, error }
    users.push(...data.users)
    if (data.users.length < PER_PAGE) break
  }
  return { users, error: null }
}
