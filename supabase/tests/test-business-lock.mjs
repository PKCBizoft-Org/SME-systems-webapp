// A locked business: its STAFF are refused everywhere (RLS helpers + the PostgREST pre-request hook),
// its customers keep working, and automatic disconnection/termination of its customers waits.
import { createDb, asUser } from './lib.mjs'
import { applyMigrations } from './migrate.mjs'
import { ID, seed, addBill } from './seed.mjs'
import { t, rejects, eq, ok, section, summary } from './kit.mjs'

const { db } = await createDb()
await db.exec(`
  create table if not exists public.platform_admins (user_id uuid primary key, created_at timestamptz default now());
  alter table public.tenants add column if not exists gcash_qr_url text;
  create or replace function public.user_is_global_admin() returns boolean
  language sql stable security definer set search_path = public as $f$
    select exists (select 1 from public.platform_admins pa where pa.user_id = auth.uid());
  $f$;
`)
await applyMigrations(db, [
  ...(process.env.MIGRATIONS || '').split(',').filter(Boolean),
  '20261211090000_business_billing.sql',
  '20261211100000_business_lock_enforcement.sql',
])
await seed(db)

const PA = 'e0000000-0000-0000-0000-000000000001'
await db.exec(`
  insert into auth.users (id, email) values ('${PA}', 'pa@bizoft.test');
  insert into public.platform_admins (user_id) values ('${PA}');
  insert into public.tenant_users (user_id, tenant_id, role) values ('${PA}', '${ID.tenant}', 'admin');
  update public.platform_settings set gcash_number = '09170000000', gcash_qr_url = 'https://x/qr.png', bank_name = 'BPI' where id = 1;
`)

const q = async (sql, params) => (await db.query(sql, params)).rows
const one = async (sql, params) => (await q(sql, params))[0]
const as = (user, sql, params) => asUser(db, user, () => db.query(sql, params))
const T = ID.tenant
const lock = () => db.query(`update public.tenants set locked_manual = true where id = $1`, [T])
const unlock = () => db.query(`update public.tenants set locked_manual = false, automation_resume_at = null where id = $1`, [T])
const clientsSeen = async (user) => Number((await as(user, `select count(*) n from public.clients`)).rows[0].n)
const pre = async (user, path) => asUser(db, user, async () => {
  await db.query(`select set_config('request.path', $1, false)`, [path])
  return db.query(`select public.business_lock_pre_request()`)
})

section('Staff are refused, customers are not')
await t('locked_staff_refused_by_rls', async () => {
  ok((await clientsSeen(ID.acc)) > 0, 'sees clients before the lock')
  await lock()
  eq(await clientsSeen(ID.acc), 0, 'clients while locked')
  for (const fn of ['user_has_tenant_access($1)', 'is_payment_staff($1)', 'tenant_role_in($1, array[\'accounting\'])']) {
    eq((await as(ID.acc, `select public.${fn} v`, [T])).rows[0].v, false, fn)
  }
})

await t('staff_of_other_business_unaffected', async () => {
  eq((await as(ID.acc2, `select public.is_payment_staff($1) v`, [ID.tenant2])).rows[0].v, true, 'other staff')
})

await t('customer_of_locked_business_still_works', async () => {
  const bill = await addBill(db, { client: ID.c1, billId: 'LCK-1', amount: 750, dueOffset: 3 })
  eq((await as(ID.u1, `select count(*) n from public.billing where id = $1`, [bill])).rows[0].n, 1, 'customer sees own bill')
  eq((await as(ID.u1, `select count(*) n from public.clients`)).rows[0].n, 1, 'customer sees own account')
  eq((await as(ID.u1, `select public.staff_locked_tenant() v`)).rows[0].v, null, 'customer not locked')
})

await t('staff_who_is_also_customer_is_locked', async () => {
  await db.query(`insert into public.tenant_users (user_id, tenant_id, role) values ($1, $2, 'collector')`, [ID.u3, T])
  eq((await as(ID.u3, `select public.staff_locked_tenant() v`)).rows[0].v, T, 'locked')
  await db.query(`delete from public.tenant_users where user_id = $1`, [ID.u3])
})

await t('platform_admin_never_locked', async () => {
  eq((await as(PA, `select public.staff_locked_tenant() v`)).rows[0].v, null, 'not locked')
  ok((await clientsSeen(PA)) > 0, 'still reads clients')
})

await t('pre_request_blocks_and_allows', async () => {
  await rejects(() => pre(ID.acc, '/rpc/my_reminders'), /business_locked/)
  await rejects(() => pre(ID.acc, '/clients'), /business_locked/)
  await pre(ID.acc, '/rpc/my_business_lock')
  await pre(ID.acc, '/rpc/my_business')
  await pre(ID.u1, '/clients')
  await pre(ID.acc2, '/clients')
  await pre(PA, '/clients')
})

await t('my_business_lock_payload', async () => {
  const r = (await as(ID.acc, `select * from public.my_business_lock()`)).rows[0]
  eq(r.locked, true, 'locked')
  eq(r.gcash_number, '09170000000', 'gcash')
  eq(r.bank_name, 'BPI', 'bank')
  eq(r.business_name, 'PKC', 'name')
  const c = (await as(ID.u1, `select * from public.my_business_lock()`)).rows
  eq(c.length, 1, 'customer row'); eq(c[0].locked, false, 'customer'); eq(c[0].gcash_number, null, 'no details for customers')
  await unlock()
  // In grace: due yesterday, grace ends in 3 days.
  await db.query(`insert into public.business_bills (tenant_id, period, amount, due_date, grace_until)
                  values ($1, date_trunc('month', public.manila_today())::date, 2500, public.manila_today() - 1, public.manila_today() + 3)`, [T])
  const w = (await as(ID.acc, `select *, lock_date = public.manila_today() + 4 ld from public.my_business_lock()`)).rows[0]
  eq(w.locked, false, 'not locked yet'); eq(w.warning, true, 'warning'); eq(w.ld, true, 'lock date'); eq(Number(w.amount_due), 2500, 'amount')
  await db.query(`delete from public.business_bills`)
})

section('Customer automation waits')
const flag = async (c) => one(`select disconnection_flag f, installation_status s from public.clients where id = $1`, [c])
await t('customer_not_terminated_while_business_locked', async () => {
  await lock()
  // The nightly job runs without a signed-in user.
  await db.query(`update public.clients set disconnection_flag = true, disconnection_flagged_at = now() where id = $1`, [ID.c3])
  eq((await flag(ID.c3)).f, false, 'flag held back')
  await db.query(`update public.clients set installation_status = 'Terminated' where id = $1`, [ID.c3])
  eq((await flag(ID.c3)).s, 'Installed', 'termination held back')
  // Unlocked but inside the 3-day window: still held back.
  await db.query(`update public.tenants set locked_manual = false, automation_resume_at = now() + interval '3 days' where id = $1`, [T])
  await db.query(`update public.clients set installation_status = 'Terminated' where id = $1`, [ID.c3])
  eq((await flag(ID.c3)).s, 'Installed', 'held in window')
  // Other business is not affected; lifting a flag is always allowed.
})

await t('automation_resumes_after_3_days', async () => {
  await db.query(`update public.tenants set automation_resume_at = now() - interval '1 minute' where id = $1`, [T])
  await db.query(`update public.clients set disconnection_flag = true, disconnection_flagged_at = now() where id = $1`, [ID.c3])
  eq((await flag(ID.c3)).f, true, 'flag set')
  await db.query(`update public.clients set disconnection_flag = false, disconnection_flagged_at = null where id = $1`, [ID.c3])
})

await t('the_real_nightly_run_respects_the_pause', async () => {
  await lock()
  await db.query(`delete from public.billing`)
  await addBill(db, { client: ID.c3, billId: 'LCK-LATE', amount: 750, dueOffset: -10, periodStartOffset: -40, status: 'Unpaid' })
  await db.query(`select public.run_billing_automation()`).catch((e) => { throw new Error("run1: " + e.message) })
  eq((await flag(ID.c3)).f, false, 'not flagged while locked')
  await unlock()
  await db.query(`select public.run_billing_automation()`).catch((e) => { throw new Error("run2: " + e.message) })
  eq((await flag(ID.c3)).f, true, 'flagged once unlocked and the window is over')
})

summary()
