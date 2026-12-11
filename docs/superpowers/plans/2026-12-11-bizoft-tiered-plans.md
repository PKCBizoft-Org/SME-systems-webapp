# Bizoft Tiered Plans Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Bizoft sells three plans (Starter / Pro / Business). Each plan has a price, a customer limit and a set of features. A business can't use a feature its plan doesn't include. The server enforces this, and the web and the app show it.

**Architecture:** New `business_plans` table, plus `plan_key` and `feature_overrides` on `tenants`. One function, `tenant_has_feature(tenant, key)`, answers every check. Feature gating reuses the existing PostgREST pre-request hook (built for the business lock) with a `feature_routes` map from table/RPC path to feature. Next API routes and service-role jobs call the same function. A `clients` insert trigger enforces the customer limit. A null plan means legacy: everything on, no limit.

**Tech Stack:** Supabase Postgres (migrations in `supabase/migrations`, PGlite tests in `supabase/tests`, run `npm run test:db`), Next.js app router (read `node_modules/next/dist/docs/` before web code, per AGENTS.md), Expo app at `C:/pkc-mobile`.

**Spec:** `docs/superpowers/specs/2026-12-11-bizoft-tiered-plans-design.md` (also read its "Calls made after the builder check").

## Global Constraints

- Feature keys, exactly: `inventory, collectors, attendance, sms, tracking, referrals, money, router, messenger, fraud_guard, expansion`.
- Seed plans: `starter` "Starter" ₱1,500, limit 150, features `{}`; `pro` "Pro" ₱3,500, limit 600, features `{inventory,collectors,attendance,sms,tracking,referrals,money}`; `business` "Business" ₱6,500, limit null, all 11 keys.
- `plan_key` null = every feature on and no customer limit. Every tenant stays null until Task 7.
- Platform admins (`user_is_global_admin()`) are never gated. Anon requests are never gated by features.
- Unmapped routes are core (allowed). When unsure whether something is core, keep it core.
- Core always succeeds and the gated part is skipped silently (payment upload without the fraud flag, signup without the referral link, job sign-off without materials).
- Error strings: `feature_not_in_plan` (hint = feature key) and `customer_limit_reached`. The lock check (`business_locked`) runs before the feature check.
- Customer count = `clients` rows of the tenant whose `installation_status` is not in ('terminated','cancelled','rejected'), compared case-insensitively.
- Plan writes go only through SECURITY DEFINER RPCs that start with `platform_assert()` (the existing platform-admin guard).
- Commits: no Co-Authored-By / "Generated with Claude" lines. Before any push, `git fetch && git status` (a colleague edits the repo).

## Review Focus

1. A technician finishing a job in a business without `inventory`: job sign-off must still succeed and only the materials call is refused. Task 2 adds `job_signoff_ok_without_inventory`, and Task 6 makes the app ignore that refusal.
2. A customer signing up with a referral code in a business without `referrals`: the signup must succeed with no referrer. Task 2 adds `signup_ok_without_referrals`.
3. Background calls (`update_tech_location`, `register_push_token`, `my_reminders`) from the app of a business without `tracking` must fail silently, with no error toast every few seconds. Task 6 tests this by hand.
4. Bulk import or staff "add customer" when the business is exactly at its limit: the 150th insert succeeds and the 151st raises `customer_limit_reached`. A terminated customer frees a slot. Task 1 adds `customer_limit_boundary`.
5. A plan change in /platform that removes features a business uses: the warning lists what it loses before saving. Task 5 tests this by hand. Existing bills keep their amount (Task 1, `plan_change_keeps_existing_bills`).

---

### Task 1: Plans data, feature function, customer limit, platform RPCs

**Files:**
- Create: `supabase/migrations/20261212090000_business_plans.sql`
- Create: `supabase/tests/test-business-plans.mjs` (copy the setup block of `test-business-lock.mjs`, add the new migration after the two lock migrations, and also apply `20261211120000_my_business_logo.sql`)
- Modify: `supabase/tests/run.mjs` (add `'test-business-plans'` to `suites`)

**Interfaces:**
- Produces: `business_plans(key text pk, name text, monthly_price numeric, customer_limit int null, features text[], sort int, active bool)`; `tenants.plan_key text references business_plans(key)`, `tenants.feature_overrides jsonb not null default '{}'`
- Produces: `feature_catalog() returns text[]`, `tenant_has_feature(p_tenant uuid, p_key text) returns boolean`, `tenant_customer_count(p_tenant uuid) returns int`, `tenant_features(p_tenant uuid) returns text[]` (enabled keys; all 11 for a null plan)
- Produces: `my_business()` gains three columns at the end: `plan_key text, plan_name text, features text[]`. The existing columns keep their order, and `customer_limit int, customer_count int` follow, shown to staff only (null for customers).
- Produces RPCs (platform admins only): `platform_plans()` returns setof business_plans; `platform_save_plan(p_key text, p_name text, p_price numeric, p_limit int, p_features text[])`; `platform_set_business_plan(p_tenant uuid, p_plan text, p_fee numeric, p_overrides jsonb)`, which sets plan, overrides and fee by calling the same fee logic as `platform_set_business` so `fee_starts` behaves the same; `platform_plan_change_preview(p_tenant uuid, p_plan text, p_overrides jsonb) returns table(loses text[], gains text[], customer_count int, new_limit int)`
- Produces: the `platform_businesses()` result gains `plan_key, customer_count, customer_limit`. Use drop and create, and keep the old columns.

- [ ] **Step 1: Write failing tests** in `test-business-plans.mjs`:
  - `legacy_tenant_has_everything`: tenant with null plan → `tenant_has_feature(T, k)` true for all 11, and `tenant_features` length 11.
  - `starter_has_no_extras`: set plan `starter` → every key false. `pro` → `sms` true and `router` false.
  - `override_wins`: `pro` + overrides `{"router":true,"sms":false}` → router true, sms false.
  - `unknown_key_false`: `tenant_has_feature(T,'nope')` → false on a plan tenant.
  - `customer_limit_boundary`: `platform_save_plan('starter', …, limit = current count + 1)`, set the tenant to starter, insert one client (ok), insert another → rejects `customer_limit_reached`. Mark one client terminated → the insert succeeds.
  - `limit_ignores_legacy_and_unlimited`: a null plan or the business plan → inserts never refused.
  - `my_business_shows_plan`: staff of a pro tenant sees plan_name 'Pro', features containing 'sms' and customer_limit 600. A customer of it sees customer_limit null.
  - `platform_only`: `platform_save_plan` and `platform_set_business_plan` as tenant admin → rejects. As a platform admin → works.
  - `preview_lists_losses`: pro → starter preview `loses` = the 7 pro keys sorted, `gains` = `{}`.
  - `plan_change_keeps_existing_bills`: an existing unpaid `business_bills` row amount 2500 → `platform_set_business_plan(T,'pro',3500,'{}')` → the bill amount is still 2500 and the tenant's `monthly_fee` = 3500.
  - `seed_plans`: three rows with the prices, limits and features in Global Constraints.
- [ ] **Step 2: Run** `node supabase/tests/test-business-plans.mjs`. Expected: FAIL (relation business_plans missing).
- [ ] **Step 3: Write the migration.** The customer-limit trigger is `aa_clients_customer_limit`, BEFORE INSERT on `clients`. It applies to all callers, service role included, and raises `customer_limit_reached` (P0001) when `tenant_customer_count(new.tenant_id) >= limit`. RLS on `business_plans`: select for authenticated (plan names and prices aren't secret), no writes. Revoke the platform RPCs from anon.
- [ ] **Step 4: Run** the suite (PASS), then `npm run test:db`. Expected: no suite worse than before.
- [ ] **Step 5: Commit** `git commit -m "Business plans: Starter/Pro/Business with features and customer limits; tenant_has_feature; platform plan RPCs (null plan = everything on)"`

### Task 2: Server-side gating (route map + pre-request hook + SQL-side jobs)

**Files:**
- Create: `supabase/migrations/20261212100000_feature_gating.sql`
- Modify: `supabase/tests/test-business-plans.mjs` (new section)

**Interfaces:**
- Consumes: `tenant_has_feature`, `staff_locked_tenant`, `business_lock_pre_request` (Task 1, live lock migration)
- Produces: `feature_routes(route text pk, feature text)`. The route is the PostgREST path, either `/<table>` or `/rpc/<name>`.
- Produces: `caller_tenant() returns uuid`, the staff tenant (`tenant_users`), else the customer tenant (`clients.user_id`), else null.
- Produces: `business_lock_pre_request()` is replaced. It keeps the lock logic unchanged, then, if the caller is not a platform admin and `caller_tenant()` is not null and the path's feature is not enabled, it raises `feature_not_in_plan` with hint = the key. Same function name, so the hook setting needs no change.

Seed `feature_routes` from this map. **Before inserting, check each name in the live schema** (`execute_sql` on `pg_proc` and `pg_class`), and drop any that don't exist. For any name whose purpose is unclear (for example `audit_feed`: stock audit vs. audit log), read its definition. Leave it out if it serves core.
- `inventory`: tables inventory_audit_lines, inventory_audits, inventory_catalog, inventory_items, inventory_kit_items, inventory_kits, inventory_movements, inventory_serials, truck_stock, truck_stock_log; rpcs inventory_catalog_rows, inventory_clean_serials, inventory_return_damaged, load_truck_stock, unload_truck_stock, use_truck_stock, my_truck_stock, truck_overview, tech_store_items, job_materials_report, audit_start, audit_count, audit_advance, audit_detail, audit_list, audit_set_reason. **Not** `declare_job_materials_used`, `job_material_lines`, `return_job_materials` or the table `job_materials`. Those are part of job sign-off. Inside those three functions, return early (no-op) when the feature is off, rather than refusing.
- `collectors`: tables collection_visits, collector_remittances; rpcs collector_log_visit, collector_open_bills, collector_remit, collector_submit_cash, my_collections, my_unremitted
- `attendance`: tables attendance_logs, attendance_qr; rpcs attendance_punch, my_attendance
- `sms`: table sms_sent
- `tracking`: tables tech_locations, technician_locations; rpcs mission_control_map, mission_control_technicians, update_tech_location, my_technician_location, technician_performance
- `referrals`: tables referrals, referral_rewards, referral_withdrawals, staff_referral_codes, staff_referral_rewards; rpcs admin_referrer_info, admin_set_referrer, cancel_my_referral_withdrawal, generate_client_referral_code, get_my_referral_stats, my_referral_notices, my_referred_customers, my_referrer, my_staff_referral, request_referral_withdrawal, set_my_referrer
- `money`: tables cash_movements, expenses; rpcs add_expense, cash_on_hand, expense_proof_access, profit_summary, record_cash_movement, void_expense
- `router`: tables gateway_accounts, network_devices, device_commands, plan_profile_map, router_drift, router_secrets, router_sessions; rpcs gateway_claim_commands, gateway_finish_command, gateway_my_devices, gateway_report_device, gateway_sync_device
- `messenger`: tables messenger_bot_phrases, messenger_leads, messenger_link_requests, messenger_messages, messenger_number_requests, messenger_threads
- `expansion`: rpc expansion_planner

SQL-side jobs: inside the gateway RPCs (`gateway_*`), refuse with `feature_not_in_plan` when the device's tenant lacks `router`, since the gateway may call as service role. The low-stock push (`20261029140000_barcode_low_stock_alert.sql` trigger function) skips when the tenant lacks `inventory`. Any SQL trigger that inserts referral rewards on payment does nothing when `referrals` is off (find it with a grep for `referral_rewards` inserts in migrations).

- [ ] **Step 1: Write failing tests** (helper `pre(user, path)` as in `test-business-lock.mjs`):
  - `starter_staff_refused_inventory_route`: starter tenant, accounting staff, `pre(acc,'/rpc/load_truck_stock')` → rejects `feature_not_in_plan`. `pre(acc,'/inventory_items')` → rejects.
  - `core_route_allowed`: `pre(acc,'/rpc/submit_bill_payment')` and `pre(acc,'/clients')` → ok.
  - `unmapped_route_allowed`: `pre(acc,'/rpc/something_new')` → ok.
  - `customer_refused_referrals`: starter tenant customer u1, `pre(u1,'/rpc/get_my_referral_stats')` → rejects. A pro tenant customer → ok.
  - `legacy_tenant_allowed_everything`: null plan → every route in `feature_routes` passes `pre`.
  - `platform_admin_never_gated`: PA on a starter tenant → `/rpc/load_truck_stock` ok.
  - `lock_checked_first`: a locked starter tenant → `pre(acc,'/rpc/load_truck_stock')` rejects `business_locked`.
  - `job_signoff_ok_without_inventory`: starter tenant, technician calls `declare_job_materials_used` on a job → no error and no job_materials rows. The sign-off RPC still succeeds (use the seed's job helpers as in `test-install-signoff.mjs`).
  - `signup_ok_without_referrals`: starter tenant, `ensure_customer_client` (or the signup path the seed uses) with a referral code → client created, no `referrals` row, no error.
  - `other_business_unaffected`: tenant2 on business → its staff pass `/rpc/load_truck_stock`.
  - `every_route_exists`: every `feature_routes.route` names an existing table or function in the test DB, or is listed in an `allowed_missing` array in the test with a reason (PGlite lacks some live objects).
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Write the migration** (the map, `caller_tenant`, the new hook body, and the no-op guards in the job-material, referral, low-stock and gateway functions). Use `create or replace` with the live body plus the guard, after reading each live body with `select pg_get_functiondef(...)` through MCP `execute_sql`, so no newer live change is lost.
- [ ] **Step 4: Run** `npm run test:db`. Expected: the new section PASSES and no suite is worse.
- [ ] **Step 5: Commit** `git commit -m "Feature gating: pre-request hook refuses routes outside the business's plan (route map); job sign-off, signup, gateway and low-stock jobs skip quietly"`

### Task 3: Web server side — feature helper, API route guards, SMS/Messenger/fraud skips

**Files:**
- Create: `lib/features.ts`, `lib/features.test.mjs`
- Modify: `lib/serverSecurity.ts` (add a helper), `lib/billingSms.ts`, `lib/messenger/handle.ts`, the routes under `app/api/sms/*`, `app/api/messenger/{staff,surveys,number-requests}`, `app/api/hr/{attendance,punch}`, `app/api/accounting/{remittances,referral-withdrawal,staff-referrals,proof-hash,ocr-flag}`, and `app/api/cron/daily/route.ts` (wherever it sends SMS)

**Interfaces:**
- Produces `lib/features.ts`:
  - `export const FEATURES` = the 11 keys, with `label` and `minPlan: "Pro" | "Business"` (router, messenger, fraud_guard, expansion → Business, others → Pro)
  - `export function featureForPath(pathname: string): FeatureKey | null` uses this page map: `/inventory`, `/insights/job-materials`, `/insights/stock-audit`, `/insights/trucks` → inventory; `/accounting/remittances`, `/accounting/collections` → collectors; `/accounting/attendance` → attendance; `/insights/map`, `/insights/technicians` → tracking; `/accounting/referrals`, `/accounting/staff-referrals` → referrals; `/accounting/money` → money; `/accounting/messenger`, `/accounting/number-updates` → messenger; `/insights/expansion` → expansion. Prefix match on whole segments.
  - `export function planErrorText(code: string): string | null` maps `feature_not_in_plan` → "This feature isn't in your business's plan. Ask Bizoft to upgrade.", `customer_limit_reached` (staff) → "Your plan's customer limit is reached. Ask Bizoft to upgrade.", and `customer_limit_reached_signup` → "This business is not taking online sign-ups right now. Please contact them directly."
- Produces in `lib/serverSecurity.ts`: `export async function tenantHasFeature(tenantId: string, key: FeatureKey): Promise<boolean>`, which calls the RPC `tenant_has_feature` with the service client and fails **closed** (false) on error, except that it returns true for platform-admin callers where a caller is known. Also `requireFeature(caller, key)` returns a 403 JSON `{ error: "feature_not_in_plan", feature }` or null.

- [ ] **Step 1: Failing test** `lib/features.test.mjs`: `featureForPath('/inventory')` → 'inventory'; `'/accounting/money/x'` → 'money'; `'/accounting/moneybags'` → null; `'/accounting/verification'` → null; `planErrorText('feature_not_in_plan')` exact text above; every FEATURES key appears in the spec's 11.
- [ ] **Step 2: Run** `node lib/features.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement** the helpers. Guard each listed API route with `requireFeature`. In `billingSms.ts` and the SMS routes, skip the send and return ok with `{ skipped: "sms_not_in_plan" }`. In `messenger/handle.ts`, a page whose tenant lacks `messenger` gets no reply and no stored lead. Proof-hash and OCR flag return `{ skipped: true }`. The signup API maps a `customer_limit_reached` DB error to the signup text.
- [ ] **Step 4: Run** the test (PASS), then `npx tsc --noEmit` and `npm run lint` (no new errors).
- [ ] **Step 5: Commit** `git commit -m "Web: plan feature checks in API routes; SMS, Messenger and fraud flag skip for businesses without the feature"`

### Task 4: Web UI for business staff — nav pills, plan gate, Your plan page, limit banner

**Files:**
- Modify: `app/components/useBusinessName.ts` (also cache `plan_name`, `features`, `customer_limit` and `customer_count` from `my_business()`, keyed the same way and cleared in `clearBusinessName`. Export `useBusinessPlan(): { planName: string | null; features: string[] | null; limit: number | null; count: number | null }`, where null features = not loaded)
- Modify: `app/components/StaffHeader.tsx` (nav items get an optional `feature` from `featureForPath(href)`. When it isn't in `features`, show a small pill with `minPlan`. Mount `PlanGate`)
- Create: `app/components/PlanGate.tsx` and `app/components/plan-gate.module.css`. When the current path's feature is off, cover the page content with a panel: title "Available on the {minPlan} plan", text "{label} isn't in your business's {planName} plan. Contact Bizoft to upgrade.", and a button back to the staff home. When `features` is null (loading or legacy), render nothing.
- Create: `app/account/plan/page.tsx`, the "Your plan" page for business admins: plan name and price, features in and out (with ✓ / –), and customers used / limit with a bar. Add a nav entry "Your plan" with `adminOnly`.
- Limit banner: in `PlanGate`, for admins when `count >= 0.9 * limit`, show a thin amber banner: "{count} of {limit} customers used on your {planName} plan."

- [ ] **Step 1:** Implement. Follow the existing staff page style. Use no `next/link` inside styled-jsx scoped styles (memory: styled-jsx gotcha); a CSS module avoids it.
- [ ] **Step 2: Verify in the browser** (`npm run dev`). Live tenants are all still null plan, so check against the local or live DB with **Test ISP B** only: set its plan to `starter` with `platform_set_business_plan`, sign in as a Test ISP B staff account → pills show, `/inventory` shows the panel, and "Your plan" shows Starter. Set Test ISP B back to null afterwards.
- [ ] **Step 3:** `npx tsc --noEmit`, `npm run lint`.
- [ ] **Step 4: Commit** `git commit -m "Web: plan pills in staff nav, 'Available on' panel for features outside the plan, Your plan page, customer-limit banner"`

### Task 5: Bizoft area — Plans editor and per-business plan

**Files:**
- Modify: `app/platform/page.tsx` (if it passes 600 lines, move the new parts into `app/platform/PlansEditor.tsx` and `app/platform/BusinessPlan.tsx`)

**Interfaces:**
- Consumes: `platform_plans`, `platform_save_plan`, `platform_set_business_plan`, `platform_plan_change_preview`, and the new `platform_businesses` columns (Task 1)

- [ ] **Step 1: Build** the Plans editor: one card per plan with name, price, limit (empty = unlimited) and the 11 feature checkboxes. Saving asks "This changes the plan for N businesses right away. Save?" and needs a second click.
- [ ] **Step 2: Build** the per-business plan block: a plan dropdown (including "Legacy — everything, no limit"), a fee field pre-filled from the plan price when the plan changes, and 11 override toggles (inherit / on / off). Saving first calls `platform_plan_change_preview` and shows "Loses: …, Gains: …, {count} of {limit} customers" with Confirm. The business list shows the plan and customers / limit.
- [ ] **Step 3: Verify in the browser** as a platform admin with Test ISP B: change plan → preview → confirm; override one feature; edit the Starter price and revert it. Afterwards set Test ISP B back to null plan and its fee to null.
- [ ] **Step 4:** `npx tsc --noEmit`, `npm run lint`.
- [ ] **Step 5: Commit** `git commit -m "Web: Bizoft Plans editor and per-business plan, fee and feature overrides with a change preview"`

### Task 6: Mobile app — hide gated screens, quiet background refusals, friendly messages

**Files (C:/pkc-mobile):**
- Modify: `lib/business.ts` (read `plan_name` and `features` from `my_business()`. Export `hasFeature(key): boolean`, which is true when features is null or legacy)
- Modify: `app/(tabs)/_layout.tsx` (hide the `collect`/`collections` tabs without `collectors`, `materials` without `inventory`, and `referrals` without `referrals`), and the attendance and technician-location code paths (skip `update_tech_location` without `tracking`, and hide attendance without `attendance`)
- Modify: the app's shared error-to-text helper (find where RPC errors become toasts) so `feature_not_in_plan` and `customer_limit_reached` use the same texts as `lib/features.ts` on the web, and so background calls never toast `feature_not_in_plan`

- [ ] **Step 1:** Implement.
- [ ] **Step 2: Verify:** `npx tsc --noEmit` if node_modules is present (otherwise run `npm ci` if C: has more than 3 GB free; else syntax-check as in earlier releases and say so). `npx expo export -p web` into the web repo `public/app` (per the iphone-web-app memory). On the iPhone web app, with Test ISP B on starter: a technician account has no Materials tab and no error toasts while open for 2 minutes. Reset Test ISP B to null afterwards.
- [ ] **Step 3: Commit** in pkc-mobile `git commit -m "App: hide features outside the business's plan, quiet background refusals, plan limit messages"`. Bump the version per the mobile-release-process memory (next after v1.2.5). Web repo: `git commit -m "iPhone web app: re-export from mobile vX"`.

### Task 7: Go live

- [ ] **Step 1:** Apply the Task 1 and Task 2 migrations live (MCP `apply_migration`, in order). Smoke check: `select public.tenant_features(id), name from tenants` → 11 keys each (still legacy). Call the anon `public_businesses` RPC over REST → 200. If any REST call returns 5xx, immediately `create or replace` the hook with the previous body (from `20261211100000_business_lock_enforcement.sql`) and stop to report.
- [ ] **Step 2: Ask the user** to confirm PKC NetLink: Business plan, fee ₱2,500/month, first bill January 2027. **Stop until confirmed.**
- [ ] **Step 3:** In /platform, set PKC NetLink to Business with that fee. Check that `tenant_features(<netlink>)` has all 11, that `fee_starts = 2027-01-01` and that `tenant_is_locked` is false. Sign in to the web as a NetLink accounting user and open Inventory, Money and Messenger → all work.
- [ ] **Step 4:** `git fetch && git status` in both repos, then push web (branch `bizoft-billing`, merge to main per the repo's usual flow) and mobile plus its release tag (per mobile-release-process).
- [ ] **Step 5:** Update memory with a progress file for 2026-12-12 covering commits, live migrations, what is untested on devices, and the NetLink plan and fee. Link it from MEMORY.md.
