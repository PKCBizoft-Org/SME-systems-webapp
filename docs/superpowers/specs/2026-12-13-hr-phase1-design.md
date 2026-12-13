# HR Phase 1: staff pay profile, cash advances, semi-monthly payroll, field tools

Date: 2026-12-13. Status: APPROVED 2026-12-13 (user: "just do what is right").

## Intent and why

PKC NetLink (first tenant, under 20 staff) asked for an HR module next. It is also a Bizoft selling point for
other small businesses. Phase 1 turns data Bizoft already collects (attendance time-ins, staff list, inventory)
into the things a small Philippine business does by hand every payday: work out each person's pay for the
15th and the 30th, take off cash advances (bale), hand out a payslip, and know which technician has which
splicer.

PKC answers (2026-12-13): monthly salaries paid half on the 15th and half on the 30th; they do NOT remit
SSS/PhilHealth/Pag-IBIG yet; cash advances are given to Regular staff only; tools to track are fiber splicing
and other field tools.

PKC round-2 answers (2026-12-13): the business runs Monday to Sunday and each staff member has one day off a
week; cutoffs 1st-15th and 16th-30th; no overtime, holiday pay or 13th month until the business is registered;
cash advance cap = 30% of salary; yes, lost/damaged tools may be charged to the technician.

## Goals

1. Staff pay profile: employment status, monthly rate, optional government ID numbers.
2. Cash advances: request (by staff in the app, or entered by accounting), approve, release, repaid by
   automatic payroll deductions. Regular staff only.
3. Payroll run per cutoff, computed in the database from attendance and advances, editable as a draft,
   then finalized (frozen) and marked paid. Payslips on web (printable) and in the staff app.
4. Field tool custody: tools list, sign-out / return, who has what, overdue and lost/damaged records.
5. Works on web (admin, accounting, Stockman) and in the staff mobile app (and the iPhone web build).

## Non-goals (Phase 1)

- Automatic SSS / PhilHealth / Pag-IBIG / withholding-tax computation. A per-business setting
  `contributions_enabled` exists (off for PKC); while off, nothing is shown. When on, Phase 1 only offers them
  as named manual deduction lines. Real tables come later.
- Leave requests, 13th-month computation, overtime and holiday premium pay (all can be added as manual
  adjustment lines on a draft), bank / GCash payout files, the Money/profit page (payroll is not posted there
  yet), training certificates, hiring, offboarding.

## Anti-goals (would be a failure even if it works)

- Pay deducted automatically for a lost or damaged tool. Philippine labor rules allow it only after due
  process and the employee's written consent; Bizoft records, it never auto-charges.
- Staff seeing other people's pay, or seeing a draft that later changes.
- A finalized payroll changing after the fact (corrections go in the next payroll as adjustments).
- Bizoft looking like it endorses skipping government contributions: the payroll settings page shows one
  plain line that SSS, PhilHealth and Pag-IBIG are required by law.

## Constraints and existing system

- Supabase Postgres with RLS; business logic in SQL functions (billing, approvals, remittances follow this).
  DB tests run with `npm run test:db` (`supabase/tests/run.mjs`).
- Multi-tenant: every new table has `tenant_id`; staff are linked to a tenant like today.
- Staff records: `user_profiles` (has `employee_number`, `date_hired`). Roles in use: admin, accounting,
  technician, collector, inventory (Stockman).
- Attendance: `attendance_logs` (kind in/out, method qr/field/office, `work_day` date, `at`), tenant
  `work_start` time; the punch function already marks "late" against `work_start`. There is no work end time,
  no workday calendar and no holidays yet.
- Plan gating: `feature_catalog()` + `feature_routes` + `tenant_has_feature()`. Add feature `hr`.
- Inventory: `inventory_items`; `inventory_serials` is for customer equipment (deployed to a client and stays)
  and is not reused for tools.
- Times are Asia/Manila. Money is numeric, rounded to the centavo.
- Mobile app: Expo (`C:\pkc-mobile`); release = tag-triggered APK, then re-export the iPhone web build.

## Approaches considered

- **A. Payroll computed in the database (CHOSEN by the user).** One SQL function builds a draft payroll for a
  cutoff from attendance and advances; accounting adjusts; finalize freezes it. Web and app only read saved
  results. Pay math lives in one place and is covered by DB tests, like billing.
- B. Compute in Next.js server code. Rejected: rules split between web and app; app would depend on the web.
- C. Manual entry of days worked. Rejected: ignores attendance, Bizoft's edge; weakest selling point.
- Web only first vs web + app together: the user chose **both in Phase 1**.

## Design

### 1. Settings (per business) - table `hr_settings`

| Setting | Default | Note |
|---|---|---|
| `workdays` | Mon-Sun | the business's open days (PKC: every day); each person's own rest day is on `staff_pay` |
| `work_end` | 17:00 | used only for undertime |
| `annual_workdays` | 313 | daily rate = monthly x 12 / this (6 working days a week, the 7th is the rest day); editable |
| `late_grace_minutes` | 0 | lates under this are ignored |
| `deduct_late` | true | per-minute rate = daily / 8 / 60 |
| `deduct_undertime` | false | |
| `cutoff_mode` | `1-15 / 16-end` | PKC: 1st-15th and 16th-30th. The 31st falls in the second half (my call); paid on the 15th and the 30th (last day in February) |
| `advance_max_pct` | 30 | PKC: unpaid advances of a person (all released + approved + requested) may not pass this % of their MONTHLY rate (my call: monthly, not the half-month pay) |
| `advance_default_installments` | 2 | paydays to repay |
| `contributions_enabled` | false | see non-goals |

Holidays: table `hr_holidays (tenant_id, date, name, kind regular|special)`. A listed holiday is not a workday, so
no absence is counted. Optional: PKC works every day and pays no holiday pay yet, so their list can stay empty.
No premium pay is computed for working a holiday (PKC: not until registered). A "load PH holidays" button is the
builder's call.

### 2. Staff pay profile - table `staff_pay`

Kept separate from `user_profiles` so its RLS can be strict. Columns: `tenant_id, user_id, employment_status
(regular|probationary|contractual), monthly_rate, rest_day (weekday 0-6, required; PKC: one day off a week),
payroll_included (bool, default true), sss_no, philhealth_no,
pagibig_no, tin, updated_at, updated_by`. Read: admin and accounting of the tenant, and the staff member
for their own row. Write: admin and accounting. Edited on the existing staff/users page (web) as a "Pay" section.

### 3. Cash advances - table `cash_advances`

Lifecycle: `requested -> approved -> released -> paid_off`, or `rejected` / `cancelled` (cancel allowed only
before release).

- Staff request in the app (amount, reason, number of paydays to repay, default from settings). Accounting
  can also create one directly (starts as approved).
- The database refuses any advance for staff whose `employment_status` is not `regular`, and any that would
  pass `advance_max_pct` of their monthly rate (PKC: 30%). The app shows the person how much they can still ask for.
- Approve / reject: admin or accounting, with the same approve pattern used elsewhere. Release: records who
  handed the cash and when; only released advances are deducted.
- Per-payday deduction = amount / installments (last one takes the rounding remainder).
- Balance = amount minus deductions in FINALIZED payrolls; reaches zero -> `paid_off`.
- Pushes: accounting on a new request; the staff member on approve / reject / release.

### 4. Payroll - tables `payroll_runs`, `payroll_lines`, `payroll_adjustments`

- `payroll_runs (tenant_id, period_start, period_end, pay_date, status draft|finalized|paid, created_by,
  finalized_by/at, paid_by/at)`, unique per tenant and period.
- `payroll_build(run_id)` (re)computes every line of a DRAFT. It covers staff with `payroll_included` and a
  `staff_pay` row, and keeps manual adjustments on rebuild. Per staff member:
  - base = monthly_rate / 2 (snapshot of the rate is stored on the line)
  - absent days = workdays in the period (business open days minus the person's `rest_day`, minus holidays,
    minus days before `date_hired`) with no `in` punch of any method; absence amount = absent days x daily rate
  - rest-day swap (my call): if someone timed in on their rest day, that cancels one absence in the same
    Monday-Sunday week (they moved their day off). Working the rest day earns nothing extra (PKC: no overtime yet).
  - late minutes = sum over days of (first `in` minus `work_start` minus grace), if `deduct_late`
  - undertime minutes from last `out` vs `work_end`, if `deduct_undertime`; a day with no `out` is treated as
    complete and flagged "no time-out" for accounting to check
  - advance deduction = sum of due installments of released advances, capped so net pay never goes below
    zero; the unpaid part carries to the next payroll
  - adjustments: manual lines `(kind earning|deduction, label, amount, note)`, e.g. field day with no time-in,
    overtime, holiday pay, bonus, contributions, an agreed tool charge
  - gross = base + earnings; net = gross - absence - late - undertime - advance - other deductions
  - each line also stores the list of days counted absent and late, so the payslip can show why
- Accounting can also override the computed absent days per line (with a note); the override survives rebuilds.
- Days not reached yet (built before the period ends, e.g. the 31st, or a draft made early) count as present.
  When the NEXT run is built, absences and lates on those days (after the earlier run's finalize time) are
  added to it automatically as a "previous period correction" line with the dates. (Builder-check call.)
- Hired or leaving mid-period: base is prorated. Workdays before `date_hired` or after `staff_pay.date_left`
  (new, nullable) are deducted at the daily rate, shown as "not yet employed" / "after last day", not as
  absences. Empty `date_hired` = employed all period. (Builder-check call.)
- `staff_pay.attendance_exempt` (default false): such staff are never marked absent or late (office staff who
  never time in). (Builder-check call.)
- If deductions other than the advance push net below zero, net is floored at zero, the line is flagged, and
  the shortfall carries to the next run as a deduction line. Advance installments are skipped first (they
  carry over too). (Builder-check call.)
- Finalize: freezes lines, applies advance deductions to balances, sends each staff member a push
  ("Your payslip for Dec 1-15 is ready"). Mark paid: records payout. No edits after finalize; delete of a
  draft uses the existing delete-with-reason pattern.
- Who: admin and accounting. Staff see only their own lines of finalized runs.

### 5. Payslips

- Web: printable payslip per person plus "print all" for a run (business name, period, pay date, base,
  each deduction with the dates behind it, adjustments, advance balance left, net).
- App: "My pay" screen lists finalized payslips and the staff member's advances (status, balance), with a
  "Request cash advance" button shown to Regular staff only.

### 6. Field tools - tables `tools`, `tool_checkouts`

- `tools (tenant_id, name, inventory_item_id null, tag_code unique per tenant, serial, status
  available|out|damaged|lost|retired, holder_user_id, notes)`. Tag code goes on a sticker and is scanned
  with the existing barcode scanner.
- Sign-out: Stockman or admin scans the tool and picks the technician (web or app). Return: scan, choose
  condition `good | damaged | lost`, optional photo and note. A tool can only be out to one person at a time.
- At sign-out, choose "back today" (default, due = `work_end` that day), "back by <date>", or "keeps it"
  (long-term custody, no due date). Overdue = past its due time; only overdue tools appear on the tools page
  warning and in the existing morning email. (Builder-check call: supports both daily and long-term use.)
- `inventory_item_id` is only a label; signing tools out and in does not change stock counts. (Builder-check call.)
- Damaged / lost: creates an incident on the checkout with the technician's written explanation (entered in
  the app). PKC: yes, the technician may be charged. Nothing is deducted on its own: on the incident,
  accounting presses "Charge to payroll", enters the amount and the number of paydays, ticks "employee agreed
  in writing" and attaches a photo of the signed agreement (both stored). That creates deduction lines on the
  next draft payrolls, labelled with the tool and the incident. The 30% advance cap does not include tool charges.
- App: technicians see "My tools" (what they hold now, since when). Stockman sees the sign-out/return screen.
- Permissions: manage tools = admin + inventory (Stockman); view all = admin, accounting, inventory.

### 7. Gating, audit, release

- New feature `hr` gates all tables and functions above via `feature_routes`; it is in the **Business** plan
  only (user delegated the choice: PKC is on Business; widening to Pro later is easier than taking it away).
- Changes to `staff_pay`, advance status, and payroll finalize/paid are written to the existing audit.
- Web pages under `/accounting/payroll`, `/accounting/advances`, `/inventory/tools` (names are the builder's
  call), added to the existing navigation behind the `hr` feature.
- Mobile: new version with My pay, My tools, Stockman tool screen; then re-export the iPhone web build.

## Tests (DB)

Half-month base; absences with each person's rest day, rest-day swap in the same week; the 31st in the second half; holidays; hire mid-period; lates with grace; no time-out
flag; absence override survives rebuild; advance installments, carry-over when net would go negative,
Regular-only and cap refusals; finalize freezes and updates balances; RLS (staff sees only own finalized
lines; other tenant sees nothing); tool can't be signed out twice.

## Left to the builder

Page and route names, exact layouts, holiday pre-load list, push wording, how the payslip prints, migration
split, and index choices.
