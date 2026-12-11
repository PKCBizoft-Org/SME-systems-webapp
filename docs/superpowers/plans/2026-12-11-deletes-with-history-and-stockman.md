# Deletes with history + Stockman role (PKC request 2026-12-11)

Approved in chat 2026-12-11 (user: "yes" to the recommendation).

## Rules (as approved)
- Every list gets Delete. A reason is required: Test data / Staff mistake / Duplicate / Other + note.
- Deleted rows leave every normal view. A copy (the whole row as JSON) goes to `deleted_records`
  with who / when / why. The Deleted items page lists them; an admin can Restore.
- Money stays right: deleting a payment re-computes the bill's status and the disconnection flag.
- Admin: deletes anything, with the admin password (same as today's deletes).
- Other staff: only their own entries, made in the last 24 hours, no password.
  Admin-only always: anything remitted, a payment with a receipt number, approved proofs,
  remittances, staff referral rewards, bills.
- Admins see yesterday's deletes in the morning email.
- Delete is on every plan (not feature-gated).
- Stockman = new staff role under Inventory: sees stock, receives (photo proof), releases,
  returns, damaged. Cannot add/edit items or kits, cannot do audits, cannot record adjustments,
  costs hidden on the page (UI only: the item rows are still readable by RLS).

## Phase 1 (this build)
Tables: payments, payment_submissions, expenses, cash_movements, collector_remittances,
collection_visits, staff_referral_rewards, billing (existing bill delete moves to the new log).
Phase 2 (later, same function, add a table entry each): inventory movements (stock must be
reversed), jobs, requests, attendance, outages, messenger leads. Mobile app delete buttons later.

## Design
- Migration `20261211200000_deleted_records.sql`:
  - table `deleted_records` (tenant_id, table_name, record_id, label, snapshot jsonb,
    related jsonb, reason, note, deleted_by, deleted_by_email, deleted_by_role, deleted_at,
    restored_at, restored_by_email). RLS: admin + accounting of the tenant can read; nobody writes.
  - `delete_record_as(p_actor, p_table, p_id, p_reason, p_note, p_admin_checked) returns jsonb`
    (service role only). p_admin_checked = the server checked the admin password.
  - `restore_record_as(p_actor, p_deleted) returns jsonb` (admin only, service role only).
    Re-inserts with the table's user triggers disabled (no repeat SMS/push/plan activation), then
    re-runs the money re-computes.
  - Related rows: payment -> its approved submissions (deleted with it); remittance -> its
    submissions are un-linked (re-linked on restore); bill -> collection visits re-linked on restore.
- Migration `20261211210000_stockman_role.sql`: `inventory_has_access` adds stockman,
  new `inventory_can_manage` (admin/inventory) on item/kit writes + audits, adjustment guard,
  stockman in attendance punch, employee number prefix STK, role permissions, serials/backbone read.
- Web: `/api/records/delete` + `/api/records/restore`; shared `DeleteRecordButton` modal;
  buttons on Money (expenses, cash), client page (payments, bills), remittances, collections,
  verification; `/accounting/deleted` page; morning email line; stockman in users/invite/
  serverSecurity/homeForRole/inventory page.

## Tests
- `supabase/tests/test-deleted-records.mjs` (pglite): staff own<24h ok, other staff refused,
  old refused, remitted refused for staff, admin path ok, reason required, payment delete
  re-computes bill to Unpaid, restore brings payment back and bill back to Paid without firing
  insert triggers, remittance delete un-links + restore re-links, browser cannot call the functions.
- `supabase/tests/test-stockman.mjs`: stockman can insert stock_in movement, cannot insert item,
  cannot insert adjustment, cannot open audits.
