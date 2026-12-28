// HR Phase 1, part 2: cash advances (bale). Regular staff only, open advances capped at
// advance_max_pct (30) % of the monthly rate, request -> approve -> release, installments.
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
  '20261228110000_hr_advances.sql',
])
await seed(db)

const REG = 'b0000000-0000-0000-0000-0000000000b1'
const PROB = 'b0000000-0000-0000-0000-0000000000b2'
const REG2 = 'b0000000-0000-0000-0000-0000000000b3'
const T = ID.tenant
await db.exec(`
  insert into auth.users (id, email) values ('${REG}', 'reg@pkc.test'), ('${PROB}', 'prob@pkc.test'), ('${REG2}', 'reg2@pkc.test');
  insert into public.tenant_users (user_id, tenant_id, role) values
    ('${REG}', '${T}', 'technician'), ('${PROB}', '${T}', 'technician'), ('${REG2}', '${T}', 'collector');
`)
const as = (user, sql, params) => asUser(db, user, () => db.query(sql, params))
const val = async (user, sql, params) => Object.values((await as(user, sql, params)).rows[0])[0]
await as(ID.acc, `select public.hr_save_staff_pay($1, $2, '{"employment_status":"regular","monthly_rate":15000,"rest_day":0}'::jsonb)`, [T, REG])
await as(ID.acc, `select public.hr_save_staff_pay($1, $2, '{"employment_status":"probationary","monthly_rate":12000,"rest_day":1}'::jsonb)`, [T, PROB])
await as(ID.acc, `select public.hr_save_staff_pay($1, $2, '{"employment_status":"regular","monthly_rate":10000,"rest_day":2}'::jsonb)`, [T, REG2])
const request = (user, amount, n = null) => val(user, `select public.hr_request_advance($1, $2, 'gas', $3)`, [T, amount, n])
const status = async (id) => (await db.query(`select status from public.cash_advances where id = $1`, [id])).rows[0].status
const finalizeDeduction = (id, amount) =>
  db.query(`insert into public.payroll_advance_deductions (tenant_id, advance_id, amount, finalized) values ($1, $2, $3, true)`, [T, id, amount])

section('Who may get an advance')
await t('probationary staff cannot request', async () => {
  await rejects(() => request(PROB, 100), /Regular staff only/)
})
await t('advance at exactly 30% allowed, 0.01 over refused', async () => {
  const id = await request(REG, 4500)
  eq(await status(id), 'requested')
  eq(Number(await val(REG, `select public.hr_advance_room($1, $2)`, [T, REG])), 0, 'room left')
  await rejects(() => request(REG, 0.01), /cash advance limit.*PHP 0\.00/)
  await as(REG, `select public.hr_cancel_advance($1)`, [id])
})
await t('room counts requested, approved and released but not rejected/cancelled/paid_off', async () => {
  const a = await request(REG2, 1000) // requested
  const b = await request(REG2, 500)
  await as(ID.acc, `select public.hr_decide_advance($1, true)`, [b]) // approved
  const c = await request(REG2, 400)
  await as(ID.acc, `select public.hr_decide_advance($1, false, 'not now')`, [c]) // rejected
  const d = await request(REG2, 300)
  await as(REG2, `select public.hr_cancel_advance($1)`, [d]) // cancelled
  eq(Number(await val(REG2, `select public.hr_advance_room($1, $2)`, [T, REG2])), 1500, '3000 - 1000 - 500')
  await as(ID.acc, `select public.hr_cancel_advance($1)`, [a])
  await as(ID.acc, `select public.hr_cancel_advance($1)`, [b])
})

section('Flow')
await t('request -> approve -> release flow; release only from approved', async () => {
  const id = await request(REG, 1000, 3)
  await rejects(() => as(ID.acc, `select public.hr_release_advance($1)`, [id]), /approved/)
  await as(ID.acc, `select public.hr_decide_advance($1, true)`, [id])
  await as(ID.acc, `select public.hr_release_advance($1)`, [id])
  eq(await status(id), 'released')
  ok((await db.query(`select count(*)::int n from public.audit_log where field_name in ('advance_requested','advance_approved','advance_released')`)).rows[0].n >= 3, 'audited')
})
await t('staff cannot approve their own advance', async () => {
  const id = await request(REG2, 100)
  await rejects(() => as(REG2, `select public.hr_decide_advance($1, true)`, [id]), /accounting or admin/)
  await as(REG2, `select public.hr_cancel_advance($1)`, [id])
})
await t('reject needs a reason', async () => {
  const id = await request(REG2, 100)
  await rejects(() => as(ID.acc, `select public.hr_decide_advance($1, false)`, [id]), /reason/)
  await as(REG2, `select public.hr_cancel_advance($1)`, [id])
})
await t('staff cannot cancel after release', async () => {
  const id = (await db.query(`select id from public.cash_advances where status = 'released' and user_id = $1`, [REG])).rows[0].id
  await rejects(() => as(REG, `select public.hr_cancel_advance($1)`, [id]), /released/)
})
await t('accounting can create an approved advance directly; regular-only still applies', async () => {
  const id = await val(ID.acc, `select public.hr_create_advance($1, $2, 200, 'medicine')`, [T, REG2])
  eq(await status(id), 'approved')
  await rejects(() => as(ID.acc, `select public.hr_create_advance($1, $2, 200, 'x')`, [T, PROB]), /Regular staff only/)
  await as(ID.acc, `select public.hr_cancel_advance($1)`, [id])
})

section('Installments and balance')
await t('installment due: 1000 over 3 = 333.33, 333.33, then 333.34', async () => {
  const id = (await db.query(`select id from public.cash_advances where status = 'released' and user_id = $1`, [REG])).rows[0].id
  const due = async () => Number((await db.query(`select public.hr_installment_due($1) v`, [id])).rows[0].v)
  eq(await due(), 333.33, 'first')
  await finalizeDeduction(id, 333.33)
  eq(await due(), 333.33, 'second')
  await finalizeDeduction(id, 333.33)
  eq(await due(), 333.34, 'last takes the remainder')
  eq(Number((await db.query(`select public.hr_advance_balance($1) v`, [id])).rows[0].v), 333.34, 'balance')
})
await t('a manager cancels a released advance only while nothing was deducted', async () => {
  const deducted = (await db.query(`select id from public.cash_advances where status = 'released' and user_id = $1`, [REG])).rows[0].id
  await rejects(() => as(ID.acc, `select public.hr_cancel_advance($1)`, [deducted]), /released/)
  const id = await val(ID.acc, `select public.hr_create_advance($1, $2, 100, 'typo')`, [T, REG])
  await as(ID.acc, `select public.hr_release_advance($1)`, [id])
  await as(ID.acc, `select public.hr_cancel_advance($1)`, [id])
  eq(await status(id), 'cancelled')
})
await t('staff sees own advances only', async () => {
  eq((await as(REG2, `select count(*)::int n from public.cash_advances where user_id <> $1`, [REG2])).rows[0].n, 0)
  ok((await as(REG, `select count(*)::int n from public.cash_advances`)).rows[0].n >= 1, 'own visible')
  ok((await as(ID.acc, `select count(*)::int n from public.cash_advances`)).rows[0].n >= 5, 'manager sees all')
  eq((await as(ID.acc2, `select count(*)::int n from public.cash_advances`)).rows[0].n, 0, 'other business')
})

summary()
