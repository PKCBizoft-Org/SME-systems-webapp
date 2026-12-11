// Stockman (PKC 2026-12-11): warehouse staff who see stock and record receiving,
// releases, returns and damaged items, but cannot add or edit items or kits, cannot run
// stock audits and cannot record adjustments.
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
  '20261211210000_stockman_role.sql',
])
await seed(db)

const STK = 'f0000000-0000-0000-0000-000000000001'
const INV = 'f0000000-0000-0000-0000-000000000002'
await db.exec(`
  insert into auth.users (id, email) values ('${STK}', 'stock@pkc.test'), ('${INV}', 'inv@pkc.test');
  insert into public.tenant_users (user_id, tenant_id, role) values ('${STK}', '${ID.tenant}', 'stockman'), ('${INV}', '${ID.tenant}', 'inventory');
`)
const as = (user, sql, params) => asUser(db, user, () => db.query(sql, params))
const val = async (user, sql) => Object.values((await as(user, sql)).rows[0])[0]

section('Stockman access')
await t('a stockman has inventory access but cannot manage it', async () => {
  eq(await val(STK, `select public.inventory_has_access('${ID.tenant}')`), true)
  eq(await val(STK, `select public.inventory_can_manage('${ID.tenant}')`), false)
})
await t('inventory staff and admins can still manage', async () => {
  eq(await val(INV, `select public.inventory_can_manage('${ID.tenant}')`), true)
})
await t('other staff get neither', async () => {
  eq(await val(ID.acc, `select public.inventory_has_access('${ID.tenant}')`), false)
})
await t('stockman gets the inventory permission by default', async () => {
  ok((await val(STK, `select public.permission_defaults('stockman')`)).includes('inventory'))
})
await t('the adjustment guard refuses a stockman and allows inventory staff', async () => {
  eq(await val(STK, `select public.inventory_adjustment_allowed('${ID.tenant}')`), false)
  eq(await val(INV, `select public.inventory_adjustment_allowed('${ID.tenant}')`), true)
})

summary()
