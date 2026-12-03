import type { NextRequest } from 'next/server'

// The visitor's public internet address. On Vercel the first x-forwarded-for entry is
// set by the platform (a client cannot fake it there).
export function requestIp(request: NextRequest): string | null {
  const fwd = request.headers.get('x-forwarded-for')?.split(',')[0]?.trim()
  const ip = fwd || request.headers.get('x-real-ip')?.trim() || ''
  return /^[0-9a-fA-F:.]{3,45}$/.test(ip) ? ip : null
}
