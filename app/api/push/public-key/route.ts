import { NextResponse } from 'next/server'
import { adminClient } from '@/lib/serverSecurity'

// The VAPID public key a browser needs to subscribe to web push. Public value.
export async function GET() {
  const admin = adminClient()
  if (!admin) return NextResponse.json({ error: 'unavailable' }, { status: 500 })
  const { data } = await admin.from('push_config').select('web_vapid_public').limit(1).maybeSingle()
  const key = data?.web_vapid_public || ''
  if (!key) return NextResponse.json({ error: 'not configured' }, { status: 503 })
  return NextResponse.json({ key })
}
