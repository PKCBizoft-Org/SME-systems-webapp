// Bizoft plan features: which pages belong to which feature, and the words shown when a
// business's plan doesn't include one. The database is the real gate (tenant_has_feature +
// the pre-request hook); this file only drives what the web shows.

export type FeatureKey =
  | 'inventory' | 'collectors' | 'attendance' | 'sms' | 'tracking' | 'referrals' | 'money'
  | 'router' | 'messenger' | 'fraud_guard' | 'expansion' | 'hr'

export type PlanName = 'Pro' | 'Business'

export const FEATURES: Record<FeatureKey, { label: string; minPlan: PlanName }> = {
  inventory: { label: 'Inventory and truck stock', minPlan: 'Pro' },
  collectors: { label: 'Collectors and remittances', minPlan: 'Pro' },
  attendance: { label: 'Attendance', minPlan: 'Pro' },
  sms: { label: 'SMS reminders', minPlan: 'Pro' },
  tracking: { label: 'Map and technician tracking', minPlan: 'Pro' },
  referrals: { label: 'Referrals', minPlan: 'Pro' },
  money: { label: 'Money (cash, expenses, profit)', minPlan: 'Pro' },
  router: { label: 'Router control (MikroTik)', minPlan: 'Business' },
  messenger: { label: 'Messenger bot', minPlan: 'Business' },
  fraud_guard: { label: 'Fraud guard', minPlan: 'Business' },
  expansion: { label: 'Expansion planner', minPlan: 'Business' },
  hr: { label: 'HR and payroll', minPlan: 'Business' },
}

// First match wins: keep more specific paths above their parents.
const PAGES: [string, FeatureKey][] = [
  ['/inventory/tools', 'hr'],
  ['/accounting/staff-pay', 'hr'],
  ['/accounting/advances', 'hr'],
  ['/accounting/payroll', 'hr'],
  ['/inventory', 'inventory'],
  ['/insights/job-materials', 'inventory'],
  ['/insights/stock-audit', 'inventory'],
  ['/insights/trucks', 'inventory'],
  ['/accounting/remittances', 'collectors'],
  ['/accounting/collections', 'collectors'],
  ['/accounting/attendance', 'attendance'],
  ['/insights/map', 'tracking'],
  ['/insights/technicians', 'tracking'],
  ['/accounting/referrals', 'referrals'],
  ['/accounting/staff-referrals', 'referrals'],
  ['/accounting/money', 'money'],
  ['/accounting/messenger', 'messenger'],
  ['/accounting/number-updates', 'messenger'],
  ['/insights/expansion', 'expansion'],
]

/** The feature a staff page belongs to, or null for core pages. Matches whole path segments. */
export function featureForPath(pathname: string): FeatureKey | null {
  for (const [prefix, key] of PAGES) {
    if (pathname === prefix || pathname.startsWith(`${prefix}/`)) return key
  }
  return null
}

const TEXTS: [string, string][] = [
  ['customer_limit_reached_signup', 'This business is not taking online sign-ups right now. Please contact them directly.'],
  ['customer_limit_reached', "Your plan's customer limit is reached. Ask Bizoft to upgrade."],
  ['feature_not_in_plan', "This feature isn't in your business's plan. Ask Bizoft to upgrade."],
]

/** Friendly text for a plan error code (or an error message that contains one), else null. */
export function planErrorText(code: string): string | null {
  for (const [key, text] of TEXTS) if (code.includes(key)) return text
  return null
}

export type BusinessPlan = {
  planName: string | null;
  /** Enabled feature keys; null = not known (treat as everything on). */
  features: string[] | null;
  limit: number | null;
  count: number | null;
};

/** Reads the plan fields of a my_business() row. An older database without them = everything on. */
export function planFromRow(row: Record<string, unknown> | null | undefined): BusinessPlan {
  return {
    planName: (row?.plan_name as string | null | undefined) ?? null,
    features: Array.isArray(row?.features) ? (row.features as string[]) : null,
    limit: (row?.customer_limit as number | null | undefined) ?? null,
    count: (row?.customer_count as number | null | undefined) ?? null,
  };
}
