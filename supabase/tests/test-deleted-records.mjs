// Delete with history (PKC 2026-12-11): every delete keeps a copy with who / when / why,
// staff may delete only their own entries from the last 24 hours, admins anything
// (the server checks the admin password first), and an admin can restore.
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
  create table if not exists public.staff_referral_rewards (id uuid primary key default gen_random_uuid(), tenant_id uuid, staff_user_id uuid, client_id uuid, amount numeric, status text);
`)
await applyMigrations(db, [
  ...(process.env.MIGRATIONS || '20261009220000_bill_payments.sql').split(',').filter(Boolean),
  '20261103090000_cash_expenses_profit.sql',
  '20261128150000_collector_cash.sql',
  '20261130190000_collector_remittance.sql',
  '20261211200000_deleted_records.sql',
])
await seed(db)

const ADMIN = 'b0000000-0000-0000-0000-0000000000aa'
const COL = 'e0000000-0000-0000-0000-000000000001'
await db.exec(`
  insert into auth.users (id, email) values ('${ADMIN}', 'admin@pkc.test'), ('${COL}', 'col@pkc.test');
  insert into public.tenant_users (user_id, tenant_id, role) values ('${ADMIN}', '${ID.tenant}', 'admin'), ('${COL}', '${ID.tenant}', 'collector');
`)

const q = async (sql, params) => (await db.query(sql, params)).rows
const one = async (sql, params) => (await q(sql, params))[0]
const as = (user, sql, params) => asUser(db, user, () => db.query(sql, params))
const del = async (actor, table, id, reason = 'mistake', note = null, admin = false) =>
  (await one(`select public.delete_record_as($1, $2, $3, $4, $5, $6) r`, [actor, table, id, reason, note, admin])).r
const restore = async (actor, deletedId) => (await one(`select public.restore_record_as($1, $2) r`, [actor, deletedId])).r
const count = async (table, id) => (await one(`select count(*)::int n from public.${table} where id = $1`, [id])).n

const expense = async (by, hoursAgo = 0) =>
  (await one(`insert into public.expenses (tenant_id, expense_date, category, description, amount, paid_from, created_by, created_at)
     values ($1, current_date, 'Other', 'Test', 100, 'Cash', $2, now() - make_interval(hours => $3)) returning id`, [ID.tenant, by, hoursAgo])).id

section('1. Reasons and who can delete')
await t('a reason is required', async () => {
  const id = await expense(ID.acc)
  await rejects(() => del(ID.acc, 'expenses', id, ''), /reason/i)
  await rejects(() => del(ID.acc, 'expenses', id, 'other', '  '), /reason/i)
  eq(await count('expenses', id), 1)
})
await t('staff can delete their own entry from today, and a copy is kept', async () => {
  const id = await expense(ID.acc)
  const r = await del(ID.acc, 'expenses', id, 'test', 'typo')
  eq(await count('expenses', id), 0)
  const log = await one(`select * from public.deleted_records where id = $1`, [r.deleted_id])
  eq(log.table_name, 'expenses'); eq(log.reason, 'test'); eq(log.note, 'typo')
  eq(log.deleted_by_email, 'acc@pkc.test'); eq(log.deleted_by_role, 'accounting')
  eq(Number(log.snapshot.amount), 100)
  eq(log.tenant_id, ID.tenant)
})
await t('staff cannot delete someone else\'s entry', async () => {
  const id = await expense(ADMIN)
  await rejects(() => del(ID.acc, 'expenses', id), /your own|last 24 hours/i)
  eq(await count('expenses', id), 1)
})
await t('staff cannot delete their own entry older than 24 hours', async () => {
  const id = await expense(ID.acc, 30)
  await rejects(() => del(ID.acc, 'expenses', id), /24 hours/)
})
await t('an admin (password checked by the server) can delete anything', async () => {
  const id = await expense(ID.acc, 300)
  await del(ADMIN, 'expenses', id, 'duplicate', null, true)
  eq(await count('expenses', id), 0)
})
await t('the admin path is refused for someone who is not an admin', async () => {
  const id = await expense(ID.acc, 300)
  await rejects(() => del(ID.acc, 'expenses', id, 'mistake', null, true), /admin/i)
})
await t('staff of another business cannot delete', async () => {
  const id = await expense(ID.acc)
  await rejects(() => del(ID.acc2, 'expenses', id), /not found|your own/i)
})
await t('an unknown table is refused', async () => {
  await rejects(() => del(ADMIN, 'clients', ID.c1, 'test', null, true), /cannot be deleted here/i)
})

section('2. The browser cannot call it')
await t('a signed-in staff cannot run delete_record_as or restore directly', async () => {
  const id = await expense(ID.acc)
  await rejects(() => as(ID.acc, `select public.delete_record_as($1, 'expenses', $2, 'test', null, true)`, [ADMIN, id]), /permission denied/)
  eq(await count('expenses', id), 1)
})
await t('staff cannot write the log; admin and accounting can read their own business only', async () => {
  await rejects(() => as(ID.acc, `insert into public.deleted_records (tenant_id, table_name, record_id, reason) values ($1, 'x', gen_random_uuid(), 'test')`, [ID.tenant]), /permission denied|row-level/)
  ok((await as(ID.acc, `select count(*)::int n from public.deleted_records`)).rows[0].n > 0, 'accounting sees them')
  eq((await as(ID.acc2, `select count(*)::int n from public.deleted_records`)).rows[0].n, 0)
  eq((await as(COL, `select count(*)::int n from public.deleted_records`)).rows[0].n, 0)
})

section('3. Money stays right')
const B1 = await addBill(db, { client: ID.c1, billId: 'DEL-001', amount: 750, dueOffset: 5 })
const payment = async (receipt = null, by = ID.acc) =>
  (await one(`insert into public.payments (tenant_id, client_id, billing_id, amount_paid, payment_date, payment_method, receipt_number, recorded_by)
     values ($1, $2, $3, 750, current_date, 'Cash', $4, $5) returning id`, [ID.tenant, ID.c1, B1, receipt, by])).id
const billStatus = async () => (await one(`select status from public.billing where id = $1`, [B1])).status
await t('deleting a payment puts the bill back to unpaid', async () => {
  const p = await payment()
  eq(await billStatus(), 'Paid')
  await del(ID.acc, 'payments', p, 'mistake')
  ok(['Unpaid', 'Overdue'].includes(await billStatus()), await billStatus())
})
await t('a payment with a receipt number is admin-only', async () => {
  const p = await payment('OR-1')
  await rejects(() => del(ID.acc, 'payments', p), /admin/i)
  const r = await del(ADMIN, 'payments', p, 'test', null, true)
  ok(['Unpaid', 'Overdue'].includes(await billStatus()))
  globalThis.restoreMe = r.deleted_id
})
await t('restore brings the payment back and the bill back to paid', async () => {
  const r = await restore(ADMIN, globalThis.restoreMe)
  eq(await billStatus(), 'Paid')
  const log = await one(`select restored_at, restored_by_email from public.deleted_records where id = $1`, [globalThis.restoreMe])
  ok(log.restored_at); eq(log.restored_by_email, 'admin@pkc.test')
  ok(r.ok)
})
await t('restore twice is refused; only admins restore', async () => {
  await rejects(() => restore(ADMIN, globalThis.restoreMe), /already restored/i)
  const id = await expense(ID.acc)
  const r = await del(ID.acc, 'expenses', id, 'test')
  await rejects(() => restore(ID.acc, r.deleted_id), /admin/i)
})
await t('restore does not fire insert triggers again (no repeat SMS / push)', async () => {
  await db.exec(`create table if not exists public._trigger_hits (n int);
    create or replace function public._count_hit() returns trigger language plpgsql as $$ begin insert into public._trigger_hits values (1); return new; end $$;
    create trigger zz_count_hit after insert on public.expenses for each row execute function public._count_hit();`)
  const id = await expense(ID.acc)
  const r = await del(ID.acc, 'expenses', id, 'test')
  await restore(ADMIN, r.deleted_id)
  eq((await one(`select count(*)::int n from public._trigger_hits`)).n, 1, 'only the first insert')
  eq(await count('expenses', id), 1)
  await db.exec(`drop trigger zz_count_hit on public.expenses`)
})
await t('a bill with payments cannot be deleted; an empty bill can, by an admin only', async () => {
  await rejects(() => del(ADMIN, 'billing', B1, 'test', null, true), /payment/i)
  const B2 = await addBill(db, { client: ID.c3, billId: 'DEL-002', amount: 500, dueOffset: 5 })
  await rejects(() => del(ID.acc, 'billing', B2, 'test'), /admin/i)
  await del(ADMIN, 'billing', B2, 'duplicate', null, true)
  eq(await count('billing', B2), 0)
})

section('4. Collector cash and remittances')
const sub = async (opts = {}) =>
  (await one(`insert into public.payment_submissions (tenant_id, client_id, user_id, billing_id, amount_claimed, payment_method, payment_date, status, collected_by, remittance_id, created_at)
     values ($1, $2, $3, $4, 750, 'Cash', current_date, $5, $6, $7, now()) returning id`,
    [ID.tenant, ID.c1, ID.u1, B1, opts.status ?? 'Pending', opts.by ?? COL, opts.remit ?? null])).id
await t('a collector can delete their own pending cash entry from today', async () => {
  const s = await sub()
  await del(COL, 'payment_submissions', s, 'mistake')
  eq(await count('payment_submissions', s), 0)
})
await t('remitted cash is admin-only', async () => {
  const rem = (await one(`insert into public.collector_remittances (tenant_id, collector_id, amount, payments, status) values ($1, $2, 750, 1, 'received') returning id`, [ID.tenant, COL])).id
  const s = await sub({ remit: rem })
  await rejects(() => del(COL, 'payment_submissions', s), /admin/i)
  globalThis.rem = rem; globalThis.remSub = s
})
await t('deleting a remittance un-links its cash; restore links it again', async () => {
  await rejects(() => del(COL, 'collector_remittances', globalThis.rem), /admin/i)
  const r = await del(ADMIN, 'collector_remittances', globalThis.rem, 'test', null, true)
  eq((await one(`select remittance_id from public.payment_submissions where id = $1`, [globalThis.remSub])).remittance_id, null)
  await restore(ADMIN, r.deleted_id)
  eq((await one(`select remittance_id from public.payment_submissions where id = $1`, [globalThis.remSub])).remittance_id, globalThis.rem)
})
await t('an approved proof cannot be deleted on its own', async () => {
  const s = await sub({ status: 'Verified' })
  await db.exec(`update public.payment_submissions set payment_id = (select id from public.payments limit 1) where id = '${s}'`)
  await rejects(() => del(ADMIN, 'payment_submissions', s, 'test', null, true), /payment instead/i)
})

summary()
