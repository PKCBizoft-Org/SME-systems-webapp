import { NextRequest, NextResponse } from 'next/server'
import { getCaller } from '@/lib/serverSecurity'

// Sends the signed-in user a test notification through the normal push path
// (team_push -> send-push edge function -> their browser + phones).
export async function POST(request: NextRequest) {
  const caller = await getCaller(request)
  if (!caller) return NextResponse.json({ error: 'Your session is invalid or expired.' }, { status: 401 })
  const { error } = await caller.admin.rpc('team_push', {
    p_user: caller.user.id,
    p_title: 'PKC BIZOFT',
    p_body: 'Notifications are on ✓',
  })
  if (error) return NextResponse.json({ error: error.message }, { status: 400 })
  return NextResponse.json({ ok: true })
}
