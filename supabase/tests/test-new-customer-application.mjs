// New customers and new lines, up to the finished installation.
//  * A new customer applies for a plan in the app (submit_plan_purchase_v2, with their own login) and
//    the database puts the plan on their pending line. That step must not trip the guards that stop
//    customers from editing their plan by hand (every application failed on 2026-12-24).
//  * Staff "Add line" (admin_add_line_as) must save one service line, not two (2026-12-23).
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
  alter table public.user_profiles add column if not exists barangay_code text, add column if not exists city_municipality_code text,
    add column if not exists province_code text, add column if not exists region_code text;
  create table if not exists public.ph_locations (code text primary key, name text, location_type text, parent_code text, is_active boolean default true);
  create table if not exists public.outages (id uuid primary key default gen_random_uuid(), tenant_id uuid, areas text[] not null default '{}',
    title text, message text, ends_at timestamptz, resolved_at timestamptz, created_at timestamptz default now());
  create table if not exists public.staff_referral_rewards (id uuid primary key default gen_random_uuid(), tenant_id uuid, staff_user_id uuid, client_id uuid, amount numeric);
  alter table public.clients add column if not exists referred_by_staff_id uuid, add column if not exists address text;
  alter table public.payment_submissions add column if not exists collected_by uuid;
  create table if not exists public.role_permissions (tenant_id uuid not null, role text not null, permission text not null, allowed boolean not null, primary key (tenant_id, role, permission));
  create or replace function public.permission_catalog() returns text[] language sql as $f$ select array['clients', 'accounting', 'network'] $f$;
  create or replace function public.user_is_global_admin() returns boolean
  language sql stable security definer set search_path = public as $f$
    select exists (select 1 from public.platform_admins pa where pa.user_id = auth.uid());
  $f$;
  alter table public.repair_records add column if not exists arrived_at timestamptz;
  alter table public.repair_job_crew add column if not exists repair_id uuid, add column if not exists user_id uuid, add column if not exists status text;
`)
await applyMigrations(db, [
  ...(process.env.MIGRATIONS || '').split(',').filter(Boolean),
  '20261016090000_installation_fee_only.sql',
  '20261025090000_pay_all_bills_one_receipt.sql',
  '20261103160000_referral_both_active.sql',
  '20261105140000_ops_signals_spine.sql',
  '20261128100000_multi_business_referrals.sql',
  '20261128120000_billing_sms.sql',
  '20261128130000_plan_change_by_approval.sql',
  '20261128140000_plan_change_insert_guard.sql',
  '20261128170000_sms_alerts.sql',
  '20261203170000_claim_existing_client.sql',
  '20261204230000_area_only_plans.sql',
  '20261206120000_admin_manual_referrer.sql',
  '20261206130000_admin_referrer_no_self.sql',
  '20261206150000_multi_line_accounts.sql',
  '20261206151000_multi_line_staff.sql',
  '20261206170000_multi_line_followups.sql',
  '20261206210000_billing_event_emails.sql',
  '20261208120000_billing_notifications_prorating_and_newline.sql',
  '20261209120000_install_before_payment_and_signup_area.sql',
  '20261209130000_installed_unpaid_cannot_be_withdrawn.sql',
  '20261209140000_installed_unpaid_staff_only.sql',
  '20261211090000_business_billing.sql',
  '20261211100000_business_lock_enforcement.sql',
  '20261211120000_my_business_logo.sql',
  '20261211210000_stockman_role.sql',
  '20261212090000_business_plans.sql',
  '20261212100000_feature_gating.sql',
  '20261212110000_plan_followups.sql',
  '20261215130000_payment_methods_maya_gotyme_bpi.sql',
  '20261217120000_router_gateway_catchup.sql',
  '20261210180000_router_sync_readonly.sql',
  '20261217140000_router_app_commands.sql',
  '20261217150000_router_app_commands_tighten.sql',
  '20261217160000_router_plan_change_guard.sql',
  '20261217170000_router_plan_change_guard_v2.sql',
  '20261218120000_router_group_code_model.sql',
  '20261218130000_client_services_backfill.sql',
  '20261219100000_sync_client_service_from_clients.sql',
  // In the order they went live: the first creates the function, the second replaces it.
  '20261222220000_pending_install_plan.sql',
  '20261222083000_install_plan_handoff.sql',
  '20261224100000_router_profile_by_group.sql',
  '20261224110000_new_customer_application.sql',
  '20261224120000_add_line_once.sql',
])
await seed(db)

const T = ID.tenant
const TECH = 'f0000000-0000-0000-0000-000000000002'
const GATEWAY = 'f0000000-0000-0000-0000-000000000003'
const SITE = 'f1000000-0000-0000-0000-000000000001'
const ROUTER = 'f2000000-0000-0000-0000-00000000000a'
await db.exec(`
  update public.tenants set install_fee = 250 where id = '${T}';
  insert into auth.users (id, email) values ('${TECH}', 'tech@pkc.test'), ('${GATEWAY}', 'gw@pkc.test');
  insert into public.tenant_users (user_id, tenant_id, role) values ('${TECH}', '${T}', 'technician');
  insert into public.network_sites (id, tenant_id, name) values ('${SITE}', '${T}', 'Main');
  insert into public.network_devices (id, tenant_id, site_id, name, device_type) values ('${ROUTER}', '${T}', '${SITE}', 'CCR_A', 'mikrotik');
  insert into public.gateway_accounts (user_id, tenant_id, site_id) values ('${GATEWAY}', '${T}', '${SITE}');
  insert into public.plan_profile_map (device_id, plan_id, group_code, profile_name)
    select '${ROUTER}', p.id, g, g || '-' || split_part(p.plan_name, '_', 2)
    from public.internet_plans p, unnest(array['G1', 'G2']) g where p.tenant_id = '${T}' and p.active;
`)

const one = async (sql, params) => (await db.query(sql, params)).rows[0]
let n = 0
async function newCustomer({ router = null, group = 'G2' } = {}) {
  n += 1
  const user = `c1000000-0000-0000-0000-${String(n).padStart(12, '0')}`
  await db.query(`insert into auth.users (id, email) values ($1, $2)`, [user, `new${n}@pkc.test`])
  const client = (await one(
    `insert into public.clients (id, tenant_id, customer_name, user_id, email, account_status, installation_status)
     values (gen_random_uuid(), $1, $2, $3, $4, 'Inactive', 'Pending') returning id`, [T, `New ${n}`, user, `new${n}@pkc.test`])).id
  if (router) {
    await db.query(`update public.clients set pppoe_name = $2 where id = $1`, [client, `new_${n}`])
    await db.query(`update public.client_services set device_id = $2, group_code = $3 where client_id = $1`, [client, router, group])
  }
  return { user, client }
}
const submitSql = `select public.submit_plan_purchase_v2(p_client_id => $1, p_requested_plan => $2, p_amount => $3, p_payment_mode => 'Manual',
  p_payment_method => 'Cash', p_payment_proof_path => $4, p_replace_service_request_id => $5) id`
const apply = async ({ user, client }, plan, { amount = 250, replace = null } = {}) =>
  (await asUser(db, user, () => db.query(submitSql, [client, plan, amount, `${user}/receipt.jpg`, replace]))).rows[0].id
const state = (client) => one(
  `select c.plan_name as customer_plan, (select string_agg(coalesce(p.plan_name, 'none'), ',') from public.client_services s
     left join public.internet_plans p on p.id = s.plan_id where s.client_id = c.id) as line_plan
   from public.clients c where c.id = $1`, [client])
const commands = async (client) => (await db.query(
  `select q.action || ':' || coalesce(q.desired_profile, '-') c from public.device_commands q
   join public.client_services s on s.id = q.client_service_id where s.client_id = $1 order by q.created_at`, [client])).rows.map((r) => r.c).join(' ')
const withdraw = ({ user }, request) =>
  asUser(db, user, () => db.query(`select public.cancel_scheduled_plan_change($1)`, [request]))

section('Applying')
await t('a new customer can submit an application; the plan goes on the pending line', async () => {
  const who = await newCustomer()
  const request = await apply(who, 'G1_P750')
  const got = await one(
    `select r.status, r.requested_plan, s.status as payment, (select count(*)::int from public.repair_records j
       where j.service_request_id = r.id and j.job_type = 'installation') as jobs
     from public.service_requests r join public.payment_submissions s on s.service_request_id = r.id where r.id = $1`, [request])
  eq(JSON.stringify(got), JSON.stringify({ status: 'Payment Pending', requested_plan: 'G1_P750', payment: 'Pending', jobs: 1 }), 'application')
  eq((await state(who.client)).line_plan, 'G1_P750', 'line plan')
})
await t('the customer record shows no plan until the installation is done', async () => {
  const who = await newCustomer()
  await apply(who, 'G1_P750')
  eq((await state(who.client)).customer_plan, null, 'customer plan')
})
await t('a line that staff already put on a router: accepted, and nothing is sent to the router yet', async () => {
  const who = await newCustomer({ router: ROUTER })
  await apply(who, 'G1_P1000')
  eq((await state(who.client)).line_plan, 'G1_P1000', 'line plan')
  eq(await commands(who.client), '', 'commands')
})
await t('the line keeps the plan when the customer record is edited afterwards', async () => {
  const who = await newCustomer()
  await apply(who, 'G1_P750')
  await asUser(db, who.user, () => db.query(`update public.clients set latitude = 7.3, longitude = 125.8 where id = $1`, [who.client]))
  await db.query(`update public.clients set pppoe_name = 'late_login' where id = $1`, [who.client])
  eq((await state(who.client)).line_plan, 'G1_P750', 'line plan')
})

section('Applying again')
await t('withdrawn, then the same plan again', async () => {
  const who = await newCustomer()
  await withdraw(who, await apply(who, 'G1_P750'))
  await apply(who, 'G1_P750')
  eq((await state(who.client)).line_plan, 'G1_P750', 'line plan')
})
await t('rejected by Accounting, then the same plan again', async () => {
  const who = await newCustomer()
  const request = await apply(who, 'G1_P750')
  const payment = (await one(`select id from public.payment_submissions where service_request_id = $1`, [request])).id
  await db.query(`select public.reject_payment_submission_as($1, $2, 'Blurry receipt')`, [payment, ID.acc])
  await apply(who, 'G1_P750')
  eq((await one(`select count(*)::int n from public.payment_submissions where client_id = $1 and status = 'Pending'`, [who.client])).n, 1, 'waiting payments')
})
await t('a new application for another plan replaces the first, also on a router line', async () => {
  for (const router of [null, ROUTER]) {
    const who = await newCustomer({ router })
    const first = await apply(who, 'G1_P750')
    await apply(who, 'G1_P1500', { replace: first })
    eq((await one(`select status from public.service_requests where id = $1`, [first])).status, 'Cancelled', 'first application')
    eq((await state(who.client)).line_plan, 'G1_P1500', 'line plan')
  }
})

section('Finishing the installation')
await t('the job is closed: the customer gets the plan they applied for, on the line\'s own group', async () => {
  const who = await newCustomer({ router: ROUTER, group: 'G2' })
  const request = await apply(who, 'G1_P1500')
  await db.query(`update public.repair_records set technician_user_id = $2, status = 'Completed' where service_request_id = $1`, [request, TECH])
  eq(JSON.stringify(await state(who.client)), JSON.stringify({ customer_plan: 'G1_P1500', line_plan: 'G1_P1500' }), 'plans')
  eq(await commands(who.client), 'create:G2-P1500', 'commands')
})

section('A line added by staff')
const addLine = async (plan) => {
  const { r } = await one(`select public.admin_add_line_as($1, $2, 'Shop', 'Pindasan, Mabini', 'Purok 2', $3, null) r`, [ID.acc, ID.c1, plan])
  return { user: ID.u1, client: r.id, job: r.job_id }
}
await t('is saved once, waiting for installation, on the plan staff picked', async () => {
  const { client } = await addLine('G1_P1000')
  const lines = (await db.query(`select status, installation_status from public.client_services where client_id = $1`, [client])).rows
  eq(JSON.stringify(lines), JSON.stringify([{ status: 'pending', installation_status: 'For installation' }]), 'lines')
  eq((await state(client)).line_plan, 'G1_P1000', 'line plan')
})
await t('finishing its installation sends one command to the router', async () => {
  const { client, job } = await addLine('G1_P1000')
  await db.query(`update public.clients set pppoe_name = 'shop_line' where id = $1`, [client])
  await db.query(`update public.client_services set device_id = $2, group_code = 'G2' where client_id = $1`, [client, ROUTER])
  await db.query(`update public.repair_records set technician_user_id = $2, status = 'Completed' where id = $1`, [job, TECH])
  eq(await commands(client), 'create:G2-P1000', 'commands')
})
await t('added without a plan: the customer can apply for one in the app', async () => {
  const line = await addLine(null)
  await apply(line, 'G1_P1500')
  eq((await state(line.client)).line_plan, 'G1_P1500', 'line plan')
})

section('Guards still hold')
await t('a customer cannot set their own plan by hand', async () => {
  const who = await newCustomer()
  await rejects(() => asUser(db, who.user, () => db.query(`update public.clients set plan_name = 'G1_P2000' where id = $1`, [who.client])),
    /only change your contact and location details/i)
})
await t('nor in the same transaction, right after applying', async () => {
  const who = await newCustomer()
  await db.exec('begin')
  try {
    await apply(who, 'G1_P750')
    await asUser(db, who.user, () => db.exec(`do $x$ begin
      update public.clients set plan_name = 'G1_P2000' where id = '${who.client}';
      raise exception 'the edit went through';
    exception when others then
      if sqlerrm not ilike '%only change your contact and location details%' then raise; end if;
    end $x$`))
  } finally {
    await db.exec('rollback')
  }
})
await t('an installed customer cannot switch the line to a faster plan by applying', async () => {
  const before = (await state(ID.c1)).line_plan
  await apply({ user: ID.u1, client: ID.c1 }, 'G1_P2000', { amount: 2000 }).catch(() => {})
  eq((await state(ID.c1)).line_plan, before, 'line plan')
  ok(before.includes('G1_P750'), before)
})

summary()
