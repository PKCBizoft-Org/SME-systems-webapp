// Dates in Philippine time for messages staff and customers read,
// e.g. "Jan 2, 2027" and "Jan 2, 2027, 8:24 AM".

export function phDate(d: string | null | undefined) {
  if (!d) return '—'
  // A plain date (YYYY-MM-DD) is read as noon UTC so no timezone shifts the day.
  const t = new Date(/^\d{4}-\d{2}-\d{2}$/.test(d) ? d + 'T12:00:00Z' : d)
  if (isNaN(t.getTime())) return '—'
  return t.toLocaleDateString('en-US', { timeZone: 'Asia/Manila', month: 'short', day: 'numeric', year: 'numeric' })
}

export function phDateTime(d: string | Date | null | undefined) {
  if (!d) return '—'
  const t = new Date(d)
  if (isNaN(t.getTime())) return '—'
  return t.toLocaleString('en-US', {
    timeZone: 'Asia/Manila', month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit',
  })
}
