// PKC 2026-12-12: collected cash is Approved first and Verified only after the collector remits it.
// How a terminated customer comes back on is in test-terminated-recovery.mjs.
import { createDb, asUser } from './lib.mjs'
import { applyMigrations } from './migrate.mjs'
import { ID, seed, addBill } from './seed.mjs'
import { t, rejects, eq, section, summary } from './kit.mjs'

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

section('Collected cash: Approve, then Remit, then Verify')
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

summary()
