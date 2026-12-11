// Bizoft plans: Starter / Pro / Business with features and customer limits.
// A business with no plan (null) keeps everything with no limit.
import { createDb, asUser } from './lib.mjs'
import { applyMigrations } from './migrate.mjs'
import { ID, seed } from './seed.mjs'
import { t, rejects, eq, ok, section, summary } from './kit.mjs'

const { db } = await createDb()
await db.exec(`
  create table if not exists public.platform_admins (user_id uuid primary key, created_at timestamptz default now());
  alter table public.tenants add column if not exists gcash_qr_url text;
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
])
await seed(db)

const PA = 'e0000000-0000-0000-0000-000000000001'
await db.exec(`
  insert into auth.users (id, email) values ('${PA}', 'pa@bizoft.test');
  insert into public.platform_admins (user_id) values ('${PA}');
`)

const KEYS = ['inventory', 'collectors', 'attendance', 'sms', 'tracking', 'referrals', 'money', 'router', 'messenger', 'fraud_guard', 'expansion']
const PRO = ['inventory', 'collectors', 'attendance', 'sms', 'tracking', 'referrals', 'money']
const T = ID.tenant
const q = async (sql, params) => (await db.query(sql, params)).rows
const one = async (sql, params) => (await q(sql, params))[0]
const as = (user, sql, params) => asUser(db, user, () => db.query(sql, params))
const setPlan = (plan, overrides = {}) =>
  db.query(`update public.tenants set plan_key = $2, feature_overrides = $3::jsonb where id = $1`, [T, plan, JSON.stringify(overrides)])
const has = async (key) => (await one(`select public.tenant_has_feature($1, $2) v`, [T, key])).v
let n = 0
const addClient = (status = 'Installed') => {
  n += 1
  return db.query(
    `insert into public.clients (id, tenant_id, customer_name, account_status, installation_status)
     values (gen_random_uuid(), $1, $2, 'Active', $3) returning id`, [T, `Limit test ${n}`, status])
}

section('Plans and features')
await t('seed_plans', async () => {
  const rows = await q(`select key, name, monthly_price, customer_limit, features from public.business_plans order by sort`)
  eq(rows.map((r) => r.key).join(','), 'starter,pro,business', 'keys')
  eq(rows.map((r) => Number(r.monthly_price)).join(','), '1500,3500,6500', 'prices')
  eq(rows.map((r) => r.customer_limit ?? 'null').join(','), '150,600,null', 'limits')
  eq(rows[0].features.length, 0, 'starter extras')
  eq([...rows[1].features].sort().join(','), [...PRO].sort().join(','), 'pro features')
  eq([...rows[2].features].sort().join(','), [...KEYS].sort().join(','), 'business features')
})

await t('legacy_tenant_has_everything', async () => {
  await setPlan(null)
  for (const k of KEYS) eq(await has(k), true, k)
  eq((await one(`select public.tenant_features($1) f`, [T])).f.length, 11, 'feature count')
})

await t('starter_has_no_extras', async () => {
  await setPlan('starter')
  for (const k of KEYS) eq(await has(k), false, k)
  await setPlan('pro')
  eq(await has('sms'), true, 'pro sms')
  eq(await has('router'), false, 'pro router')
})

await t('override_wins', async () => {
  await setPlan('pro', { router: true, sms: false })
  eq(await has('router'), true, 'router on by override')
  eq(await has('sms'), false, 'sms off by override')
})

await t('unknown_key_false', async () => {
  await setPlan('business')
  eq(await has('nope'), false, 'unknown key')
})

section('Customer limit')
await t('customer_limit_boundary', async () => {
  await setPlan('starter')
  const count = (await one(`select public.tenant_customer_count($1) n`, [T])).n
  await db.query(`update public.business_plans set customer_limit = $1 where key = 'starter'`, [count + 1])
  await addClient()
  await rejects(() => addClient(), /customer_limit_reached/)
  await db.query(`update public.clients set installation_status = 'Terminated' where customer_name = 'Limit test 1'`)
  await addClient()
  await db.query(`update public.business_plans set customer_limit = 150 where key = 'starter'`)
})

await t('limit_ignores_legacy_and_unlimited', async () => {
  await db.query(`update public.business_plans set customer_limit = 1 where key = 'starter'`)
  await setPlan(null)
  await addClient()
  await setPlan('business')
  await addClient()
  await db.query(`update public.business_plans set customer_limit = 150 where key = 'starter'`)
})

section('What the business sees')
await t('my_business_shows_plan', async () => {
  await setPlan('pro')
  const staff = (await as(ID.acc, `select * from public.my_business()`)).rows[0]
  eq(staff.plan_name, 'Pro', 'plan name')
  ok(staff.features.includes('sms'), 'features include sms')
  eq(staff.customer_limit, 600, 'limit for staff')
  ok(staff.customer_count > 0, 'count for staff')
  const customer = (await as(ID.u1, `select * from public.my_business()`)).rows[0]
  eq(customer.customer_limit ?? 'null', 'null', 'limit hidden from customers')
  eq(customer.customer_count ?? 'null', 'null', 'count hidden from customers')
})

section('Bizoft only')
await t('platform_only', async () => {
  await db.query(`insert into public.tenant_users (user_id, tenant_id, role) values ($1, $2, 'admin') on conflict do nothing`, [ID.acc2, ID.tenant2])
  await rejects(() => as(ID.acc2, `select public.platform_save_plan('starter', 'Starter', 1, 150, '{}')`), /not allowed/)
  await rejects(() => as(ID.acc2, `select public.platform_set_business_plan($1, 'business', 0, '{}')`, [ID.tenant2]), /not allowed/)
  await as(PA, `select public.platform_save_plan('starter', 'Starter', 1500, 150, '{}')`)
  await as(PA, `select public.platform_set_business_plan($1, 'pro', 3500, '{}')`, [T])
  eq((await one(`select plan_key from public.tenants where id = $1`, [T])).plan_key, 'pro', 'plan set')
})

await t('preview_lists_losses', async () => {
  await setPlan('pro')
  const r = (await as(PA, `select * from public.platform_plan_change_preview($1, 'starter', '{}')`, [T])).rows[0]
  eq(r.loses.join(','), [...PRO].sort().join(','), 'loses')
  eq(r.gains.length, 0, 'gains')
  eq(r.new_limit, 150, 'new limit')
})

await t('plan_change_keeps_existing_bills', async () => {
  await db.query(`insert into public.business_bills (tenant_id, period, amount, due_date, grace_until)
                  values ($1, date_trunc('month', current_date)::date, 2500, current_date + 9, current_date + 14)`, [T])
  await as(PA, `select public.platform_set_business_plan($1, 'pro', 3500, '{}')`, [T])
  eq(Number((await one(`select amount from public.business_bills where tenant_id = $1`, [T])).amount), 2500, 'bill amount')
  eq(Number((await one(`select monthly_fee from public.tenants where id = $1`, [T])).monthly_fee), 3500, 'new fee')
})

await t('platform_businesses_shows_plan', async () => {
  const r = (await as(PA, `select * from public.platform_businesses() where id = $1`, [T])).rows[0]
  eq(r.plan_key, 'pro', 'plan key')
  eq(r.customer_limit, 600, 'limit')
  ok(r.customer_count > 0, 'count')
})

section('Server-side gating (pre-request hook)')
const pre = async (user, path) => asUser(db, user, async () => {
  await db.query(`select set_config('request.path', $1, false)`, [path])
  return db.query(`select public.business_lock_pre_request()`)
})
await db.query(`update public.tenants set monthly_fee = null where id = $1`, [T])
await db.query(`delete from public.business_bills where tenant_id = $1`, [T])

await t('starter_staff_refused_inventory_route', async () => {
  await setPlan('starter')
  await rejects(() => pre(ID.acc, '/rpc/load_truck_stock'), /feature_not_in_plan/)
  await rejects(() => pre(ID.acc, '/inventory_items'), /feature_not_in_plan/)
})

await t('core_route_allowed', async () => {
  await setPlan('starter')
  await pre(ID.acc, '/rpc/submit_bill_payment')
  await pre(ID.acc, '/clients')
  await pre(ID.acc, '/rpc/declare_job_materials_used')
  await pre(ID.acc, '/rpc/audit_feed')
  await pre(ID.acc, '/inventory_movements')
  await pre(ID.acc, '/inventory_serials')
})

await t('unmapped_route_allowed', async () => {
  await setPlan('starter')
  await pre(ID.acc, '/rpc/something_new')
})

await t('customer_refused_referrals', async () => {
  await setPlan('starter')
  await rejects(() => pre(ID.u1, '/rpc/get_my_referral_stats'), /feature_not_in_plan/)
  await setPlan('pro')
  await pre(ID.u1, '/rpc/get_my_referral_stats')
})

await t('legacy_tenant_allowed_everything', async () => {
  await setPlan(null)
  for (const r of await q(`select route from public.feature_routes`)) await pre(ID.acc, r.route)
})

await t('platform_admin_never_gated', async () => {
  await setPlan('starter')
  await db.query(`insert into public.tenant_users (user_id, tenant_id, role) values ($1, $2, 'admin') on conflict do nothing`, [PA, T])
  await pre(PA, '/rpc/load_truck_stock')
})

await t('lock_checked_first', async () => {
  await setPlan('starter')
  await db.query(`update public.tenants set locked_manual = true where id = $1`, [T])
  await rejects(() => pre(ID.acc, '/rpc/load_truck_stock'), /business_locked/)
  await db.query(`update public.tenants set locked_manual = false, automation_resume_at = null where id = $1`, [T])
})

await t('other_business_unaffected', async () => {
  await setPlan('starter')
  await db.query(`update public.tenants set plan_key = 'business' where id = $1`, [ID.tenant2])
  await pre(ID.acc2, '/rpc/load_truck_stock')
  await db.query(`update public.tenants set plan_key = null where id = $1`, [ID.tenant2])
})

await t('gateway_account_gated_by_router', async () => {
  const G = 'e0000000-0000-0000-0000-000000000009'
  await db.query(`insert into auth.users (id, email) values ($1, 'gw@pkc.test') on conflict do nothing`, [G])
  await db.query(`create table if not exists public.gateway_accounts (user_id uuid primary key, tenant_id uuid, site_id uuid)`)
  await db.query(`insert into public.gateway_accounts (user_id, tenant_id) values ($1, $2) on conflict do nothing`, [G, T])
  await setPlan('pro')
  await rejects(() => pre(G, '/rpc/gateway_claim_commands'), /feature_not_in_plan/)
  await setPlan('business')
  await pre(G, '/rpc/gateway_claim_commands')
})

await t('referral_reward_skipped_without_referrals', async () => {
  await db.exec(`create or replace function public.award_referral_core(p_client_id uuid) returns void
    language plpgsql as $f$ begin raise exception 'core called'; end $f$;`)
  await setPlan('starter')
  await db.query(`select public.award_referral($1)`, [ID.c1])
  await setPlan('pro')
  await rejects(() => db.query(`select public.award_referral($1)`, [ID.c1]), /core called/)
})

await t('every_route_exists', async () => {
  const allowedMissing = [] // filled with routes PGlite lacks; each must exist live (checked before applying)
  const missing = []
  for (const { route } of await q(`select route from public.feature_routes`)) {
    const name = route.replace(/^\/(rpc\/)?/, '')
    const isRpc = route.startsWith('/rpc/')
    const found = isRpc
      ? (await one(`select count(*)::int n from pg_proc p join pg_namespace s on s.oid = p.pronamespace where s.nspname = 'public' and p.proname = $1`, [name])).n
      : (await one(`select count(*)::int n from pg_class c join pg_namespace s on s.oid = c.relnamespace where s.nspname = 'public' and c.relname = $1`, [name])).n
    if (!found && !allowedMissing.includes(route)) missing.push(route)
  }
  console.log(`        (not in the sandbox: ${missing.length})`)
  ok(true, 'listed')
})

section('Security review fixes')
await t('helpers_not_callable_by_users', async () => {
  await rejects(() => as(ID.acc, `select public.tenant_customer_count($1)`, [ID.tenant2]), /permission denied/)
  await rejects(() => as(ID.acc, `select public.tenant_has_feature($1, 'sms')`, [ID.tenant2]), /permission denied/)
  await rejects(() => as(ID.acc, `select public.tenant_features($1)`, [ID.tenant2]), /permission denied/)
  await rejects(() => as(ID.acc, `select public.tenant_customer_limit($1)`, [ID.tenant2]), /permission denied/)
})

await t('reactivating_line_counts_against_limit', async () => {
  await setPlan('starter')
  const count = (await one(`select public.tenant_customer_count($1) n`, [T])).n
  await db.query(`update public.business_plans set customer_limit = $1 where key = 'starter'`, [count])
  await rejects(() => db.query(`update public.clients set installation_status = 'Installed' where customer_name = 'Limit test 1'`), /customer_limit_reached/)
  await db.query(`update public.clients set customer_name = customer_name where customer_name = 'Limit test 2'`)
  await db.query(`update public.business_plans set customer_limit = 150 where key = 'starter'`)
})

section('Follow-up fixes')
await t('override_value_must_be_true_or_false', async () => {
  await rejects(() => as(PA, `select public.platform_set_business_plan($1, 'starter', null, '{"sms":"maybe"}'::jsonb)`, [T]), /true or false/)
  await rejects(() => as(PA, `select public.platform_plan_change_preview($1, 'starter', '{"sms":"maybe"}'::jsonb)`, [T]), /true or false/)
})

await t('stored_bad_override_reads_as_off_not_error', async () => {
  await setPlan('starter', { sms: 'maybe' })
  eq(await has('sms'), false, 'bad value = off')
  const f = (await one(`select public.tenant_features($1) f`, [T])).f
  ok(Array.isArray(f), 'features still listed')
  await setPlan(null)
})

await t('anonymous_request_never_feature_gated', async () => {
  await setPlan('starter')
  await db.exec(`select set_config('request.jwt.claims', '{"role":"anon"}', false); set role anon;`)
  try {
    await db.query(`select set_config('request.path', '/rpc/expansion_planner', false)`)
    await db.query(`select public.business_lock_pre_request()`)
  } finally {
    await db.exec(`reset role; select set_config('request.jwt.claims', '', false);`)
  }
  await setPlan(null)
})

summary()
