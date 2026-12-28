// HR Phase 1, part 1: the 'hr' plan feature (Business only), HR settings per business,
// staff pay profiles (strict RLS) and holidays.
import { createDb, asUser } from './lib.mjs'
import { applyMigrations } from './migrate.mjs'
import { ID, seed } from './seed.mjs'
import { t, rejects, eq, ok, section, summary } from './kit.mjs'

const { db } = await createDb()
await db.exec(`
  create table if not exists public.platform_admins (user_id uuid primary key, created_at timestamptz default now());
  alter table public.tenants add column if not exists gcash_qr_url text;
  create or replace function public.permission_catalog() returns text[] language sql as $f$ select array['clients', 'inventory', 'accounting'] $f$;
  create table if not exists public.profiles (id uuid primary key, email text, role text);
  create table if not exists public.user_profiles (user_id uuid primary key, full_name text, purok text, mobile_number text);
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
  '20261211100000_business_lock_enforcement.sql',
  '20261211120000_my_business_logo.sql',
  '20261212090000_business_plans.sql',
  '20261212100000_feature_gating.sql',
  '20261212110000_plan_followups.sql',
  '20261211210000_stockman_role.sql',
  '20261228100000_hr_setup.sql',
])
await seed(db)

const ADMIN = 'b0000000-0000-0000-0000-0000000000a1'
const TECH = 'b0000000-0000-0000-0000-0000000000a2'
const TECH2 = 'b0000000-0000-0000-0000-0000000000a3'
const T = ID.tenant
await db.exec(`
  insert into auth.users (id, email) values ('${ADMIN}', 'admin@pkc.test'), ('${TECH}', 'tech@pkc.test'), ('${TECH2}', 'tech2@pkc.test');
  insert into public.tenant_users (user_id, tenant_id, role) values
    ('${ADMIN}', '${T}', 'admin'), ('${TECH}', '${T}', 'technician'), ('${TECH2}', '${T}', 'technician');
`)
const one = async (sql, params) => (await db.query(sql, params)).rows[0]
const as = (user, sql, params) => asUser(db, user, () => db.query(sql, params))

section('Plan feature')
await t('hr is in the catalog and only in the Business plan', async () => {
  ok((await one(`select 'hr' = any(public.feature_catalog()) v`)).v, 'catalog')
  ok((await one(`select 'hr' = any(features) v from public.business_plans where key = 'business'`)).v, 'business')
  ok(!(await one(`select 'hr' = any(features) v from public.business_plans where key = 'pro'`)).v, 'not pro')
})

section('Settings')
await t('settings default when no row', async () => {
  const s = (await as(ID.acc, `select public.hr_get_settings($1) s`, [T])).rows[0].s
  eq(s.annual_workdays, 313, 'annual_workdays')
  eq(Number(s.advance_max_pct), 30, 'advance_max_pct')
  eq(s.workdays.length, 7, 'workdays')
  eq(s.contributions_enabled, false, 'contributions')
})
await t('only admin saves settings', async () => {
  await rejects(() => as(ID.acc, `select public.hr_save_settings($1, '{"late_grace_minutes":10}'::jsonb)`, [T]), /admin/)
  await as(ADMIN, `select public.hr_save_settings($1, '{"late_grace_minutes":10}'::jsonb)`, [T])
  const s = (await as(ID.acc, `select public.hr_get_settings($1) s`, [T])).rows[0].s
  eq(s.late_grace_minutes, 10, 'grace')
  eq(s.annual_workdays, 313, 'others unchanged')
})

section('Staff pay')
await t('manager saves staff pay; staff reads only own', async () => {
  await as(ID.acc, `select public.hr_save_staff_pay($1, $2, '{"employment_status":"regular","monthly_rate":15000,"rest_day":0}'::jsonb)`, [T, TECH])
  eq((await as(TECH, `select count(*)::int n from public.staff_pay`)).rows[0].n, 1, 'own')
  eq((await as(TECH2, `select count(*)::int n from public.staff_pay`)).rows[0].n, 0, 'other staff')
  eq((await as(ID.acc, `select count(*)::int n from public.staff_pay`)).rows[0].n, 1, 'manager')
})
await t('staff cannot write staff_pay directly', async () => {
  try { await as(TECH, `update public.staff_pay set monthly_rate = 99999`) } catch { /* refused */ }
  eq((await one(`select monthly_rate from public.staff_pay where user_id = $1`, [TECH])).monthly_rate, '15000.00')
})
await t('rest_day is required', async () => {
  await rejects(() => as(ID.acc, `select public.hr_save_staff_pay($1, $2, '{"employment_status":"regular","monthly_rate":12000}'::jsonb)`, [T, TECH2]), /rest day/i)
})
await t('a later save changes only the fields given', async () => {
  await as(ID.acc, `select public.hr_save_staff_pay($1, $2, '{"monthly_rate":16000}'::jsonb)`, [T, TECH])
  const r = await one(`select monthly_rate, rest_day, employment_status from public.staff_pay where user_id = $1`, [TECH])
  eq(r.monthly_rate, '16000.00'); eq(r.rest_day, 0); eq(r.employment_status, 'regular')
  ok((await one(`select count(*)::int n from public.audit_log where field_name = 'staff_pay_changed'`)).n >= 2, 'audited')
})
await t('other tenant manager cannot save', async () => {
  await rejects(() => as(ID.acc2, `select public.hr_save_staff_pay($1, $2, '{"monthly_rate":1}'::jsonb)`, [T, TECH]), /accounting or admin/)
  await rejects(() => as(ID.acc2, `select public.hr_save_staff_pay($1, $2, '{"employment_status":"regular","monthly_rate":1,"rest_day":1}'::jsonb)`, [ID.tenant2, TECH]), /not staff/)
})

section('Staff list')
await t('manager lists staff with names and pay; staff cannot', async () => {
  await db.query(`insert into public.user_profiles (user_id, full_name) values ($1, 'Tech One') on conflict (user_id) do update set full_name = excluded.full_name`, [TECH])
  const rows = (await as(ID.acc, `select * from public.hr_staff_list($1)`, [T])).rows
  const tech = rows.find((r) => r.user_id === TECH)
  eq(tech.name, 'Tech One'); eq(tech.role, 'technician'); eq(tech.monthly_rate, '16000.00'); eq(tech.employment_status, 'regular')
  ok(rows.some((r) => r.user_id === TECH2 && r.monthly_rate === null), 'not set up yet listed')
  await rejects(() => as(TECH, `select * from public.hr_staff_list($1)`, [T]), /accounting or admin/)
})

await t('any staff can list names and roles, without pay', async () => {
  const rows = (await as(TECH2, `select * from public.hr_staff_names($1)`, [T])).rows
  ok(rows.some((r) => r.user_id === TECH && r.name === 'Tech One' && r.role === 'technician'), 'listed')
  ok(!('monthly_rate' in rows[0]), 'no pay')
  await rejects(() => as(ID.acc2, `select * from public.hr_staff_names($1)`, [T]), /not staff/)
})

await t('stockman is listed; a customer-role member is not staff', async () => {
  const STK = 'b0000000-0000-0000-0000-0000000000a4', CUST = 'b0000000-0000-0000-0000-0000000000a5'
  await db.exec(`insert into auth.users (id, email) values ('${STK}', 'stk@pkc.test'), ('${CUST}', 'cust@pkc.test');
    insert into public.tenant_users (user_id, tenant_id, role) values ('${STK}', '${T}', 'stockman'), ('${CUST}', '${T}', 'customer');`)
  const rows = (await as(ID.acc, `select user_id from public.hr_staff_list($1)`, [T])).rows
  ok(rows.some((r) => r.user_id === STK), 'stockman listed')
  ok(!rows.some((r) => r.user_id === CUST), 'customer not listed')
  await rejects(() => as(CUST, `select * from public.hr_staff_names($1)`, [T]), /not staff/)
  await rejects(() => as(ID.acc, `select public.hr_save_staff_pay($1, $2, '{"employment_status":"regular","monthly_rate":1000,"rest_day":0}'::jsonb)`, [T, CUST]), /not staff/)
})

section('Holidays')
await t('manager adds a holiday, staff reads it, staff cannot add', async () => {
  await as(ID.acc, `insert into public.hr_holidays (tenant_id, day, name, kind) values ($1, '2026-12-25', 'Christmas', 'regular')`, [T])
  eq((await as(TECH, `select count(*)::int n from public.hr_holidays`)).rows[0].n, 1, 'read')
  await rejects(() => as(TECH, `insert into public.hr_holidays (tenant_id, day, name, kind) values ($1, '2026-12-30', 'Rizal Day', 'regular')`, [T]), /row-level security|permission/)
})

summary()
