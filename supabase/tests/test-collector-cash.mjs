// Collectors take cash house to house: they send it with a receipt photo, it waits in
// Payment verification, and only another accounting/admin staff can check it.
import { createDb, asUser } from './lib.mjs'
import { applyMigrations } from './migrate.mjs'
import { ID, seed, addBill } from './seed.mjs'
import { t, rejects, eq, ok, section, summary } from './kit.mjs'

const { db } = await createDb()
await db.exec(`alter table public.clients add column if not exists billing_schedule text; create table if not exists public.collection_visits (id uuid primary key default gen_random_uuid(), client_id uuid, outcome text, visited_at timestamptz default now())`)
await db.exec(`
  create table if not exists public.profiles (id uuid primary key, email text, role text);
  create table if not exists public.user_profiles (user_id uuid primary key, full_name text, purok text, mobile_number text);
  alter table auth.users add column if not exists raw_user_meta_data jsonb;
  alter table public.user_profiles add column if not exists employee_number text, add column if not exists approval_status text, add column if not exists date_hired date;
`)
await applyMigrations(db, [
  ...(
    process.env.MIGRATIONS ||
    '20261009220000_bill_payments.sql,20261009230000_referral_payouts.sql,20261012200000_install_needs_plan_billing_day.sql,20261013170000_billing_grace_termination.sql,20261013190000_billing_schedule_final.sql,20261014085900_billing_day_new_installs_on_the_1st.sql,20261014090000_billing_video_schedule.sql,20261017090000_bill_the_install_month.sql,20261017110000_disconnection_push.sql,20261020090000_billing_day_15_25_and_more_pushes.sql,20261020110000_billing_review_fixes.sql,20261020120000_pending_payment_hold_3_days.sql,20261020130000_pending_hold_tied_to_bill.sql'
  ).split(',').filter(Boolean),
  '20261128150000_collector_cash.sql',
  '20261128160000_collector_name_trusted.sql',
  '20261128180000_user_profiles_lock.sql',
  '20261220130000_collector_open_bills_schedule.sql',
  '20261230024807_collector_list_keeps_due_bills.sql',
])
await seed(db)

const COL = 'e0000000-0000-0000-0000-000000000001'
const COL2 = 'e0000000-0000-0000-0000-000000000002' // collector of the other business
await db.exec(`
  insert into auth.users (id, email, raw_user_meta_data) values
    ('${COL}', 'col@pkc.test', '{"full_name":"Juan Collector"}'), ('${COL2}', 'col2@pkc.test', '{}');
  insert into public.tenant_users (user_id, tenant_id, role) values
    ('${COL}', '${ID.tenant}', 'collector'), ('${COL2}', '${ID.tenant2}', 'collector');
`)

const q = async (sql, params) => (await db.query(sql, params)).rows
const one = async (sql, params) => (await q(sql, params))[0]
const as = (user, sql, params) => asUser(db, user, () => db.query(sql, params))
const proof = (user = COL, client = ID.c1) => `${user}/${client}/1-receipt.jpg`
const send = async (user, bill, amount, opts = {}) =>
  (await as(user, `select public.collector_submit_cash($1, $2, $3, $4, $5, $6, null, $7) r`, [
    bill, amount, opts.paidBy ?? 'his wife', opts.proof ?? proof(user), opts.lat ?? 7.45, opts.lng ?? 125.8, opts.ref ?? null,
  ])).rows[0].r
const list = async (user, search = null) => (await as(user, `select * from public.collector_open_bills($1)`, [search])).rows

const B1 = await addBill(db, { client: ID.c1, billId: 'SAM-001', amount: 750, dueOffset: -2 })
const B3 = await addBill(db, { client: ID.c3, billId: 'SAM-003', amount: 750, dueOffset: 5 })

section('1. The unpaid list')
await t('a collector sees the unpaid bills of their business, with what is owed', async () => {
  const rows = await list(COL)
  ok(rows.some((r) => r.bill_id === 'SAM-001' && Number(r.balance) === 750 && r.customer_name === 'Active Customer'), JSON.stringify(rows))
  eq(rows.length, 2)
})
await t('search by name narrows it', async () => {
  const rows = await list(COL, 'other')
  eq(rows.map((r) => r.bill_id).join(','), 'SAM-003')
})
await t('the other business and customers see nothing', async () => {
  eq((await list(COL2)).length, 0)
  eq((await list(ID.u1)).length, 0)
})

section('2. Sending collected cash')
let S1
await t('the collector sends it; it waits for Accounting, marked as theirs', async () => {
  const r = await send(COL, B1, 750, { ref: 'f0000000-0000-0000-0000-000000000001' })
  S1 = r.id
  const s = await one(`select status, payment_method, collected_by, paid_by, latitude, user_id from public.payment_submissions where id = $1`, [S1])
  eq(s.status, 'Pending'); eq(s.payment_method, 'Cash'); eq(s.collected_by, COL); eq(s.paid_by, 'his wife')
  eq(s.user_id, ID.u1) // shows as pending in the customer's own app
  eq(Number((await one(`select count(*) n from public.payments where billing_id = $1`, [B1])).n), 0) // not paid yet
})
await t('sending the same one again (lost signal) does not make a second', async () => {
  const r = await send(COL, B1, 750, { ref: 'f0000000-0000-0000-0000-000000000001' })
  eq(r.id, S1); eq(r.repeat, true)
})
await t('the bill shows the payment waiting, so it cannot be collected twice', async () => {
  const row = (await list(COL)).find((r) => r.bill_id === 'SAM-001')
  eq(Number(row.pending), 750)
  await rejects(() => send(COL, B1, 100), /already waiting for Accounting/)
})
await t('more than is owed, no photo, a photo of another customer, or no payer are refused', async () => {
  await rejects(() => send(COL, B3, 800, { proof: proof(COL, ID.c3) }), /Only PHP 750.00 is left/)
  await rejects(() => send(COL, B3, 750, { proof: '' }), /photo of the signed receipt/)
  await rejects(() => send(COL, B3, 750, { proof: proof(COL, ID.c1) }), /does not belong/)
  await rejects(() => send(COL, B3, 750, { proof: proof(COL, ID.c3), paidBy: ' ' }), /who paid/)
})
await t('a collector of another business or a customer cannot send', async () => {
  await rejects(() => send(COL2, B3, 750, { proof: proof(COL2, ID.c3) }), /Only collectors/)
  await rejects(() => send(ID.u3, B3, 750, { proof: proof(ID.u3, ID.c3) }), /Only collectors/)
})
await t('nobody can fake collection fields by inserting directly', async () => {
  await rejects(
    () => as(ID.u3, `insert into public.payment_submissions (client_id, user_id, billing_id, amount_claimed, payment_method, status, collected_by)
      values ($1, $2, $3, 750, 'Cash', 'Pending', $4)`, [ID.c3, ID.u3, B3, COL]),
    /collector screen/,
  )
})

section('3. Accounting double-checks it')
await t('the collector cannot verify cash they collected', async () => {
  await db.exec(`update public.tenant_users set role = 'admin' where user_id = '${COL}'`)
  await rejects(() => q(`select public.verify_payment_submission_as($1, $2)`, [S1, COL]), /collected yourself/)
  await db.exec(`update public.tenant_users set role = 'collector' where user_id = '${COL}'`)
})
await t('accounting verifies it and the bill is paid', async () => {
  await q(`select public.verify_payment_submission_as($1, $2)`, [S1, ID.acc])
  eq((await one(`select status from public.payment_submissions where id = $1`, [S1])).status, 'Verified')
  eq(Number((await one(`select coalesce(sum(amount_paid), 0) s from public.payments where billing_id = $1`, [B1])).s), 750)
  ok(!(await list(COL)).some((r) => r.bill_id === 'SAM-001'), 'paid bill left the list')
})
await t('the collection details cannot be changed afterwards', async () => {
  await rejects(() => q(`update public.payment_submissions set paid_by = 'someone else' where id = $1`, [S1]), /cannot be changed/)
})
await t('the collector sees their own history with the result', async () => {
  const rows = (await as(COL, `select bill_id, status, amount from public.my_collections(7)`)).rows
  eq(rows.length, 1); eq(rows[0].status, 'Verified')
  eq((await as(ID.u1, `select * from public.my_collections(7)`)).rows.length, 0)
})

section('4. Cash not handed in')
await t('cash still waiting from yesterday shows up for the morning email', async () => {
  const r = await send(COL, B3, 750, { proof: proof(COL, ID.c3) })
  eq((await q(`select * from public.collector_cash_not_handed_in()`)).length, 0) // today is fine
  await db.exec(`update public.payment_submissions set created_at = now() - interval '1 day' where id = '${r.id}'`)
  const rows = await q(`select collector, payments, amount from public.collector_cash_not_handed_in()`)
  eq(rows.length, 1); eq(rows[0].collector, 'Juan Collector'); eq(Number(rows[0].amount), 750)
})

section('5. Staff ID and approval are admin-only')
await t('a user can edit their name but not their staff ID or approval', async () => {
  await db.exec(`grant select, insert, update on public.user_profiles to authenticated`)
  await db.exec(`insert into public.user_profiles (user_id, full_name, employee_number, approval_status) values ('${COL}', 'Juan', 'COL-0001', 'approved')`)
  await as(COL, `update public.user_profiles set full_name = 'Juan D.' where user_id = $1`, [COL])
  await rejects(() => as(COL, `update public.user_profiles set employee_number = 'ADM-0001' where user_id = $1`, [COL]), /set by an admin/)
  await rejects(() => as(COL, `update public.user_profiles set approval_status = 'approved', date_hired = current_date where user_id = $1`, [COL]), /set by an admin/)
  await rejects(() => as(ID.u3, `insert into public.user_profiles (user_id, approval_status) values ($1, 'approved')`, [ID.u3]), /set by an admin/)
  await as(ID.u1, `insert into public.user_profiles (user_id, full_name) values ($1, 'New')`, [ID.u1])
})

section('A long list')
await db.query(`with c as (
    insert into public.clients (id, tenant_id, customer_name, plan_name, account_status, area)
    select gen_random_uuid(), $1, 'Later ' || g, 'G1_P750', 'Active', 'Area A' from generate_series(1, 320) g returning id)
  insert into public.billing (tenant_id, client_id, bill_id, status, bill_type, bill_date, due_date, amount_due, original_amount, final_amount)
  select $1, id, 'LATER-' || id, 'Unpaid', 'Monthly', current_date, current_date + 30, 750, 750, 750 from c`, [ID.tenant])
const lateClient = (await one(`insert into public.clients (id, tenant_id, customer_name, plan_name, account_status, area)
  values (gen_random_uuid(), $1, 'Late Customer', 'G1_P750', 'Active', 'Zone Z') returning id`, [ID.tenant])).id
await addBill(db, { client: lateClient, billId: 'LATE-Z', amount: 750, dueOffset: -4 })
await t('an app that asks for 300 still gets every overdue customer, in area order', async () => {
  const rows = (await as(COL, `select * from public.collector_open_bills(null, 300)`)).rows
  eq(rows.length, 300)
  ok(rows.some((r) => r.bill_id === 'LATE-Z'), 'the overdue customer in the last area is missing')
  ok(rows.findIndex((r) => r.area === 'Area A') < rows.findIndex((r) => r.area === 'Zone Z'), 'area order')
})
await t('asking for 1000 gives the whole list, and never another business', async () => {
  const mine = (await as(COL, `select * from public.collector_open_bills(null, 1000)`)).rows
  ok(mine.length > 320, `${mine.length} rows`)
  const other = (await as(COL2, `select * from public.collector_open_bills(null, 1000)`)).rows
  eq(other.filter((r) => /^LATE/.test(r.bill_id)).length, 0)
})

summary()
