// PKC 2026-12-26: Change plan on the Network tab must really change an existing line's plan (billing +
// router), e.g. G1-P750 -> G1-P1000, instead of failing with 'This line has no plan set yet'.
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
  '20261103160000_referral_both_active.sql',
  '20261105140000_ops_signals_spine.sql',
  '20261128100000_multi_business_referrals.sql',
  '20261211090000_business_billing.sql',
  '20261211100000_business_lock_enforcement.sql',
  '20261211120000_my_business_logo.sql',
  '20261211210000_stockman_role.sql',
  '20261212090000_business_plans.sql',
  '20261212100000_feature_gating.sql',
  '20261212110000_plan_followups.sql',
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
  '20261226100000_network_change_line_plan.sql',
])
await seed(db)

const T = ID.tenant
const ADMIN = 'f0000000-0000-0000-0000-000000000001'
const TECH = 'f0000000-0000-0000-0000-000000000002'
const GATEWAY = 'f0000000-0000-0000-0000-000000000003'
const SITE = 'f1000000-0000-0000-0000-000000000001'
const ROUTERS = { A: 'f2000000-0000-0000-0000-00000000000a', B: 'f2000000-0000-0000-0000-00000000000b' }
await db.exec(`
  insert into auth.users (id, email) values ('${ADMIN}', 'admin@pkc.test'), ('${TECH}', 'tech@pkc.test'), ('${GATEWAY}', 'gw@pkc.test');
  insert into public.tenant_users (user_id, tenant_id, role) values ('${ADMIN}', '${T}', 'admin'), ('${TECH}', '${T}', 'technician');
  insert into public.network_sites (id, tenant_id, name) values ('${SITE}', '${T}', 'Main');
  insert into public.network_devices (id, tenant_id, site_id, name, device_type) values
    ('${ROUTERS.A}', '${T}', '${SITE}', 'CCR_A', 'mikrotik'), ('${ROUTERS.B}', '${T}', '${SITE}', 'CCR_B', 'mikrotik');
  insert into public.gateway_accounts (user_id, tenant_id, site_id) values ('${GATEWAY}', '${T}', '${SITE}');
`)
// The two routers store their rows in opposite order, so a pass cannot depend on which row comes first.
for (const [router, groups] of [['A', ['G1', 'G2']], ['B', ['G2', 'G1']]]) {
  for (const group of groups) {
    await db.query(
      `insert into public.plan_profile_map (device_id, plan_id, group_code, profile_name)
       select $1, id, $2, $2 || '-' || split_part(plan_name, '_', 2) from public.internet_plans where tenant_id = $3 and active`,
      [ROUTERS[router], group, T],
    )
  }
}

const q = async (sql, params) => (await db.query(sql, params)).rows
const one = async (sql, params) => (await q(sql, params))[0]
const setClient = (client, installation, account) =>
  db.query(`update public.clients set installation_status = $2, account_status = $3 where id = $1`, [client, installation, account])
const finishInstall = (client) => setClient(client, 'Installed', 'Active')
const changePlan = (client, plan) => db.query(`update public.clients set plan_name = $2 where id = $1`, [client, plan])
const queue = (user, service, action) =>
  asUser(db, user, () => db.query(`select public.queue_router_command($1, $2)`, [service, action]))
const commandsDone = () => db.exec(`update public.device_commands set status = 'done', finished_at = now()`)
const commands = async (service) =>
  (await q(`select action || ':' || coalesce(desired_profile, '-') c from public.device_commands
            where client_service_id = $1 order by created_at, action`, [service])).map((r) => r.c).join(' ')
let n = 0
async function addLine(router, group, { plan = 'G1_P750', installed = false } = {}) {
  n += 1
  const client = (await one(
    `insert into public.clients (id, tenant_id, customer_name, plan_name, pppoe_name, account_status, installation_status)
     values (gen_random_uuid(), $1, $2, $3, $4, 'Inactive', 'Pending') returning id`, [T, `Line ${n}`, plan, `line_${n}`])).id
  const service = (await one(
    `update public.client_services set device_id = $2, group_code = $3 where client_id = $1 returning id`, [client, ROUTERS[router], group])).id
  if (installed) {
    await finishInstall(client)
    eq((await one(`select status from public.client_services where id = $1`, [service])).status, 'active', 'line status')
    await db.query(`delete from public.device_commands where client_service_id = $1`, [service])
  }
  return { client, service }
}
const every = [["A", "G1"], ["A", "G2"], ["B", "G1"], ["B", "G2"]]
const change = (user, service, plan) =>
  asUser(db, user, async () => (await db.query(`select public.network_change_line_plan($1, (select id from public.internet_plans where tenant_id = $3 and plan_name = $2)) r`, [service, plan, T])).rows[0].r)
const planOf = async (client) => (await one(`select plan_name from public.clients where id = $1`, [client])).plan_name
const linePlan = async (service) => (await one(`select p.plan_name from public.client_services cs join public.internet_plans p on p.id = cs.plan_id where cs.id = $1`, [service])).plan_name

section('Network tab: change plan')
for (const [router, group] of every) {
  await t(`router ${router}, ${group}: P750 -> P1000 changes the plan and moves the router on ${group}`, async () => {
    const { client, service } = await addLine(router, group, { installed: true })
    eq(await change(ADMIN, service, 'G1_P1000'), 'changed', 'result')
    eq(await planOf(client), 'G1_P1000', 'customer plan (billing)')
    eq(await linePlan(service), 'G1_P1000', 'line plan')
    eq(await commands(service), `change_profile:${group}-P1000`, 'commands')
  })
}
await t('the same plan only re-sends its profile', async () => {
  const { client, service } = await addLine('A', 'G1', { installed: true })
  eq(await change(ADMIN, service, 'G1_P750'), 'reapplied', 'result')
  eq(await planOf(client), 'G1_P750', 'plan')
  eq(await commands(service), 'change_profile:G1-P750', 'commands')
})
await t('a command still running blocks it, nothing changes', async () => {
  const { client, service } = await addLine('A', 'G1', { installed: true })
  await change(ADMIN, service, 'G1_P1000')
  await rejects(() => change(ADMIN, service, 'G1_P1500'), /still running/)
  eq(await planOf(client), 'G1_P1000', 'plan')
  await commandsDone()
  eq(await change(ADMIN, service, 'G1_P1500'), 'changed', 'after the router finished')
  eq(await planOf(client), 'G1_P1500', 'plan')
})
await t('a technician cannot change the plan', async () => {
  const { client, service } = await addLine('A', 'G1', { installed: true })
  await rejects(() => change(TECH, service, 'G1_P1000'), /Only network staff/)
  eq(await planOf(client), 'G1_P750', 'plan')
  eq(await commands(service), '', 'commands')
})
await t('a line that is not installed is refused', async () => {
  const { client, service } = await addLine('A', 'G1')
  await rejects(() => change(ADMIN, service, 'G1_P1000'), /installed and active/)
  eq(await planOf(client), 'G1_P750', 'plan')
})
await t('no profile for the new plan on the group: refused with names, nothing changes', async () => {
  const { client, service } = await addLine('A', 'G2', { installed: true })
  await db.query(`delete from public.plan_profile_map m using public.internet_plans p
                  where p.id = m.plan_id and p.plan_name = 'G1_P2000' and m.device_id = $1 and m.group_code = 'G2'`, [ROUTERS.A])
  await rejects(() => change(ADMIN, service, 'G1_P2000'), /CCR_A has no profile for plan G1_P2000 on G2/)
  eq(await planOf(client), 'G1_P750', 'plan')
  eq(await commands(service), '', 'commands')
})
await t("another business's plan is refused", async () => {
  const { service } = await addLine('A', 'G1', { installed: true })
  const other = (await one(`select id from public.internet_plans where tenant_id = $1 limit 1`, [ID.tenant2]))?.id
  if (other) await rejects(() => asUser(db, ADMIN, () => db.query(`select public.network_change_line_plan($1, $2)`, [service, other])), /not one of this business/)
})
await t("the customer's open request for that plan is closed", async () => {
  const { client, service } = await addLine('A', 'G1', { installed: true })
  const req = (await one(`insert into public.service_requests (user_id, client_id, request_type, requested_plan, status)
                          values ($2, $1, 'plan_change', 'G1_P1000', 'Awaiting Approval') returning id`, [client, ADMIN])).id
  await change(ADMIN, service, 'G1_P1000')
  eq((await one(`select status from public.service_requests where id = $1`, [req])).status, 'Completed', 'request')
})
await t('visitors cannot run it', async () => {
  const p = await one(`select has_function_privilege('anon', 'public.network_change_line_plan(uuid, uuid)', 'execute') a`)
  eq(p.a, false, 'anon')
})

summary()
