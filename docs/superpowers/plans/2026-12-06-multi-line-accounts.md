# Multi-line accounts Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** One customer login owns several lines (client records), each with its own address, plan and bills; app and web let the customer/staff work per line.

**Architecture:** No new table. Lines = `clients` rows sharing `user_id`; unclaimed lines are grouped by `clients.account_holder_id`. Customer-facing SQL gets an optional `p_client` (null = holder line, so old app versions keep working). Mobile keeps a *current line* on the device and every "my client" lookup goes through one hook.

**Tech Stack:** Supabase Postgres (plpgsql), pglite DB tests (`npm run test:db`), Next.js web (SME-systems-webapp), Expo React Native app (C:/pkc-mobile).

**Spec:** `docs/superpowers/specs/2026-12-06-multi-line-accounts-design.md`

## Global Constraints

- Bill generation, numbering, disconnection and termination logic must not change (only push wording may).
- Single-line customers see nothing new (picker hidden when lines < 2).
- Every new/changed customer function keeps working when called **without** `p_client` (old app versions).
- Referral reward: once per customer — a 2nd+ line never earns the referrer another reward.
- A 2nd line pays the installation fee like any new install.
- Commits: author `princeajycuyos@gmail.com`, no Claude co-author lines. Colleague edits the web repo: `git fetch && git status` before every commit/push.
- Migrations: new files in `supabase/migrations/2026120615xxxx_*.sql`; applied live only in Task 8.

## Review Focus

1. Old app version (no `p_client`) on a 2-line login: every customer RPC returns the holder line, never errors (`more than one row`). → Task 2 test `old callers get the holder line`.
2. A customer passing someone else's client id as `p_client`: rejected. → Task 2 test `cannot act on another customer's line`.
3. Holder line terminated while a 2nd line is active: default line must be an active one. → Task 2 test `default line prefers an installed line`.
4. Claim by a number shared by two *different* people (different names, no holder link): still "ask our staff". → Task 4 test.
5. Current line stored on the phone no longer belongs to the login (unlinked/merged): app falls back silently. → Task 5 test `stale stored line falls back`.

---

### Task 1: Refresh the DB test snapshot

**Files:**
- Modify: `supabase/tests/schema/*` (regenerated), `supabase/tests/run.mjs` (migration list)

- [ ] **Step 1:** Dump the live schema with the read-only query documented in `supabase/tests/build-schema.mjs`, then `node supabase/tests/build-schema.mjs <dump.json> supabase/tests/schema`.
- [ ] **Step 2:** In `run.mjs`, set `all` to the migrations newer than the snapshot (none, right after the refresh) and add the new suite name `test-multi-line` (created in Task 2).
- [ ] **Step 3:** Run `npm run test:db`. Expected: every existing suite passes (fix suites that created tables ad hoc that now already exist by using `if not exists`).
- [ ] **Step 4:** Commit `test(db): refresh schema snapshot 2026-12-06`.

### Task 2: Lines in the database (columns, helpers, customer functions, referral rule)

**Files:**
- Create: `supabase/migrations/20261206150000_multi_line_accounts.sql`
- Create: `supabase/tests/test-multi-line.mjs`

**Interfaces (produces):**
- `clients.account_holder_id uuid null references clients(id) on delete set null`, `clients.line_label text null` (≤ 40 chars, check).
- `public.my_lines() returns table(id uuid, account_id text, label text, plan_name text, installation_status text, is_holder boolean, open_balance numeric)` — caller's lines, holder first then by install_date.
- `public.is_my_line(p_client uuid) returns boolean`.
- `public.my_line(p_client uuid default null) returns public.clients` — `p_client` given: that row if it is mine, else raise `That line is not on your account.`; null: holder line = my line with `account_holder_id is null` preferring installation_status `Installed`, then oldest; raise `No account found.` when none.
- Label shown everywhere: `coalesce(line_label, area, account_id)`.
- `award_referral(p_client_id)`: no reward if any other line of the same customer (same `user_id`, or same holder group) already has a referral reward.
- Optional `p_client uuid default null` added (drop + recreate, same grants) to: `active_outages_for_me`, `get_install_fee`, `list_plans`, `set_my_location_pin`, `my_reminders`. Each resolves the client via `my_line(p_client)`.
- Referral functions (`my_referrer`, `set_my_referrer`, `my_referred_customers`, `get_my_referral_stats`, `my_referral_notices`, `request_referral_withdrawal`, `cancel_my_referral_withdrawal`) resolve via `my_line(null)` (holder) instead of `user_id = auth.uid()` single-row lookups.

- [ ] **Step 1: Write the failing tests** in `test-multi-line.mjs` (seed: u1 owns c1; add c4 = second line of u1, `user_id = u1`, plan G1_P1000, installed):
  - `my_lines lists both lines, holder first` → `eq(rows.map(r=>r.id), [c1, c4])`
  - `old callers get the holder line` → `as(u1, 'select public.list_plans()')` and `get_install_fee()` succeed; `my_line(null).id = c1`
  - `p_client picks the line` → `my_line(c4).id = c4`
  - `cannot act on another customer's line` → `rejects(as(u1, my_line(c3)), /not on your account/)`
  - `default line prefers an installed line` → set c1 `Terminated`, `my_line(null).id = c4`
  - `2nd line earns no extra referral reward` → c1 referred by c3 and rewarded; c4 referred by c3, installed + paid; `award_referral(c4)` → reward count unchanged
  - `set_my_location_pin with p_client updates only that line`
- [ ] **Step 2:** Run `node supabase/tests/test-multi-line.mjs` (with `MIGRATIONS=20261206150000_multi_line_accounts.sql`). Expected: FAIL (function `my_lines` does not exist).
- [ ] **Step 3:** Write the migration to the interfaces above.
- [ ] **Step 4:** Run the suite, then `npm run test:db`. Expected: all pass.
- [ ] **Step 5:** Commit `Multi-line: lines in the database (holder link, my_lines, optional line on customer functions, referral once per customer)`.

### Task 3: Staff and payment functions

**Files:**
- Create: `supabase/migrations/20261206151000_multi_line_staff.sql`
- Modify: `supabase/tests/test-multi-line.mjs`

**Interfaces (produces):**
- `admin_add_line_as(p_actor uuid, p_client uuid, p_label text, p_area text, p_address text, p_plan text, p_billing_day int) returns jsonb {id, account_id}` — admin/accounting of the tenant only; copies customer_name, mobile_number, email, user_id, referred_by_client_id/staff_id from `p_client`; sets `account_holder_id` = holder of `p_client` (or `p_client`); `installation_status 'For installation'`, `account_status 'Inactive'`; audit_log `line_added`.
- `admin_link_line_as(p_actor uuid, p_line uuid, p_holder uuid) returns void` — same tenant, admin only; sets `account_holder_id`; if holder has `user_id` and line has none, copies it; refuses if both have different non-null `user_id` (`These belong to two different logins.`); audit `line_linked`. `admin_unlink_line_as(p_actor, p_line)` clears it (and `user_id` only if it was copied — keep the line's own login when it signed up itself).
- `submit_all_lines_payment(...)` — same parameters and checks as `submit_bills_payment` minus `p_client_id`; spreads the amount over open bills of **all** my lines oldest due first, one payment group.
- Push wording: when the client has 2+ lines, bill/disconnect pushes in `run_billing_automation` say `... for your <label> line`. Only the `format(...)` strings change.

- [ ] **Step 1: Failing tests:** `admin adds a line that copies the customer`, `technician cannot add a line`, `link two unclaimed records then claim copies the login`, `cannot link two different logins`, `pay all lines spreads over both lines oldest first`, `billing run push names the line` (check `team_push` call text via the test stub).
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** `npm run test:db` → all pass. **Step 5:** Commit `Multi-line: add/link lines, pay all lines, pushes name the line`.

### Task 4: Web — claim links every line, staff Lines box

**Files:**
- Modify: `app/api/account/claim/route.ts` (start + verify steps)
- Create: `app/api/clients/lines/route.ts` (GET lines of a client; POST `{action:'add'|'link'|'unlink', ...}` → the Task 3 RPCs as service role with `p_actor`)
- Create: `app/clients/[id]/LinesBox.tsx`; Modify: `app/clients/[id]/page.tsx` (render it under the customer header), `app/clients/page.tsx` (tag "2 lines")
- Test: `lib/claimMatch.ts` + `lib/claimMatch.test.ts` (node test runner, `node --test`)

**Interfaces:** `pickClaimTargets(matches: {id, customer_name, account_holder_id}[]): {ids: string[]} | {ask: true}` — all matches in one holder group, or same normalized name → link all; else ask staff.

- [ ] **Step 1:** Tests for `pickClaimTargets`: single match; two in one holder group; two with same name (`"Juan Dela Cruz 1"` vs `"Juan Dela Cruz 2"` normalize by stripping trailing digits) → link both; two different names → `{ask:true}`.
- [ ] **Step 2:** Run `node --test lib/claimMatch.test.ts` → FAIL. **Step 3:** Implement and use it in the claim route; verify step moves the login onto every target id (existing `claim_client_account` called per id; first one also removes the empty sign-up record). **Step 4:** Tests pass, `npm run lint`, `npx tsc --noEmit`.
- [ ] **Step 5:** LinesBox: list lines (account ID, label, area, plan, status, balance, link); **Add line** form (label, area/purok, address, plan from `list` of tenant plans, billing day 1/15/25) → shows the new account ID with a link to create its install job; **Link to another customer** (search by name/account ID); **Unlink**. Only admin/accounting see the buttons.
- [ ] **Step 6:** Check in the browser on `next dev` with the test tenant: add a line, link, unlink. Commit `Web: lines of a customer (add, link, unlink), claim links every line`.

### Task 5: Mobile — current line

**Files (C:/pkc-mobile):**
- Create: `lib/currentLine.ts`, `lib/currentLine.test.ts`, `components/LinePicker.tsx`
- Modify the customer call sites: `app/(tabs)/client-details.tsx:183,645`, `app/(tabs)/customer.tsx:346`, `app/(tabs)/profile.tsx:261`, `app/(tabs)/referrals.tsx:191`, `app/(tabs)/requests.tsx:143,362,408`, `app/payment.tsx:349,1060`, `components/HelpBot.tsx:254,311,333`, `components/LocationPinCard.tsx:21`, `components/NotificationsInbox.tsx:60,391`, `components/RatingPrompt.tsx:46`, `components/SpeedTestModal.tsx:74`, `lib/reminders.ts:168`; RPC calls `lib/billing.ts:311,332`, `components/OutageBanner.tsx:37`, `lib/pinCapture.ts:43`, `components/NotificationsInbox.tsx:72` pass `p_client`.
- Staff screens (`jobs`, `materials`, `technician*`, `techInbox`) do not change.

**Interfaces (produces):**
- `chooseLine(lines: Line[], storedId: string | null): Line | null` (pure) — stored id if present in `lines`, else the `is_holder` line, else first.
- `useCurrentLine(): { line: Line | null; lines: Line[]; setLine(id: string): Promise<void>; loading: boolean }` — loads `rpc('my_lines')`, AsyncStorage key `pkc.currentLineId`, shared via a React context so every screen sees the same line; `Line` = the `my_lines` row type.
- `<LinePicker />` — renders nothing when `lines.length < 2`; chip `Line: <label> ▾` opening a sheet with each line's label, account ID and balance.

- [ ] **Step 1:** Tests for `chooseLine`: `stale stored line falls back` (stored id not in list → holder), `stored line kept`, `no lines → null`.
- [ ] **Step 2:** Run the app's test command (same runner as `lib/helpbot.test.ts`) → FAIL. **Step 3:** Implement `currentLine.ts` + provider in `app/_layout.tsx`. **Step 4:** Tests pass.
- [ ] **Step 5:** Replace each listed `.eq('user_id', …).maybeSingle()` with `.eq('id', line.id).maybeSingle()` from `useCurrentLine()` (non-component files take the id as a parameter); add `p_client: line?.id` to the listed RPCs. Put `<LinePicker />` at the top of Home (customer tab), Plan & Bills (client-details) and Requests.
- [ ] **Step 6:** Plan & Bills: when 2+ lines, an "All lines" card (each line's balance, total) with **Pay all lines** → `PayBillSheet` in a new `allLines` mode calling `submit_all_lines_payment`.
- [ ] **Step 7:** `npx tsc --noEmit` and lint pass; run on the phone/emulator with a 2-line test login: switch lines, bills change, pay all lines submits. Commit `App: line picker, every customer screen follows the current line, pay all lines`.

### Task 6: Messenger "which line"

**Files:** `lib/messenger/handle.ts` (+ its tests if present)

- [ ] **Step 1:** Test: a thread linked to a 2-line customer asking for balance/pay gets quick replies, one per line (label + account ID); a 1-line customer gets today's flow unchanged.
- [ ] **Step 2–4:** Implement (store the chosen line in the thread's existing state, e.g. `pending_client_id`), tests pass, lint/tsc. **Step 5:** Commit `Messenger: ask which line for multi-line customers`.

### Task 7: Group the AppSheet duplicates

- [ ] **Step 1:** In the live DB (after Task 8 migration), find the imported records that share a mobile number (`select mobile_number from clients group by 1 having count(*) > 1`, among records with audit_log `imported`) and run `admin_link_line_as(<admin user>, <line 2>, <line 1>)` for each; set `line_label` 'Line 1'/'Line 2' only if PKC gives no better names.
- [ ] **Step 2:** Verify with the same query that each pair now shares an `account_holder_id`. Never write customer names or numbers into the repo (it is public).

### Task 8: Ship

- [ ] **Step 1:** `git fetch && git status`; apply `20261206150000` then `20261206151000` live (Supabase MCP `apply_migration`); run `get_advisors` (security) — no new warnings.
- [ ] **Step 2:** Push web (`main`), watch the Vercel deploy, open a customer page on bizoftph.com: Lines box shows.
- [ ] **Step 3:** Mobile: bump `app.json` version to `1.2.0`, versionCode `108`, commit, tag per the mobile release process, confirm the APK build.
- [ ] **Step 4:** Do Task 7. Tell PKC what's new (Add line, Link, picker, pay all lines).
