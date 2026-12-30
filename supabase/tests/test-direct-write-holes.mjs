// Direct writes that a signed-in customer, collector or technician must not be able to make (security check 2026-12-30).
// NO_FIX=1 runs the same attacks without the fix, to prove the test really catches them.
import { createDb, asUser } from './lib.mjs'
import { applyMigrations } from './migrate.mjs'
import { ID, seed } from './seed.mjs'
import { t, eq, ok, rejects, section, summary } from './kit.mjs'

const { db } = await createDb()
await db.exec(`
  create table if not exists public.platform_admins (user_id uuid primary key, created_at timestamptz default now());
  alter table public.tenants add column if not exists gcash_qr_url text;
  create table if not exists public.profiles (id uuid primary key, email text, role text);
  create table if not exists public.user_profiles (user_id uuid primary key, full_name text, purok text, mobile_number text);
  create table if not exists public.role_permissions (tenant_id uuid not null, role text not null, permission text not null, allowed boolean not null, primary key (tenant_id, role, permission));
  create or replace function public.permission_catalog() returns text[] language sql as $f$ select array['clients', 'accounting', 'network'] $f$;
  create or replace function public.user_is_global_admin() returns boolean
  language sql stable security definer set search_path = public as $f$
    select exists (select 1 from public.platform_admins pa where pa.user_id = auth.uid());
  $f$;
  alter table auth.users add column if not exists raw_user_meta_data jsonb;
  alter table public.user_profiles add column if not exists employee_number text, add column if not exists approval_status text, add column if not exists date_hired date;
  alter table public.repair_records add column if not exists arrived_at timestamptz;
  alter table public.repair_job_crew add column if not exists repair_id uuid, add column if not exists user_id uuid, add column if not exists status text;
`)
await applyMigrations(db, [
  ...(process.env.MIGRATIONS || '').split(',').filter(Boolean),
  '20261025090000_pay_all_bills_one_receipt.sql',
  '20261103160000_referral_both_active.sql',
  '20261105140000_ops_signals_spine.sql',
  '20261128100000_multi_business_referrals.sql',
  '20261128150000_collector_cash.sql',
  '20261128160000_collector_name_trusted.sql',
  '20261130190000_collector_remittance.sql',
  '20261211090000_business_billing.sql',
  '20261211100000_business_lock_enforcement.sql',
  '20261211120000_my_business_logo.sql',
  '20261211210000_stockman_role.sql',
  '20261212090000_business_plans.sql',
  '20261212100000_feature_gating.sql',
  '20261212110000_plan_followups.sql',
  '20261212150000_collector_cash_approve_and_reconnect.sql',
  '20261212160000_reconnect_fee_must_be_paid.sql',
  // The catch-up creates the router tables that the (older) read-only sync file extends.
  '20261217120000_router_gateway_catchup.sql',
  '20261210180000_router_sync_readonly.sql',
  '20261217140000_router_app_commands.sql',
  '20261217150000_router_app_commands_tighten.sql',
  '20261217160000_router_plan_change_guard.sql',
  '20261217170000_router_plan_change_guard_v2.sql',
  '20261218120000_router_group_code_model.sql',
  '20261218130000_client_services_backfill.sql',
  '20261219100000_sync_client_service_from_clients.sql',
  '20261222083000_install_plan_handoff.sql',
  '20261224100000_router_profile_by_group.sql',
  '20261224140000_close_plan_change_flags.sql',
  '20261230012739_restore_terminated_overdue_only.sql',
  '20261230024343_restore_alert_only_when_no_command.sql',
  '20261230024758_restore_only_on_payment.sql',
  '20261230031722_restore_pauls_recovery_rule.sql',
  '20261230083610_reconnect_only_on_payment.sql',
])
// The schema snapshot is older than these: make them the same as the live database before the fix.
await db.exec(`
  create table if not exists public.technician_locations (user_id uuid primary key references auth.users(id) on delete cascade,
    latitude double precision not null, longitude double precision not null, updated_at timestamptz not null default now());
  alter table public.technician_locations enable row level security;
  drop policy if exists "technicians insert own location" on public.technician_locations;
  create policy "technicians insert own location" on public.technician_locations for insert to authenticated with check (user_id = (select auth.uid()));
  drop policy if exists "technicians update own location" on public.technician_locations;
  create policy "technicians update own location" on public.technician_locations for update to authenticated using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
  drop policy if exists "technicians read own location" on public.technician_locations;
  create policy "technicians read own location" on public.technician_locations for select to authenticated using (user_id = (select auth.uid()));
  grant all on public.technician_locations to authenticated;
  drop policy if exists client_services_select_tenant on public.client_services;
  create policy client_services_select_tenant on public.client_services for select to authenticated
    using (public.user_has_tenant_access(tenant_id) or exists (select 1 from public.clients c where c.id = client_services.client_id and c.user_id = (select auth.uid())));
`)
if (!process.env.NO_FIX) await applyMigrations(db, ['20261230130000_close_direct_write_holes.sql'])
await seed(db)

const T = ID.tenant
const GATEWAY = 'f0000000-0000-0000-0000-000000000003'
const SITE = 'f1000000-0000-0000-0000-000000000001'
const ROUTER = 'f2000000-0000-0000-0000-00000000000a'
await db.exec(`
  insert into auth.users (id, email) values ('${GATEWAY}', 'gw@pkc.test');
  insert into public.network_sites (id, tenant_id, name) values ('${SITE}', '${T}', 'Main');
  insert into public.network_devices (id, tenant_id, site_id, name, device_type) values
    ('${ROUTER}', '${T}', '${SITE}', 'CCR_A', 'mikrotik'),
    ('f2000000-0000-0000-0000-00000000000b', '${T}', '${SITE}', 'CCR_B', 'mikrotik'); -- with two routers, none is picked by itself
  insert into public.gateway_accounts (user_id, tenant_id, site_id) values ('${GATEWAY}', '${T}', '${SITE}');
`)

const COLL = 'e0000000-0000-0000-0000-000000000001'
const TECH = 'e0000000-0000-0000-0000-000000000002'
await db.exec(`
  insert into auth.users (id, email) values ('${COLL}', 'coll@pkc.test'), ('${TECH}', 'tech@pkc.test');
  insert into public.tenant_users (user_id, tenant_id, role) values ('${COLL}', '${T}', 'collector'), ('${TECH}', '${T}', 'technician');
`)
const RLS = /row-level security/i
const as = (user, sql) => asUser(db, user, () => db.query(sql))
const line = async () => (await db.query(`select * from public.client_services where client_id = '${ID.c1}'`)).rows[0]

section('1. A customer login cannot write what only the business may write')
await t('cannot add its own Active + Installed account', () => rejects(() => as(ID.u1,
  `insert into public.clients (tenant_id, customer_name, user_id, account_status, installation_status, plan_name) values ('${T}', 'X', '${ID.u1}', 'Active', 'Installed', 'G1_P2000')`), RLS))
await t('cannot file a repair on somebody else\'s account', () => rejects(() => as(ID.u1,
  `insert into public.service_requests (client_id, user_id, request_type, issue_type, status) values ('${ID.c3}', '${ID.u1}', 'repair', 'Slow Internet', 'Pending')`), RLS))
await t('cannot add a payment already marked Verified', async () => {
  await db.exec(`insert into public.service_requests (id, client_id, user_id, request_type, requested_plan, status) values ('e1000000-0000-0000-0000-000000000001', '${ID.c1}', '${ID.u1}', 'plan_change', 'G1_P1000', 'Pending')`)
  await rejects(() => as(ID.u1, `insert into public.payment_submissions (client_id, user_id, service_request_id, amount_claimed, payment_method, status) values ('${ID.c1}', '${ID.u1}', 'e1000000-0000-0000-0000-000000000001', 1, 'GCash', 'Verified')`), RLS)
})
await t('cannot put itself on the technician map', () => rejects(() => as(ID.u1,
  `insert into public.technician_locations (user_id, latitude, longitude) values ('${ID.u1}', 7, 125)`), RLS))

section('2. A collector or technician login cannot change a line directly')
for (const [who, id] of [['collector', COLL], ['technician', TECH]]) {
  await t(`${who} cannot end, move or delete a line`, async () => {
    const before = await line()
    await as(id, `update public.client_services set status = 'terminated' where id = '${before.id}'`)
    await as(id, `update public.client_services set client_id = '${ID.c3}' where id = '${before.id}'`)
    await as(id, `delete from public.client_services where id = '${before.id}'`)
    const after = (await db.query(`select * from public.client_services where id = '${before.id}'`)).rows[0]
    ok(after, 'the line is gone')
    eq(after.status, before.status, 'status')
    eq(after.client_id, before.client_id, 'owner')
  })
  await t(`${who} cannot add a line`, () => rejects(() => as(id,
    `insert into public.client_services (tenant_id, client_id, status) values ('${T}', '${ID.c3}', 'active')`), RLS))
}

section('3. Everyday work still goes through')
await t('a customer can report a problem on the own account, and a job opens', async () => {
  await as(ID.u1, `insert into public.service_requests (client_id, user_id, request_type, issue_type, description, status) values ('${ID.c1}', '${ID.u1}', 'repair', 'Slow Internet', 'test', 'Pending')`)
  eq((await db.query(`select count(*)::int n from public.repair_records where client_id = '${ID.c1}'`)).rows[0].n, 1, 'jobs')
})
await t('a technician can share a location, twice (upsert)', async () => {
  for (const lat of [7, 7.5]) await as(TECH, `insert into public.technician_locations (user_id, latitude, longitude) values ('${TECH}', ${lat}, 125) on conflict (user_id) do update set latitude = excluded.latitude`)
  eq((await db.query(`select latitude from public.technician_locations where user_id = '${TECH}'`)).rows[0].latitude, 7.5, 'latitude')
})
await t('accounting (network permission) can still pick the router and uplink of a line', async () => {
  const l = await line()
  await as(ID.acc, `update public.client_services set device_id = '${ROUTER}' where id = '${l.id}'`)
  await as(ID.acc, `update public.client_services set group_code = 'G2' where id = '${l.id}'`)
  const now = await line()
  eq(now.device_id, ROUTER, 'router'); eq(now.group_code, 'G2', 'uplink')
})
await t('accounting of another business cannot', async () => {
  const l = await line()
  await as(ID.acc2, `update public.client_services set group_code = 'G1' where id = '${l.id}'`)
  eq((await line()).group_code, 'G2', 'uplink')
})
await t('a customer edit by the office still reaches the line', async () => {
  await db.exec(`update public.clients set account_status = 'Inactive' where id = '${ID.c1}'`)
  ok((await line()).status !== 'active', 'the line did not follow the account')
})

summary()
