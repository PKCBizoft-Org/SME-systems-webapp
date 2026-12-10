# Bizoft Business Billing + Per-Business Logos Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Bizoft staff (platform admins) bill each business a flat monthly fee. A business with a bill unpaid past its grace period has its STAFF locked out of the web app and the phone app until it pays. Customers keep working. Each business shows its own logo, and PKC NetLink gets a new logo and app icon.

**Architecture:** New columns on `tenants`, plus `business_bills`, `business_payments` and `platform_settings` tables. All billing writes go through SECURITY DEFINER RPCs that only platform admins can call. A business is locked when `tenant_is_locked(tenant)` says so. The lock is computed live, with no stored flag to drift. It is enforced in three places:
- the shared RLS helper functions;
- a PostgREST `db_pre_request` hook, which covers the 283 SECURITY DEFINER RPCs that bypass RLS;
- `getCaller()` in the Next API routes.

The web and the phone app ask `my_business_lock()` for the pop-up and banner data. A daily pg_cron job makes the bills.

**Tech Stack:** Supabase Postgres (migrations in `supabase/migrations`, PGlite tests in `supabase/tests`), Next.js app router (read `node_modules/next/dist/docs/` before writing web code, per AGENTS.md), Expo app at `C:/pkc-mobile`.

**Spec:** `docs/superpowers/specs/2026-12-10-bizoft-business-billing-design.md`

## Global Constraints

- Only users in `platform_admins` (`user_is_global_admin()`) see or change business billing. Platform admins are never locked.
- "Staff" = a row in `tenant_users` for that tenant. Customers (a `clients` row, no `tenant_users` row) are never locked.
- A tenant with `monthly_fee` null or 0 is never billed and never locked by bills. A manual lock still works.
- Defaults: bill made on the 1st, due on day `bill_day + due_days` (default `due_days` 9, so due on the 10th), `grace_days` default 5, so the lock starts on the 16th.
- Unlocked only when no bill is unpaid with `grace_until < today`, and `locked_manual` is false. Partial payments are recorded but don't unlock.
- First bill = the month after the fee is set. No proration.
- Customer automation (termination / disconnection in `run_billing_automation`, any router suspend) is paused while the tenant is locked and until `automation_resume_at` = unlock time + 3 days. Customer due dates are not moved.
- "Today" = Asia/Manila date (`(now() at time zone 'Asia/Manila')::date`), the same as the existing billing.
- The Bizoft logo (`/pkc-logo.webp`, mobile `pkc-logo-480.png`) stays on the public site, login, sign-up, loader and the Bizoft area. After sign-in, the business logo shows (`tenants.logo_url`), falling back to the Bizoft logo.
- App name stays "PKC NetLink"; the loading screen keeps "POWERED BY BIZOFT".
- Payment details start as a copy of PKC's current GCash (`tenants.gcash_qr_url` of PKC NetLink + its number) and are editable in the Bizoft area.
- Commits: git identity from git config (never pkc.netlink.biz@gmail.com), no Claude co-author lines. A colleague edits this repo too: `git fetch` + `git status` before editing and before pushing.
- Live migrations: apply with the Supabase MCP `apply_migration` only after the PGlite tests pass. The `db_pre_request` switch (Task 2) gets its own live smoke check before moving on.

## Review Focus

1. **A locked staff user who is ALSO a customer** (has both a `tenant_users` row and a `clients` row). Expected: treated as staff, so locked, and the pop-up shows. Test in Task 2: `staff_who_is_also_customer_is_locked`.
2. **A multi-month debt.** Dec bill unpaid past grace and a Jan bill not yet due; paying Dec in full unlocks. Paying only part of Dec does not. Test in Task 1: `partial_payment_does_not_unlock`, `paying_overdue_bill_unlocks_even_if_newer_bill_open`.
3. **Running the daily job twice on the same day or a re-run after a crash** must not make a duplicate bill. Test in Task 1: `generate_is_idempotent` (unique `(tenant_id, period)`).
4. **A customer of a locked business paying a bill.** Insert into the payments/proof flow still works, and `run_billing_automation` does not terminate them while paused or within 3 days after unlock. Test in Task 2: `customer_not_terminated_while_business_locked`, `automation_resumes_after_3_days`.
5. **Fee changed mid-month or set to 0 while a bill is open.** Existing bills keep their amount. Fee 0 stops future bills but does not erase an overdue one. Test in Task 1: `fee_change_keeps_open_bill_amount`.

---

### Task 1: Business billing data + Bizoft RPCs + daily job

**Files:**
- Create: `supabase/migrations/20261211090000_business_billing.sql`
- Create: `supabase/tests/test-business-billing.mjs` (style of `test-multi-business.mjs`: `createDb`, `applyMigrations`, `seed`, `asUser`, `kit.mjs` helpers)
- Modify: `package.json` `test:db` script only if suites are listed there by name (check `supabase/tests/run.mjs` first)

**Interfaces — Produces:**
- `tenants` new columns: `monthly_fee numeric`, `bill_day int not null default 1` (1–28), `due_days int not null default 9`, `grace_days int not null default 5`, `fee_starts date` (first period billed, set by `platform_set_business` to the 1st of next month when the fee goes from empty/0 to > 0), `locked_manual boolean not null default false`, `automation_resume_at timestamptz`, `logo_url text`.
- `business_bills(id uuid pk, tenant_id uuid fk tenants, period date /*1st of month*/, amount numeric, due_date date, grace_until date, paid_amount numeric not null default 0, status text check in ('unpaid','paid'), created_at timestamptz)`, `unique (tenant_id, period)`.
- `business_payments(id uuid pk, bill_id uuid fk, tenant_id uuid, amount numeric > 0, method text check in ('cash','gcash','bank'), reference text, paid_at timestamptz default now(), recorded_by uuid)`.
- `platform_settings(id int pk check (id = 1), gcash_number text, gcash_qr_url text, bank_name text, bank_account_name text, bank_account_number text, updated_at timestamptz)`. Seed row 1 from PKC NetLink's `gcash_qr_url` (number: the executor asks the user, or leaves it null for Bizoft staff to fill in).
- RLS on all three tables: enabled, with select/write only for `user_is_global_admin()`. No other policies.
- `tenant_is_locked(p_tenant uuid) returns boolean`: STABLE SECURITY DEFINER. True when `locked_manual`, or when an unpaid bill has `grace_until < today`.
- `generate_business_bills(p_day date default today) returns int` (bills made). Bills every tenant with `monthly_fee > 0` and `fee_starts <= period`, when `p_day` is that tenant's `bill_day`. Uses `on conflict do nothing`. Executable only by `service_role` / postgres.
- `platform_businesses() returns table(id, name, monthly_fee, locked boolean, in_grace boolean, balance numeric, next_due date, logo_url)`
- `platform_business_bills(p_tenant uuid) returns setof business_bills` (newest first), plus `platform_bill_payments(p_bill uuid) returns setof business_payments`.
- `platform_set_business(p_tenant uuid, p_fee numeric, p_bill_day int, p_due_days int, p_grace_days int, p_logo_url text) returns void`
- `platform_record_payment(p_bill uuid, p_amount numeric, p_method text, p_reference text) returns business_bills`. Adds to `paid_amount`, and sets status `paid` when `paid_amount >= amount`. If the tenant was locked before and is not locked after, it sets `automation_resume_at = now() + interval '3 days'`.
- `platform_set_lock(p_tenant uuid, p_locked boolean) returns void`. On unlock, the same `automation_resume_at` rule applies.
- `platform_save_payment_details(p_gcash_number text, p_gcash_qr_url text, p_bank_name text, p_bank_account_name text, p_bank_account_number text) returns void`
- Every `platform_*` function raises `'not allowed'` unless `user_is_global_admin()`.
- pg_cron: `cron.schedule('bizoft-business-bills', '5 16 * * *', 'select public.generate_business_bills()')` (00:05 Manila). Wrap it in the same try/notice pattern as `20261007190000` line ~711, so PGlite skips it.

- [ ] **Step 1: Write the failing tests** in `test-business-billing.mjs`. Seed: platform admin user, a PKC staff user (`tenant_users` admin), a customer user, two tenants. Tests (names = `t(...)` labels):
  - `non_platform_admin_cannot_call_platform_rpcs`: tenant admin calling `platform_set_business` → rejects 'not allowed'; select on `business_bills` as tenant admin → 0 rows.
  - `fee_starts_next_month`: set fee 2500 on 2026-12-10 → `fee_starts = 2027-01-01`; `generate_business_bills('2026-12-01')` → 0; `('2027-01-01')` → 1 bill, amount 2500, due 2027-01-10, grace_until 2027-01-15.
  - `generate_is_idempotent`: calling `('2027-01-01')` again → 0, still one bill.
  - `zero_fee_never_billed`: tenant with fee null → no bill on 2027-01-01, `tenant_is_locked` false all month.
  - `lock_after_grace`: with today forced to 2027-01-15 → not locked; 2027-01-16 → locked. Make "today" testable: give `tenant_is_locked` an optional `p_today date default <manila today>`.
  - `partial_payment_does_not_unlock`: record 1000 of 2500 on 2027-01-16 → still locked, status unpaid, paid_amount 1000.
  - `paying_overdue_bill_unlocks_even_if_newer_bill_open`: Jan unpaid and Feb bill made but not due; pay Jan 2500 on 2027-02-03 → not locked; `automation_resume_at` ≈ now()+3 days.
  - `manual_lock_and_unlock`: `platform_set_lock(true)` with no bills → locked; `(false)` → unlocked, resume_at set.
  - `fee_change_keeps_open_bill_amount`: open Jan bill 2500, fee set to 3000 → Jan bill still 2500; fee set 0 → overdue Jan still locks.
  - `platform_businesses_reports_balance`: balance = sum(amount - paid_amount) of unpaid bills.
- [ ] **Step 2: Run** `npm run test:db` (or `node supabase/tests/test-business-billing.mjs`). Expected: FAIL (functions missing).
- [ ] **Step 3: Write the migration** with the interfaces above.
- [ ] **Step 4: Run tests.** Expected: all PASS, and the other suites are no worse than before (note the 2 known-failing `test-automation` cases from the memory if they still fail, and don't fix them here).
- [ ] **Step 5: Commit** `git add supabase/migrations/20261211090000_business_billing.sql supabase/tests/test-business-billing.mjs && git commit -m "Business billing: Bizoft bills each business a flat monthly fee (bills, payments, lock state, platform RPCs, daily job)"`

### Task 2: Enforce the lock + pause customer automation

**Files:**
- Create: `supabase/migrations/20261211100000_business_lock_enforcement.sql`
- Create: `supabase/tests/test-business-lock.mjs`

**Interfaces:**
- Consumes: `tenant_is_locked(uuid)` and `tenants.automation_resume_at` from Task 1.
- Produces:
  - `staff_locked_tenant() returns uuid`: STABLE SECURITY DEFINER. Returns the tenant id when `auth.uid()` has a `tenant_users` row in a tenant where `tenant_is_locked` is true and is not `user_is_global_admin()`. Otherwise null.
  - `my_business_lock() returns table(locked boolean, warning boolean, lock_date date, amount_due numeric, business_name text, gcash_number text, gcash_qr_url text, bank_name text, bank_account_name text, bank_account_number text)`. For a staff user: `locked` = `staff_locked_tenant()` is not null. `warning` = an unpaid bill is past `due_date` but not past `grace_until`. `lock_date` = the earliest unpaid `grace_until + 1`. `amount_due` = the unpaid balance. Payment details come from `platform_settings`. For customers and platform admins: one row with locked=false, warning=false and the rest null.
  - `business_lock_pre_request() returns void`: PostgREST pre-request hook. If `staff_locked_tenant()` is not null and `current_setting('request.path', true)` is not `/rpc/my_business_lock` and not `/rpc/my_business`, it raises `'business_locked'` with `errcode 'P0001'` and hint `'pay_bizoft'`. Wire it with `alter role authenticator set pgrst.db_pre_request = 'public.business_lock_pre_request'; notify pgrst, 'reload config';`.
  - Helpers changed so a locked staff user is refused: `user_has_tenant_access`, `has_permission`, `is_payment_staff`, `is_tenant_admin`, `tenant_role_in`, `inventory_has_access`. Each one's `tenant_users` branch gets `and not public.tenant_is_locked(<tenant arg>)`. The `user_is_global_admin()` branch stays untouched. Copy each current body from the live DB (`pg_get_functiondef`) and change only that line.
  - `tenant_automation_paused(p_tenant uuid) returns boolean` = `tenant_is_locked(p_tenant) or automation_resume_at > now()`.
  - `run_billing_automation`: copy the latest live definition. Every statement that moves a client to Disconnected or Terminated (or flags disconnection) gets `and not public.tenant_automation_paused(c.tenant_id)`. Do the same in `refresh_disconnection_flag` if it sets the flag. Do NOT touch bill creation, reminders or SMS.

- [ ] **Step 1: Write the failing tests** (names = `t(...)` labels):
  - `locked_staff_refused_by_rls`: lock tenant, then as its admin `select count(*) from clients` → 0, and `has_permission(tenant,'...')` → false.
  - `staff_of_other_business_unaffected`: staff of tenant B still sees their clients.
  - `customer_of_locked_business_still_works`: as a customer of the locked tenant, they can read their own bills and insert a payment proof the same way existing tests do (copy from `test-pay-all-bills.mjs`).
  - `staff_who_is_also_customer_is_locked`: user with both rows → `staff_locked_tenant()` not null.
  - `platform_admin_never_locked`: platform admin with a `tenant_users` row in the locked tenant → `staff_locked_tenant()` null, and the admin can read.
  - `pre_request_blocks_and_allows`: as locked staff with `set_config('request.path','/rpc/my_reminders',true)` → `business_lock_pre_request()` rejects 'business_locked'. With `/rpc/my_business_lock` → passes. As a customer → passes.
  - `my_business_lock_payload`: locked staff → locked true, amount_due 2500, gcash fields from platform_settings. During grace → warning true, lock_date = grace_until + 1.
  - `customer_not_terminated_while_business_locked`: a customer past their termination date with the business locked → `run_billing_automation()` leaves them as they were. Unlock → still left alone (resume_at in future).
  - `automation_resumes_after_3_days`: set `automation_resume_at = now() - interval '1 minute'` → the next run terminates as before.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Write the migration.** In PGlite, `alter role authenticator` may fail. Wrap it in `do $$ begin ... exception when others then raise notice ... end $$`.
- [ ] **Step 4: Run all DB suites.** Expected: the new suite PASSES and the existing suites are no worse.
- [ ] **Step 5: Commit** `git commit -m "Business lock: locked business staff are refused everywhere (RLS helpers + PostgREST pre-request); customers keep working; customer termination/disconnection pauses while locked and 3 days after"`
- [ ] **Step 6: Apply Task 1 + Task 2 migrations live** (MCP `apply_migration`, Task 1 first). Then live smoke check with `execute_sql`: `select public.tenant_is_locked(id), name from tenants` → all false (no fees set yet); `select current_setting` is not available from SQL, so instead confirm that an ordinary REST call still works: `curl` the anon `public_businesses` RPC using the publishable key from MCP `get_publishable_keys` → 200 with data. If it returns 5xx, immediately run `alter role authenticator reset pgrst.db_pre_request; notify pgrst, 'reload config';` and stop to report.

### Task 3: Web — lock pop-up, overdue banner, API guard

**Files:**
- Create: `app/components/BusinessLockGate.tsx` (client component)
- Modify: the shared staff layout/header where `StaffHeader` is mounted (find with `grep -rn "<StaffHeader" app`) so every staff page renders `<BusinessLockGate />`
- Modify: `lib/serverSecurity.ts`: `getCaller()` returns null for a locked staff user (call `staff_locked_tenant` via the caller's JWT client), so all 16 API routes that use it refuse
- Test: `lib/businessLock.test.mjs` for the pure helper below (style of `lib/claimMatch.test.mjs`)

**Interfaces:**
- Consumes: `my_business_lock()` RPC (Task 2).
- Produces: `lib/businessLock.ts`, with `export function lockView(row: LockRow | null): { kind: 'none' } | { kind: 'warning'; text: string } | { kind: 'locked' }`. Warning text, exactly: `Your Bizoft bill of ₱{amount} is overdue. Pay by {Mon D} to avoid being locked out.` (amount via `lib/format.ts` peso formatter, date = `lock_date - 1 day`).

- [ ] **Step 1: Failing test** `lib/businessLock.test.mjs`: null → none; `{locked:false,warning:false}` → none; warning row amount 2500, lock_date 2027-01-16 → text `Your Bizoft bill of ₱2,500.00 is overdue. Pay by Jan 15 to avoid being locked out.` (match `format.ts`'s actual peso output, and adjust the expected decimals to it); locked → locked.
- [ ] **Step 2: Run** `node lib/businessLock.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement** `lockView` and `BusinessLockGate`. When locked, it shows a full-screen modal that can't be dismissed. Title "Pay your Bizoft bill"; it shows the amount due, the GCash QR image (if any) and number, and the bank details. The line "Once Bizoft records your payment, your access comes back right away." A "Check again" button re-runs the RPC, and "Sign out" signs out. When warning: a thin amber banner under the header. It polls the RPC on mount and every 5 minutes. Watch the styled-jsx + next/link gotcha (no `<Link>` inside scoped styles).
- [ ] **Step 4: Run** the test (PASS), then `npx tsc --noEmit` and `npm run lint` (no new errors).
- [ ] **Step 5: Commit** `git commit -m "Web: Bizoft bill overdue banner + lock pop-up for business staff; API routes refuse locked staff"`

### Task 4: Web — Bizoft Businesses area

**Files:**
- Create: `app/platform/page.tsx` (list), `app/platform/[tenantId]/page.tsx` (settings + bills + payments), `app/platform/settings/page.tsx` (Bizoft payment details)
- Modify: the staff nav: show a "Businesses" link only when `user_is_global_admin` is true (find how the nav reads roles today; add an RPC call `user_is_global_admin` if the nav has no flag)

**Interfaces:**
- Consumes: every `platform_*` RPC (Task 1). The logo upload goes to the Supabase Storage bucket `business-logos` (public read, platform-admin write; create it in a migration `supabase/migrations/20261211110000_business_logos_bucket.sql` with storage policies using `user_is_global_admin()`), then `platform_set_business(... p_logo_url)`.

- [ ] **Step 1:** Write the storage bucket migration. Test by adding a case to `test-business-billing.mjs` only if the PGlite snapshot has the `storage` schema; otherwise verify live after applying with `select id, public from storage.buckets where id='business-logos'`.
- [ ] **Step 2: Build the pages** in the existing staff page style:
  - List: name, logo, monthly fee, status chip (Paid up / In grace / Locked), balance, next due, and a Lock/Unlock button (confirm dialog in the page, not `window.confirm`).
  - Detail: a fee/bill-day/due-days/grace-days form, logo upload, and a bills table. Each bill has "Record payment" (amount, method cash/gcash/bank, reference) and its payment list.
  - Settings: the payment-details form.
  A non-platform-admin opening `/platform*` sees the existing not-found page.
- [ ] **Step 3: Verify in the browser** (`npm run dev`, sign in as a platform admin). Set the test tenant "Test ISP B" fee 100, run `select generate_business_bills('<next fee_starts>')` live, check that the bill shows, record a partial then a full payment, and check the status chip changes. Then set Test ISP B's fee back to null and delete its test bills and payments (`delete from business_payments/business_bills where tenant_id = 'f150632b-2ea5-43da-9d76-399200cb9e4b'`). As a NetLink admin (not platform), `/platform` → not found.
- [ ] **Step 4:** `npx tsc --noEmit`, `npm run lint`.
- [ ] **Step 5: Commit** `git commit -m "Web: Bizoft Businesses area (fees, bills, payments, lock/unlock, logos, payment details) for platform admins only"`

### Task 5: Per-business logo on the web

**Files:**
- Modify: the `my_business()` return type. A new migration `supabase/migrations/20261211120000_my_business_logo.sql` adds `logo_url text` as the LAST column (drop + recreate the function, keeping its grants; check the mobile `lib/business.ts` reads columns by name)
- Modify: `app/components/useBusinessName.ts` → also expose the logo (`useBusiness()` returning `{ name, logoUrl }`; keep `useBusinessName` working for its current callers)
- Modify: the signed-in uses of `/pkc-logo.webp`: `app/components/StaffHeader.tsx` and the receipt/statement/report pages that `useBusinessName` already touches (`grep -rn "useBusinessName" app`). Do NOT change `SiteNav`, `PkcLoader`, `layout.tsx`, `login`, `SignUp`, `set-password`, `welcome`, `who-we-are`, `home`, `download` (they stay Bizoft).

- [ ] **Step 1:** Add a DB test to `test-business-billing.mjs`, `my_business_returns_logo`: set the logo_url on the tenant → `my_business()` as its staff returns it.
- [ ] **Step 2:** Write the migration and run the tests (PASS).
- [ ] **Step 3:** Swap the logos, with fallback to `/pkc-logo.webp` when `logoUrl` is null or the image fails to load (`onError`).
- [ ] **Step 4: Verify in the browser:** signed in as NetLink staff with no logo set → the Bizoft logo shows (fallback). Then (after Task 6) with the NetLink logo → it shows in the header and on a receipt. Public pages still show the Bizoft logo.
- [ ] **Step 5: Commit** `git commit -m "Web: signed-in pages show the business's own logo (fallback Bizoft); public pages keep the Bizoft logo"`

### Task 6: New PKC NetLink logo (needs the user)

**Files:**
- Create: `docs/brand/netlink-logo-options/option-{a,b,c}.svg` and a preview page `docs/brand/netlink-logo-options/index.html`
- After the pick: `docs/brand/netlink-logo.svg`, plus exports `netlink-logo-512.png`, `netlink-logo.webp`

- [ ] **Step 1:** Draw 3 distinct SVG options for "PKC NetLink" (ISP: signal/link/fiber idea; it must read at 48 px as an app icon and look nothing like the Bizoft logo, so open `public/pkc-logo.webp` first and avoid its shape and colors). Publish the preview page as a private artifact (or open it locally) and ask the user to pick. **Stop until the user picks.**
- [ ] **Step 2:** Export the chosen one. Upload `netlink-logo.webp` through the Businesses area (Task 4) for PKC NetLink, so `tenants.logo_url` is set.
- [ ] **Step 3: Commit** `git commit -m "Brand: PKC NetLink logo (option X chosen by PKC)"`

### Task 7: Mobile app — lock pop-up, banner, runtime logo, new icon

**Files (repo `C:/pkc-mobile`):**
- Modify: `lib/business.ts`: `useBusiness()` also returns `logoUrl` (from `my_business().logo_url`)
- Create: `lib/businessLock.ts` (same `lockView` as web, its own copy) and `components/BusinessLockGate.tsx`
- Modify: `app/_layout.tsx` (mount the gate for signed-in staff; line ~449 Bizoft logo on the loader stays), `app/(tabs)/customer.tsx:1047` and the staff tab headers: business logo with fallback `pkc-logo-480.png`
- Replace: `assets/images/icon.png` (1024), `assets/images/adaptive-icon.png` (foreground, safe zone), the splash image referenced by `expo-splash-screen` in `app.json`, all from the chosen NetLink logo
- Modify: `app.json` version + `versionCode` per the mobile-release-process memory (next after the current one; check `git tag` and `app.json`)

**Interfaces:**
- Consumes: `my_business_lock()` and `my_business().logo_url`.
- Any API error with message `business_locked` (from the pre-request hook) must also open the gate instead of showing a raw error. Hook this where the app's Supabase client errors are surfaced, or have the gate poll every 5 minutes plus on app focus.

- [ ] **Step 1:** Implement. The locked modal can't be dismissed and has the same text as the web; the warning banner is at the top of the staff tabs. Customers never get the gate.
- [ ] **Step 2: Verify** (pkc-mobile has no node_modules: run `npm ci` there first if disk allows, then `npx tsc --noEmit`; otherwise syntax-check as in earlier releases, and say so). Then `npx expo export -p web` into the web repo's `public/app` per the iphone-web-app memory, and test on the iPhone web app: lock Test ISP B by hand with a Test ISP B staff account → pop-up; unlock → gone.
- [ ] **Step 3: Commit** in pkc-mobile: `git commit -m "App: Bizoft lock pop-up + overdue banner for business staff, business logo in-app, new PKC NetLink icon and splash"`. In the web repo: `git commit -m "iPhone web app: re-export from mobile vX"`.

### Task 8: Go live for PKC NetLink

- [ ] **Step 1: Ask the user** to confirm the fee (proposed ₱2,500/month, first bill January 2027), and the GCash number for the pop-up if it wasn't given. **Stop until confirmed.**
- [ ] **Step 2:** In the Businesses area, set PKC NetLink's fee and check that `fee_starts = 2027-01-01`. Check `tenant_is_locked` is false for every tenant.
- [ ] **Step 3:** `git fetch && git status` in both repos, then push web and mobile, and push the mobile release tag (per mobile-release-process; the user has allowed Claude to push).
- [ ] **Step 4:** Update memory: a new progress file for 2026-12-10/11 with commits, the live migrations, what is untested on devices, and the fee status.
