// Bizoft bills each business (tenant) a flat monthly fee. Only platform admins see or change it.
// A bill unpaid past its grace period locks the business; paying it (in full) unlocks.
import { createDb, asUser } from './lib.mjs'
import { applyMigrations } from './migrate.mjs'
import { ID, seed } from './seed.mjs'
import { t, rejects, eq, ok, section, summary } from './kit.mjs'

const { db } = await createDb()
// Live tables the 2026-10-09 snapshot does not carry.
await db.exec(`
  create table if not exists public.platform_admins (user_id uuid primary key, created_at timestamptz default now());
  alter table public.tenants add column if not exists gcash_qr_url text;
  create table if not exists public.profiles (id uuid primary key, email text, role text);
  create table if not exists public.user_profiles (user_id uuid primary key, full_name text, purok text, mobile_number text);
  -- Live definition (the snapshot still has the older tenant-admin version).
  create or replace function public.user_is_global_admin() returns boolean
  language sql stable security definer set search_path = public as $f$
    select exists (select 1 from public.platform_admins pa where pa.user_id = auth.uid());
  $f$;
`)
await applyMigrations(db, [
  ...(process.env.MIGRATIONS || '').split(',').filter(Boolean),
  '20261103160000_referral_both_active.sql',
  '20261128100000_multi_business_referrals.sql',
  '20261211090000_business_billing.sql',
  '20261211120000_my_business_logo.sql',
])
await seed(db)

const PA = 'e0000000-0000-0000-0000-000000000001' // Bizoft staff (platform admin)
await db.exec(`
  insert into auth.users (id, email) values ('${PA}', 'pa@bizoft.test');
  insert into public.platform_admins (user_id) values ('${PA}');
`)

const q = async (sql, params) => (await db.query(sql, params)).rows
const one = async (sql, params) => (await q(sql, params))[0]
const as = (user, sql, params) => asUser(db, user, () => db.query(sql, params))
const T = ID.tenant
const today = (await one(`select (now() at time zone 'Asia/Manila')::date d`)).d
const iso = (d) => new Date(d).toISOString().slice(0, 10)
// A month start two months back, so its bill is already past grace today.
const past = iso((await one(`select (date_trunc('month', (now() at time zone 'Asia/Manila')::date) - interval '2 months')::date d`)).d)
const pastNext = iso((await one(`select ($1::date + interval '1 month')::date d`, [past])).d)
const reset = () => db.exec(`delete from public.business_payments; delete from public.business_bills;
  update public.tenants set monthly_fee = null, fee_starts = null, locked_manual = false, automation_resume_at = null, bill_day = 1, due_days = 9, grace_days = 5;`)
const locked = async (tenant = T, day = null) =>
  (await one(day ? `select public.tenant_is_locked($1, $2::date) v` : `select public.tenant_is_locked($1) v`, day ? [tenant, day] : [tenant])).v

section('Only Bizoft staff')
await t('non_platform_admin_cannot_call_platform_rpcs', async () => {
  await rejects(() => as(ID.acc, `select public.platform_set_business($1, 2500, 1, 9, 5, null)`, [T]), /not allowed/)
  await rejects(() => as(ID.acc, `select * from public.platform_businesses()`), /not allowed/)
  await rejects(() => as(ID.u1, `select public.platform_set_lock($1, true)`, [T]), /not allowed/)
  await db.query(`insert into public.business_bills (tenant_id, period, amount, due_date, grace_until) values ($1, $2, 1, $2, $2)`, [T, past])
  eq((await as(ID.acc, `select count(*) n from public.business_bills`)).rows[0].n, 0, 'tenant admin sees bills')
  eq((await as(PA, `select count(*) n from public.business_bills`)).rows[0].n, 1, 'platform admin sees bills')
  await reset()
})

section('Making bills')
await t('fee_starts_next_month', async () => {
  await as(PA, `select public.platform_set_business($1, 2500, 1, 9, 5, null)`, [T])
  const r = await one(`select fee_starts, monthly_fee from public.tenants where id = $1`, [T])
  const want = (await one(`select (date_trunc('month', $1::date) + interval '1 month')::date d`, [today])).d
  eq(iso(r.fee_starts), iso(want), 'fee_starts')
  eq(Number(r.monthly_fee), 2500, 'fee')
  // Changing the fee later keeps fee_starts.
  await as(PA, `select public.platform_set_business($1, 3000, 1, 9, 5, null)`, [T])
  eq(iso((await one(`select fee_starts from public.tenants where id = $1`, [T])).fee_starts), iso(want), 'fee_starts kept')
  // Generation before fee_starts makes nothing; on fee_starts makes one bill.
  await db.query(`update public.tenants set monthly_fee = 2500, fee_starts = $2 where id = $1`, [T, pastNext])
  eq((await one(`select public.generate_business_bills($1) n`, [past])).n, 0, 'before fee_starts')
  eq((await one(`select public.generate_business_bills($1) n`, [pastNext])).n, 1, 'on fee_starts')
  const b = await one(`select * from public.business_bills where tenant_id = $1`, [T])
  eq(Number(b.amount), 2500, 'amount')
  eq(iso(b.due_date), iso((await one(`select ($1::date + 9) d`, [pastNext])).d), 'due')
  eq(iso(b.grace_until), iso((await one(`select ($1::date + 14) d`, [pastNext])).d), 'grace')
  eq(b.status, 'unpaid', 'status')
})

await t('generate_is_idempotent', async () => {
  eq((await one(`select public.generate_business_bills($1) n`, [pastNext])).n, 0, 'second run')
  eq((await one(`select count(*) n from public.business_bills`)).n, 1, 'bills')
  await reset()
})

await t('generate_only_on_bill_day', async () => {
  await db.query(`update public.tenants set monthly_fee = 2500, fee_starts = $2 where id = $1`, [T, past])
  eq((await one(`select public.generate_business_bills(($1::date + 3)) n`, [past])).n, 0, 'not bill day')
  await reset()
})

await t('zero_fee_never_billed', async () => {
  await db.query(`update public.tenants set monthly_fee = 0, fee_starts = $2 where id = $1`, [T, past])
  eq((await one(`select public.generate_business_bills($1) n`, [past])).n, 0, 'fee 0')
  await db.query(`update public.tenants set monthly_fee = null where id = $1`, [T])
  eq((await one(`select public.generate_business_bills($1) n`, [past])).n, 0, 'fee null')
  eq(await locked(), false, 'locked')
  await reset()
})

section('Lock and unlock')
await t('lock_after_grace', async () => {
  await db.query(`update public.tenants set monthly_fee = 2500, fee_starts = $2 where id = $1`, [T, past])
  await one(`select public.generate_business_bills($1)`, [past])
  eq(await locked(T, iso((await one(`select ($1::date + 14) d`, [past])).d)), false, 'last grace day')
  eq(await locked(T, iso((await one(`select ($1::date + 15) d`, [past])).d)), true, 'day after grace')
  eq(await locked(), true, 'today')
  eq(await locked(ID.tenant2), false, 'other business')
})

await t('partial_payment_does_not_unlock', async () => {
  const bill = (await one(`select id from public.business_bills where tenant_id = $1`, [T])).id
  const r = (await as(PA, `select * from public.platform_record_payment($1, 1000, 'gcash', 'REF1')`, [bill])).rows[0]
  eq(r.status, 'unpaid', 'status')
  eq(Number(r.paid_amount), 1000, 'paid')
  eq(await locked(), true, 'locked')
  eq((await one(`select automation_resume_at from public.tenants where id = $1`, [T])).automation_resume_at, null, 'resume not set')
})

await t('paying_overdue_bill_unlocks_even_if_newer_bill_open', async () => {
  // A newer bill made today-ish that is not yet due.
  await db.query(`insert into public.business_bills (tenant_id, period, amount, due_date, grace_until) values ($1, $2, 2500, $3::date + 9, $3::date + 14)`, [T, pastNext, today])
  const bill = (await one(`select id from public.business_bills where tenant_id = $1 and period = $2`, [T, past])).id
  await rejects(() => as(PA, `select public.platform_record_payment($1, 0, 'cash', null)`, [bill]), /amount/)
  await rejects(() => as(PA, `select public.platform_record_payment($1, 10, 'paypal', null)`, [bill]), /method/)
  const r = (await as(PA, `select * from public.platform_record_payment($1, 1500, 'cash', null)`, [bill])).rows[0]
  eq(r.status, 'paid', 'status')
  eq(await locked(), false, 'unlocked')
  const s = await one(`select extract(epoch from automation_resume_at - now()) / 3600 h from public.tenants where id = $1`, [T])
  ok(Number(s.h) > 71 && Number(s.h) <= 72, `resume in ~72h, got ${s.h}`)
  eq((await one(`select count(*) n from public.business_payments`)).n, 2, 'payments')
  await reset()
})

await t('manual_lock_and_unlock', async () => {
  await as(PA, `select public.platform_set_lock($1, true)`, [T])
  eq(await locked(), true, 'locked by hand')
  await as(PA, `select public.platform_set_lock($1, false)`, [T])
  eq(await locked(), false, 'unlocked by hand')
  ok((await one(`select automation_resume_at > now() v from public.tenants where id = $1`, [T])).v, 'resume set')
  await reset()
})

await t('fee_change_keeps_open_bill_amount', async () => {
  await db.query(`update public.tenants set monthly_fee = 2500, fee_starts = $2 where id = $1`, [T, past])
  await one(`select public.generate_business_bills($1)`, [past])
  await as(PA, `select public.platform_set_business($1, 3000, 1, 9, 5, null)`, [T])
  eq(Number((await one(`select amount from public.business_bills where tenant_id = $1`, [T])).amount), 2500, 'bill amount')
  await as(PA, `select public.platform_set_business($1, 0, 1, 9, 5, null)`, [T])
  eq(await locked(), true, 'overdue bill still locks at fee 0')
})

await t('platform_businesses_reports_balance', async () => {
  const bill = (await one(`select id from public.business_bills where tenant_id = $1`, [T])).id
  await as(PA, `select public.platform_record_payment($1, 500, 'bank', 'B1')`, [bill])
  const rows = (await as(PA, `select * from public.platform_businesses() order by name`)).rows
  const pkc = rows.find((r) => r.id === T)
  eq(rows.length, 2, 'businesses')
  eq(Number(pkc.balance), 2000, 'balance')
  eq(pkc.locked, true, 'locked')
  eq(Number(rows.find((r) => r.id === ID.tenant2).balance), 0, 'other balance')
  eq((await as(PA, `select count(*) n from public.platform_business_bills($1)`, [T])).rows[0].n, 1, 'bills rpc')
  eq((await as(PA, `select count(*) n from public.platform_bill_payments($1)`, [bill])).rows[0].n, 1, 'payments rpc')
  await reset()
})

await t('payment_details_platform_only', async () => {
  await as(PA, `select public.platform_save_payment_details('09171234567', 'https://x/qr.png', 'BPI', 'Bizoft', '1234')`)
  eq((await one(`select gcash_number from public.platform_settings where id = 1`)).gcash_number, '09171234567', 'saved')
  await rejects(() => as(ID.acc, `select public.platform_save_payment_details('1', null, null, null, null)`), /not allowed/)
  eq((await as(ID.acc, `select count(*) n from public.platform_settings`)).rows[0].n, 0, 'hidden from tenant staff')
})

await t('generate_not_callable_by_users', async () => {
  await rejects(() => as(ID.acc, `select public.generate_business_bills()`), /permission denied/)
})

section('Logos')
await t('my_business_returns_logo', async () => {
  await db.query(`update public.tenants set logo_url = 'https://x/netlink.webp' where id = $1`, [T])
  eq((await as(ID.acc, `select logo_url from public.my_business()`)).rows[0].logo_url, 'https://x/netlink.webp', 'staff')
  eq((await as(ID.u1, `select logo_url, name from public.my_business()`)).rows[0].logo_url, 'https://x/netlink.webp', 'customer')
  eq((await as(ID.acc2, `select logo_url from public.my_business()`)).rows[0].logo_url, null, 'other business has none')
})

summary()
