// Which unclaimed records a login may link with one SMS code (multi-line accounts).
// Records of one customer link together: same holder group, or the same name apart from
// a line number ("Juan Dela Cruz 1" / "Juan Dela Cruz 2"). Different people on one
// number still go to staff.
export type ClaimCandidate = { id: string; customer_name: string | null; account_holder_id: string | null; tenant_id?: string | null }
export type ClaimPick = { ids: string[] } | { ask: true } | { none: true }

const baseName = (name: string | null) =>
  String(name || '').toLowerCase().replace(/\s+/g, ' ').replace(/\s*\d+$/, '').trim()

export function pickClaimTargets(matches: ClaimCandidate[]): ClaimPick {
  if (matches.length === 0) return { none: true }
  if (matches.length === 1) return { ids: [matches[0].id] }

  // Records of different businesses are never one customer.
  if (new Set(matches.map((m) => m.tenant_id ?? '')).size > 1) return { ask: true }
  const group = (m: ClaimCandidate) => m.account_holder_id || m.id
  const oneGroup = new Set(matches.map(group)).size === 1
  const names = new Set(matches.map((m) => baseName(m.customer_name)))
  const oneName = names.size === 1 && !names.has('')
  if (!oneGroup && !oneName) return { ask: true }

  // Holder first (a record no other match points away from), then the rest in order.
  const holder = matches.find((m) => !m.account_holder_id) || matches[0]
  return { ids: [holder.id, ...matches.filter((m) => m.id !== holder.id).map((m) => m.id)] }
}
