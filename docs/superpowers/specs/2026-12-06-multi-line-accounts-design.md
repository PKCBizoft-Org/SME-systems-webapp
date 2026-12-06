# Multi-line accounts (PLDT model) — design

Date: 2026-12-06 · Status: approved 2026-12-06

## Why

PKC has customers with more than one connection (a house and a store, two houses).
Today 1 login = 1 client record, so a second connection becomes a second, unrelated
account with the same mobile number (AppSheet import: Garbo, Faunillan). PKC wants it
like PLDT: **one customer account, several lines**, each line with its own installation
address, plan and bills.

## Goals

- One app login sees and pays for all of its lines.
- Each line keeps its own: install address and pin, purok/area, plan, PPPoE name, modem
  serial, billing day, bills, disconnection and termination, repair jobs.
- Staff can add a line to an existing customer and see all lines of a customer together.
- "Link with your registered number" links **every** line with that number (no more
  "ask our staff" for shared numbers).

## Non-goals

- One combined monthly bill for all lines (each line keeps its own bill; "Pay all" already
  pays several bills with one receipt).
- Moving customer details out of the client record into a new table (approach B, rejected).
- Router integration per line (comes with the lab server; `router_id` can be added per line later).

## Anti-goals (would be a failure even if it works)

- Any change to how bills are generated, numbered, disconnected or terminated.
- A customer with 2 lines seeing an error or a blank screen anywhere in the app.
- Single-line customers (almost everyone) noticing anything new except a hidden-until-needed picker.

## Approaches

- **A. Lines share the login + line picker (chosen).** Every line stays a `clients` row; all
  lines of a customer have the same `user_id`. App and web pick a *current line*; every
  "my client" lookup uses the current line instead of assuming one row. Billing untouched.
- **B. New account table above lines (rejected).** Cleaner model, but name, number, login and
  referral code move out of `clients`, touching billing, referrals, SMS and Messenger: about
  double the work and risk for the same customer-facing result.

## Data model

- No new table. A customer's lines = `clients` rows with the same `user_id` (and same tenant).
- Lines with no login yet (staff-added, AppSheet) are grouped by staff with a new nullable
  column `clients.account_holder_id uuid references clients(id)`: the **holder line** is the
  customer's first line; other lines point to it. When a login claims the holder, all lines
  pointing to it get the same `user_id`.
- New column `clients.line_label text` (optional, e.g. "House", "Store") shown in the picker;
  fallback label = area/purok, else account ID.
- Helper SQL: `my_lines()` returns the caller's lines (id, account_id, label, plan, status,
  open balance). `is_my_line(p_client uuid)` = row exists with `user_id = auth.uid()`.

## Customer app (pkc-mobile)

- Current line is stored on the device (AsyncStorage `currentLineId`); default = holder line
  (else oldest). If it's no longer one of my lines, fall back to the default.
- Picker: a small "Line: House ▾" chip at the top of Home / Plan & Bills / Repair, **shown only
  when the customer has 2+ lines**. Plan & Bills also gets an "All lines" total with "Pay all".
- Every `from('clients')...eq('user_id', …).maybeSingle()` (≈24 call sites: client-details,
  HelpBot, NotificationsInbox, RatingPrompt, SpeedTestModal, reminders, …) changes to load the
  current line by id. One shared hook `useCurrentLine()` does this.
- Pushes about a bill/job name the line ("Bill SAM-00123 for Store line…").

## Database functions

Customer-facing functions that look up "the client of auth.uid()" get an optional
`p_client uuid default null` parameter, checked with `is_my_line`; null = holder line, so old
app versions keep working: `active_outages_for_me`, `get_install_fee`, `list_plans`,
`set_my_location_pin`, `my_reminders`. Referral functions (`my_referrer`, `set_my_referrer`,
`my_referred_customers`, `get_my_referral_stats`, `my_referral_notices`,
`request_referral_withdrawal`, `cancel_my_referral_withdrawal`) work on the **holder line**:
referrals are per person, not per line. Staff functions are per client id already and don't change.
"Pay all" (one receipt for several bills) must accept bills from any of my lines; RLS on
`clients`/`billing` already lets a login see every row with its `user_id`, so no policy change
is expected (builder: verify each policy and the payment-submission checks).

## Web (staff)

- Customer page: "Lines of this customer" box listing all lines (account ID, label, area,
  plan, status, balance) with links, plus **Add line**: copies name, mobile, email, login and
  referrer from this customer, asks for address/area, plan and billing day, creates the new
  record as "For installation" so the normal install job flow runs.
- "Link to another customer" (admin) to group two existing records (e.g. the AppSheet
  duplicates) under one holder.
- Customers list: a "2 lines" tag on records that belong to a multi-line customer.

## Linking and sign-up

- `/api/account/claim`: all unclaimed records with the number → if they share a holder (or
  all have the same name), link them all after one SMS code; if they look like different
  people, keep the current "ask our staff" message.
- New sign-ups still create one record (their first line).

## Messenger bot

- Threads link to the holder line. When a customer with 2+ lines pays or asks for their
  balance, the bot asks "Which line?" with quick replies. (Can ship after app + web.)

## Rollout

1. DB migration (columns, helpers, function params with defaults) — safe for old apps.
2. Web staff screens (lines box, Add line, Link to another customer, claim change).
3. Mobile `useCurrentLine` + picker, new app version.
4. Group the 2 AppSheet duplicates.
5. Messenger "which line".

## Left to the builder

Exact UI wording and layout, the hook's shape, test cases (must include: single-line
customer unchanged, 2-line customer on every customer screen, old app version against the
new DB, claim with shared number).

## Decided by PKC (2026-12-06)

- A 2nd (or later) line does **not** earn the referrer another reward: once per customer.
  `award_referral` must skip a line whose holder (or another line of the same customer)
  already produced a referral reward; Add line copies the referrer for display only.
- A 2nd line **pays the installation fee** like any new install (normal install-fee bill).
