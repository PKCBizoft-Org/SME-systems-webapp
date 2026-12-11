# Bizoft tiered plans (features per plan) — design

Date: 2026-12-11. Status: approved by the user 2026-12-11 ("ok do it"). Builds on
`2026-12-10-bizoft-business-billing-design.md`, which is built and live but has no fees set.

## Why

Bizoft bills the businesses that use it (PKC NetLink first, more ISPs later). One flat fee for
everyone does not fit: a 100-customer ISP will not pay what a 600-customer ISP with routers and a
Messenger bot pays. The user wants **plans with features**: a small business gets a cheaper plan
with the core, bigger ones pay more and get more. This lets Bizoft sell to small ISPs without
giving everything away.

## Goals

1. **Three plans**, editable by Bizoft staff (platform admins) without code changes: name, monthly
   price, customer limit, and which features are in it. Starting values (Claude's proposal, user
   said "do it"):

   | Plan | Price/mo | Customers | Features on top of core |
   |---|---|---|---|
   | Starter | ₱1,500 | 150 | — |
   | Pro | ₱3,500 | 600 | inventory, collectors, attendance, sms, tracking, referrals, money |
   | Business | ₱6,500 | unlimited | Pro + router, messenger, fraud_guard, expansion |

2. **Core (every plan, never switched off):** customers and the customer app, monthly billing, bills,
   payments and verification, receipts and statements, plans and prices, plan changes, service
   requests / job orders / repairs / dispatch board, tickets, outages, ratings, staff users and
   permissions, push notifications, basic reports, own logo, the HelpBot.
3. **Feature keys** (the catalog; each maps to pages, tables, RPCs and API routes):
   - `inventory` — inventory, catalog, serials, kits, truck stock, job materials, stock audit, low-stock push
   - `collectors` — collector mode, collection visits, collector cash remittances
   - `attendance` — attendance QR + GPS, office time-in, HR attendance pages
   - `sms` — billing/event SMS (Semaphore)
   - `tracking` — mission control map, live technician locations, technician performance
   - `referrals` — customer referrals + payouts, staff referral rewards
   - `money` — cash on hand, expenses, profit / Money page
   - `router` — MikroTik gateway: router sync, suspend/reconnect commands, network devices
   - `messenger` — Facebook Messenger bot, leads, surveys, number updates
   - `fraud_guard` — duplicate payment-proof flag (ref# + image hash), OCR flag
   - `expansion` — expansion planner
4. **Per-business overrides:** Bizoft staff can switch any single feature on or off for one business
   on top of its plan, and type a fee different from the plan price (e.g. a founding discount).
5. **Enforced on the server**, like the lock: a business without a feature cannot use its RPCs,
   tables or API routes, and its background jobs (SMS sends, Messenger replies, router commands,
   low-stock pushes) stop for that business.
6. **Customer limit:** a business at its plan's limit cannot add new customers (staff add or online
   sign-up). Existing customers are untouched. Business admins see a banner from 90% of the limit.
7. **Downgrade never deletes data.** A switched-off feature's data stays; it comes back on upgrade.
8. **What business staff see:** nav items for features not in their plan stay visible with a small
   plan pill ("Pro" / "Business"); opening one shows "Available on the Pro plan — contact Bizoft to
   upgrade" instead of the page. Business admins get a "Your plan" page: plan name, price, features
   in/out, customers used / limit. Customers never see plans; a switched-off customer feature
   (referrals) just disappears from their app.
9. **Bizoft area (`/platform`):** a Plans editor (price, limit, feature checkboxes per plan) and, per
   business: plan dropdown (fills the fee from the plan price, fee still editable), feature override
   toggles, customers used / limit.
10. **PKC NetLink goes on Business** with a founding fee of ₱2,500/month (Claude's call: the number
    already proposed for the flat fee; PKC/user can change it in /platform). First bill still January
    2027, and the go-live confirmation step of the billing plan (Task 8) still applies.

## Non-goals

- Self-serve upgrade/downgrade or online payment by the business.
- Yearly plans, proration on plan change, add-on pricing per feature, per-customer pricing.
- Usage limits other than customer count (no SMS quota, no staff-seat limit).

## Anti-goals

- PKC NetLink loses any feature it uses today.
- A business with no plan set (test tenants, today's state) loses anything — **no plan = everything
  on, no limit** (legacy), so nothing changes on day one.
- Gating only in the UI (API still works) — or the reverse, core broken for anyone.
- Customers of a business blocked from core (log in, see bills, pay) because of plan changes.
- Data deleted or hidden permanently on downgrade.

## Approaches

1. **(Picked) Plan table + one feature check reused everywhere.** `business_plans` table, `plan_key`
   + `feature_overrides` on `tenants`, `tenant_has_feature(tenant, key)`. Enforcement piggybacks on the
   existing PostgREST pre-request hook (already used for the lock) with a route→feature map table, so
   one place covers tables and the 280+ SECURITY DEFINER RPCs; Next API routes and service-role jobs
   call the same function. Plans stay editable data.
2. Hard-coded plans in code (TypeScript + SQL constants). Simpler, but every price/feature change is a
   deploy and an APK; rejected because Bizoft must edit plans itself.
3. Pure add-ons (each feature bought separately). Most flexible but harder to sell and to show;
   covered well enough by per-business overrides on top of plans.

## How (decided)

- Data: `business_plans(key pk, name, monthly_price, customer_limit null=unlimited, features text[],
  sort, active)`; `tenants.plan_key` (null = legacy all-on), `tenants.feature_overrides jsonb`
  (`{"sms": false, "router": true}`); a `feature_catalog()` function listing valid keys.
- `tenant_has_feature(tenant, key)`: plan null → true; else override if present, else key in plan.
- `my_business()` also returns plan name and the list of enabled features (web + app use it for nav).
- Pre-request hook: find the caller's business (staff via `tenant_users`, customer via `clients`);
  platform admins and anon skip; if the request path maps to a feature the business lacks → raise
  `feature_not_in_plan` with the feature key in the hint. Lock check still runs first.
- Customer limit: BEFORE INSERT trigger on `clients` counts the business's non-terminated customers;
  at the limit it raises `customer_limit_reached`. Web/app show a friendly message (sign-up: "This
  business is not taking online sign-ups right now. Please contact them directly.").
- Every billing/plan write goes through platform-admin-only SECURITY DEFINER RPCs (same as now).

## Left to the builder

- The exact route→feature map (every table, RPC and API route per key) — derive from the live schema,
  `app/api`, and the nav in `StaffHeader.tsx`. When unsure whether something is core, keep it core.
- How each service-role job checks the feature (cron SMS, Messenger webhook, gateway RPCs, low-stock).
- UI layout of the plan pill, the "Available on" panel, the "Your plan" page and the Plans editor
  (follow the existing staff page style; mind the styled-jsx + next/link gotcha).
- Mobile app: hide gated tabs/screens from `my_business()` features, show the friendly message on
  `feature_not_in_plan` / `customer_limit_reached`; ships as a new APK version and iPhone web re-export.
- Tests in `supabase/tests/*.mjs` style: legacy tenant all-on, plan gating via RPC and via table,
  override on/off, customer limit, customers unaffected for core, cross-business isolation, NetLink
  on Business has everything.

## Calls made after the builder check (Claude's calls, user can override)

- **Customer count:** each line (`clients` row) counts, since each is a connection. Terminated,
  cancelled and rejected rows do not count. Pending applications and disconnected lines do.
- **Downgrade over the limit, or with features in use:** allowed. Extra customers stay; only new ones
  are refused. In /platform a plan change shows a warning first ("loses: sms, router; 212 of 150
  customers") and needs a second click. No hard block.
- **Mixed flows:** the core part always succeeds and the gated part is skipped silently. Examples:
  payment-proof upload works and the fraud flag is skipped; a collector-recorded payment is refused
  only on the collector RPCs, and normal payment verification stays core.
- **Order:** ship the route map plus tests first, with PKC still on legacy (null plan). Then assign
  Business to PKC and check every one of its feature checks returns true before leaving it.
- **Unmapped routes are core (allowed).** The plan lookup happens per request in a single
  `tenant_has_feature` call (small indexed tables); no cache.
- **Editing a plan** affects every business on it immediately, after a confirm step in /platform.
  There's no versioning. Existing bills never change; a new fee applies from the next bill.
