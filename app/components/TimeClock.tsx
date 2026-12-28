'use client'

import { useCallback, useEffect, useState } from 'react'
import { createClient } from '@/lib/supabaseClient'
import { friendlyError } from '@/lib/friendlyError';

// Time in / time out for office staff (admin, accounting, inventory) on a computer.
// Works only on the office internet and near the office; shows nothing for others.
const supabase = createClient()

async function call(method: 'GET' | 'POST', body?: unknown) {
  const { data } = await supabase.auth.getSession()
  const token = data.session?.access_token
  if (!token) throw new Error('Your session has expired. Please sign in again.')
  const res = await fetch('/api/hr/punch', {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: body ? JSON.stringify(body) : undefined,
  })
  const json = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(json.error || 'Something went wrong.')
  return json
}

const clock = (iso: string) => new Date(iso).toLocaleTimeString('en-PH', { hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Manila' })

export function TimeClock() {
  const [state, setState] = useState<{ canPunch: boolean; last: { kind: string; at: string } | null; onOfficeNetwork: boolean } | null>(null)
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState<{ text: string; bad?: boolean } | null>(null)

  const load = useCallback(async () => {
    try {
      setState(await call('GET'))
    } catch {
      setState(null)
    }
  }, [])

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load()
  }, [load])

  if (!state?.canPunch) return null
  const kind = state.last?.kind === 'in' ? 'out' : 'in'

  function punch() {
    setBusy(true)
    setMsg(null)
    if (!navigator.geolocation) {
      setBusy(false)
      setMsg({ text: 'This browser cannot read your location.', bad: true })
      return
    }
    navigator.geolocation.getCurrentPosition(
      async (pos) => {
        try {
          const res = await call('POST', { kind, lat: pos.coords.latitude, lng: pos.coords.longitude, accuracy: pos.coords.accuracy })
          setMsg({ text: `Timed ${kind} at ${clock(res.result?.at || new Date().toISOString())}${res.result?.late ? ' (late)' : ''}.` })
          await load()
        } catch (err) {
          setMsg({ text: err instanceof Error ? friendlyError(err) : 'Could not save.', bad: true })
        } finally {
          setBusy(false)
        }
      },
      () => {
        setBusy(false)
        setMsg({ text: 'Allow location for this site to time in or out.', bad: true })
      },
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 0 },
    )
  }

  return (
    <div
      style={{
        display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 10, padding: '10px 14px', margin: '0 0 14px',
        borderRadius: 12, border: '1px solid rgba(76,232,255,0.25)', background: 'rgba(76,232,255,0.06)', fontSize: 13,
      }}
    >
      <span style={{ fontWeight: 700 }}>🕘 Attendance</span>
      <span style={{ opacity: 0.8 }}>
        {state.last ? `Timed ${state.last.kind} at ${clock(state.last.at)}` : 'Not timed in today'}
        {!state.onOfficeNetwork ? ' · not on the office internet' : ''}
      </span>
      <button
        type="button"
        onClick={punch}
        disabled={busy}
        style={{
          marginLeft: 'auto', font: 'inherit', fontWeight: 800, cursor: 'pointer', padding: '7px 14px', borderRadius: 9, border: 0,
          background: kind === 'in' ? '#17c3e8' : '#f5b14c', color: '#031017', opacity: busy ? 0.6 : 1,
        }}
      >
        {busy ? 'Checking…' : kind === 'in' ? 'Time in' : 'Time out'}
      </button>
      {msg && <span style={{ width: '100%', color: msg.bad ? '#ffb4b4' : '#7ef0b0' }}>{msg.text}</span>}
    </div>
  )
}
