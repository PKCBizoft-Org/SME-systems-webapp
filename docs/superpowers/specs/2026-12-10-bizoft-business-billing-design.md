# Bizoft bills its businesses + per-business logos — design

Date: 2026-12-10. Status: approved by the user 2026-12-10.

## Why

PKC BIZOFT is the platform; PKC NetLink (an ISP) is a business that uses it. PKC wants Bizoft to
charge each business for using the system, on bizoftph.com, and to cut a business off when it does
not pay. Today all billing in the system is a business billing its own customers; nothing bills the
businesses. PKC also wants the brands separated: the current logo becomes PKC BIZOFT's only, and
PKC NetLink gets a new logo of its own, including the phone-app icon.

## Goals

1. **Bizoft staff only** (users in the existing `platform_admins` table) see a new Businesses
   area on bizoftph.com: list of businesses (status, balance, next due), per-business bill history,
   settings. No business's own staff (admin, accounting, ...) can see it.
2. **Flat monthly fee per business**, set by Bizoft staff. One bill per business per month,
   generated automatically. Bizoft staff record payments by hand (cash / GCash / bank + reference),
   which marks the bill paid.
3. **Grace then lockout.** Bill has a due date; after it, a grace period (default 5 days, editable
   per business). During grace, that business's staff see a banner: "Your Bizoft bill is overdue —
   you will be locked out on [date]." After grace, the business is **locked**.
4. **Locked = the business's STAFF cannot use the web app or the phone app** (admin, accounting,
   technician, collector, leader, ...). On login or any page they see a blocking "Pay your Bizoft
   bill" pop-up with amount due and Bizoft's payment details (GCash / bank). Nothing else works.
   The lock must be enforced on the server/database, not only hidden in the UI.
5. When Bizoft staff record the payment, the business is **unlocked immediately**.
6. Bizoft staff can also **lock / unlock a business by hand**.
7. **The business's customers are NOT locked** (user chose option A). They can log in, see bills,
   pay, upload proof. Their monthly billing, reminders and SMS keep running. They never see anything
   about the Bizoft bill.
8. **Customers are not punished for the lockout**: while their business is locked, the automatic
   customer disconnection / termination for that business is paused (their payments sit "pending"
   because no accounting staff can verify them). After unlock, the business's staff get a short
   window before automation resumes (builder picks a sensible number, e.g. 3 days) so they can clear
   the pending payments.
9. **Per-business logo.** Add a logo to each business. Current `/pkc-logo.webp` = PKC BIZOFT only
   (public site, login, loader, Bizoft area). After sign-in, a business's staff and customers see their
   business's logo (headers, receipts, statements, reports — wherever the logo appears today).
   Businesses without a logo fall back to the Bizoft logo.
10. **New PKC NetLink logo**: Claude draws 2–3 options, the user picks one. That logo becomes
    NetLink's logo on web and the **phone-app icon + splash** (app name stays "PKC NetLink";
    loading screen keeps "POWERED BY BIZOFT"). Ships as a new APK version (per the mobile release
    process).

## Non-goals (for now)

- Fee per subscriber, setup fees, add-ons, automatic penalties / late fees.
- Businesses paying Bizoft online (GCash API) or uploading proof — payment is recorded by Bizoft staff.
- A business seeing its Bizoft bill history inside its own login (only the overdue banner and the
  lock pop-up show billing info).
- Changing the app name.

## Anti-goals (would be failures even if it "works")

- A locked business's customers can't log in or pay, or get disconnected because of the lockout.
- Business staff can still read/write data through the API while "locked".
- A business's staff can see or change Bizoft's billing data or other businesses' data.
- Bizoft staff locking themselves out (platform admins are never locked).

## Approach

One sensible way: build on what exists. `tenants` is already the business table, `platform_admins`
already marks Bizoft staff, and `my_business()` already tells the web and app which business a user
belongs to. Add business-billing tables + a lock state on `tenants`, a nightly job (like the existing
customer billing cron) that makes bills and applies grace/lock, a lock check inside the existing
staff permission checks, and a Bizoft-only page. Rejected: a separate Bizoft billing app/site (more to
host and log into, no shared lock check); UI-only lock (can be bypassed).

## Already decided

- Who bills whom: Bizoft bills each business; flat monthly fee.
- Lockout: staff only; customers keep working (option A).
- Grace default 5 days, editable per business; warning banner during grace; manual lock/unlock.
- Logos: current logo = Bizoft only; new NetLink logo drawn by Claude, user picks; app icon changes.

## Calls made after the builder check (Claude's calls, user can override)

- **How the lock works:** the lock check goes in the shared staff helper functions, so every staff
  policy is refused. Locked staff stay signed in but can only call one read-only RPC, which returns the
  lock status, amount due and Bizoft's payment details for the pop-up. Service-role jobs (customer
  billing cron, SMS, Messenger bot) keep running. Storage/Realtime are refused for locked staff in the
  same way the tables are.
- **Safe start:** a business with no fee set (fee empty or 0) is never billed and never locked. So
  nothing is locked on day one by accident, and test tenants are left alone.
- **Bizoft payment details** (GCash number/QR, bank) are a platform setting that Bizoft staff edit in
  the Businesses area. Locked staff can read them only through the pop-up RPC.
- **What the pause covers:** for a locked business, automatic customer disconnection, termination and
  any router suspend wait. Customer due dates are not moved. Automation starts again 3 days after unlock.
- **Bills:** a business's first bill is for the month after the fee is set, with no proration. Partial
  payments are recorded. The business unlocks only when no bill is still unpaid past its grace period.
- **Logo surfaces:** the web app (headers, receipts, statements, reports) and the mobile app's in-app
  headers load the logo at runtime through `my_business()`. The app icon and splash use the NetLink logo
  built into the APK. Emails, SMS, push notifications and the Messenger bot stay as they are.

## User answers 2026-12-10

- **Payment details (testing):** the pop-up uses the same GCash QR and number PKC uses today. Bizoft
  staff can swap in Bizoft's own details later in the Businesses area, with no code change.
- **Fee:** the user asked Claude to propose one. Starting point is ₱2,500/month flat for PKC NetLink,
  with the first bill for January 2027 (made Jan 1, due Jan 10, locked after Jan 15). Bizoft staff can
  change it any time. Status: Claude's proposal, not yet confirmed by the user.

## Left to the builder

- Table/column names, which day of the month the bill is made and its due date (sensible default:
  bill on the 1st, due the 10th; editable per business).
- How the lock check is wired into existing RLS/helper functions and API routes.
- Exact pop-up / banner / Businesses page layout (follow the existing staff page style).
- Where logos are stored (Supabase storage vs. public folder) and the upload UI for Bizoft staff.
- Tests: DB tests in the style of `supabase/tests/*.mjs` covering lock, unlock, customers unaffected,
  automation pause, cross-business isolation.
