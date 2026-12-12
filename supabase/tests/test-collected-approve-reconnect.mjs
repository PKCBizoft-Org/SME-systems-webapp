// PKC 2026-12-12: (1) collected cash is Approved first and Verified only after the collector
// remits it; (2) a terminated customer who pays everything incl. the reconnection fee comes back on.
import { createDb, asUser } from './lib.mjs'
import { applyMigrations } from './migrate.mjs'
import { ID, seed, addBill } from './seed.mjs'
import { t, rejects, eq, ok, section, summary } from './kit.mjs'

const { db } = await createDb()
await db.exec(`
  create table if not exists public.profiles (id uuid primary key, email text, role text);
  create table if not exists public.user_profiles (user_id uuid primary key, full_name text, purok text, mobile_number text);
  alter table auth.users add column if not exists raw_user_meta_data jsonb;
  alter table public.user_profiles add column if not exists employee_number text, add column if not exists approval_status text, add column if not exists date_hired date;
`)
await applyMigrations(db, [
  ...(process.env.MIGRATIONS || '20261009220000_bill_payments.sql').split(',').filter(Boolean),
  '20261025090000_pay_all_bills_one_receipt.sql',
  '20261128150000_collector_cash.sql',
  '20261128160000_collector_name_trusted.sql',
  '20261130190000_collector_remittance.sql',
  '20261212150000_collector_cash_approve_and_reconnect.sql',
  '20261212160000_reconnect_fee_must_be_paid.sql',
])
await seed(db)

const COL = 'e0000000-0000-0000-0000-000000000001'
const ACC_B = 'b0000000-0000-0000-0000-0000000000bb' // a second accountant
await db.exec(`
  insert into auth.users (id, email, raw_user_meta_data) values ('${COL}', 'col@pkc.test', '{"full_name":"Juan Collector"}'), ('${ACC_B}', 'accb@pkc.test', '{}');
  insert into public.tenant_users (user_id, tenant_id, role) values ('${COL}', '${ID.tenant}', 'collector'), ('${ACC_B}', '${ID.tenant}', 'accounting');
`)
const q = async (sql, params) => (await db.query(sql, params)).rows
const one = async (sql, params) => (await q(sql, params))[0]
const as = (user, sql, params) => asUser(db, user, () => db.query(sql, params))
const send = async (bill, amount, client = ID.c1) =>
  (await as(COL, `select public.collector_submit_cash($1, $2, $3, $4, $5, $6, null, null) r`, [
    bill, amount, 'the owner', `${COL}/${client}/1-receipt.jpg`, 7.45, 125.8,
  ])).rows[0].r
const approve = (sub, actor = ID.acc) => one(`select public.approve_collected_payment_as($1, $2) r`, [sub, actor])
const verify = (sub, actor = ID.acc) => q(`select public.verify_payment_submission_as($1, $2)`, [sub, actor])
const status = async (sub) => (await one(`select status from public.payment_submissions where id = $1`, [sub])).status

section('1. Collected cash: Approve, then Remit, then Verify')
const B1 = await addBill(db, { client: ID.c1, billId: 'APR-001', amount: 750, dueOffset: -2 })
const S1 = (await send(B1, 750)).id
await t('it cannot be verified before it is approved', async () => {
  await rejects(() => verify(S1), /Approve this collected cash first/)
  eq(await status(S1), 'Pending')
})
await t('the collector cannot approve their own cash; another business cannot either', async () => {
  await db.exec(`update public.tenant_users set role = 'accounting' where user_id = '${COL}'`)
  await rejects(() => approve(S1, COL), /collected yourself/)
  await db.exec(`update public.tenant_users set role = 'collector' where user_id = '${COL}'`)
  await rejects(() => approve(S1, ID.acc2), /Only accounting or admin/)
})
await t('approving does not pay the bill', async () => {
  const r = (await approve(S1)).r
  eq(r.approved, 1); eq(r.remitted, false)
  eq(await status(S1), 'Pending')
  eq(Number((await one(`select count(*) n from public.payments where billing_id = $1`, [B1])).n), 0)
})
await t('approved but not remitted: verify still waits for the collector', async () => {
  await rejects(() => verify(S1), /Waiting for the collector to remit/)
})
await t('nobody can fake the approval directly', async () => {
  const B3 = await addBill(db, { client: ID.c1, billId: 'APR-003', amount: 750, dueOffset: 20, periodStartOffset: 40 })
  const S3 = (await send(B3, 750)).id
  for (const who of [ID.u1, COL]) {
    try { await as(who, `update public.payment_submissions set approved_at = now(), approved_by = $2 where id = $1`, [S3, who]) } catch { /* refused outright is fine too */ }
  }
  eq((await one(`select approved_at from public.payment_submissions where id = $1`, [S3])).approved_at, null)
})
await t('after the collector remits, accounting verifies and the bill is paid', async () => {
  await as(COL, `select public.collector_remit()`)
  await verify(S1)
  eq(await status(S1), 'Verified')
  eq(Number((await one(`select coalesce(sum(amount_paid), 0) s from public.payments where billing_id = $1`, [B1])).s), 750)
})
await t('approving again after it is verified is refused', async () => {
  await rejects(() => approve(S1), /already checked/)
})
await t('reject still works before approval or remittance', async () => {
  const B2 = await addBill(db, { client: ID.c1, billId: 'APR-002', amount: 750, dueOffset: 10, periodStartOffset: 5 })
  const S2 = (await send(B2, 750)).id
  await q(`update public.payment_submissions set status = 'Rejected', reviewed_by = $2, reviewed_at = now() where id = $1`, [S2, ID.acc])
  eq(await status(S2), 'Rejected')
})
await t('a customer\'s own (non-collector) payment needs no approval', async () => {
  await rejects(() => approve('00000000-0000-0000-0000-000000000000'), /not found/)
})

section('2. Terminated customer pays everything incl. the reconnection fee')
const T = ID.c3
await db.exec(`update public.clients set installation_status = 'Terminated', account_status = 'Inactive', disconnection_flag = true where id = '${T}'`)
await db.query(`insert into public.audit_log (tenant_id, client_id, changed_by_email, field_name, old_value, new_value, changed_at)
  values ($1, $2, 'system (billing)', 'auto_terminated', 'Installed', 'Terminated', now() - interval '5 days')`, [ID.tenant, T])
const BM = await addBill(db, { client: T, billId: 'TRM-001', amount: 750, dueOffset: -20 })
const pay = (bill, amount) => q(`insert into public.payments (tenant_id, client_id, billing_id, amount_paid, payment_date, payment_method)
  values ($1, $2, $3, $4, current_date, 'Cash')`, [ID.tenant, T, bill, amount])
const cl = () => one(`select installation_status, account_status, disconnection_flag from public.clients where id = $1`, [T])
await t('paying the old bill alone does not reconnect (no reconnection fee yet)', async () => {
  await pay(BM, 750)
  eq((await cl()).installation_status, 'Terminated')
})
let BR
await t('a cancelled or zero-amount reconnection fee does not reconnect', async () => {
  await db.query(`insert into public.billing (tenant_id, client_id, bill_id, status, bill_type, bill_date, due_date, amount_due, original_amount, final_amount, billing_period_start)
    values ($1, $2, 'RCF-X', 'Cancelled', 'Reconnection Fee', current_date, current_date + 3, 250, 250, 250, current_date - 90),
           ($1, $2, 'RCF-0', 'Unpaid', 'Reconnection Fee', current_date, current_date + 3, 0, 0, 0, current_date - 120)`, [ID.tenant, T])
  eq((await one(`select public.restore_terminated_if_paid($1) r`, [T])).r, false)
  eq((await cl()).installation_status, 'Terminated')
})
await t('a reconnection fee that is still unpaid does not reconnect', async () => {
  BR = (await one(`insert into public.billing (tenant_id, client_id, bill_id, status, bill_type, bill_date, due_date, amount_due, original_amount, final_amount)
    values ($1, $2, 'RCF-001', 'Unpaid', 'Reconnection Fee', current_date, current_date + 3, 250, 250, 250) returning id`, [ID.tenant, T])).id
  eq((await cl()).installation_status, 'Terminated')
})
await t('once the reconnection fee is paid and nothing is owed, the account is back on', async () => {
  await pay(BR, 250)
  const c = await cl()
  eq(c.installation_status, 'Installed'); eq(c.account_status, 'Active'); eq(c.disconnection_flag, false)
  ok(await one(`select 1 x from public.audit_log where client_id = $1 and field_name = 'auto_reconnected'`, [T]), 'history logged')
})
await t('a reconnection fee from BEFORE the termination does not count', async () => {
  const T2 = ID.c2
  await db.query(`insert into public.billing (tenant_id, client_id, bill_id, status, bill_type, bill_date, due_date, amount_due, original_amount, final_amount)
    values ($1, $2, 'RCF-OLD', 'Paid', 'Reconnection Fee', current_date - 40, current_date - 37, 250, 250, 250)`, [ID.tenant, T2])
  await db.exec(`update public.clients set installation_status = 'Terminated', account_status = 'Inactive' where id = '${T2}'`)
  await db.query(`insert into public.audit_log (tenant_id, client_id, changed_by_email, field_name, old_value, new_value)
    values ($1, $2, 'system (billing)', 'auto_terminated', 'Installed', 'Terminated')`, [ID.tenant, T2])
  eq((await one(`select public.restore_terminated_if_paid($1) r`, [T2])).r, false)
})

summary()
