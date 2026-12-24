// Router uplink groups (G1/G2): every command the database queues must carry the profile of the line's
// OWN group. plan_profile_map holds a G1 and a G2 row per router + plan, so a lookup that forgets the
// group can send a G2 customer to the G1 uplink (happened live on 2026-12-23).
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
// What the technician's app does: the job is closed, and installation_job_done switches the line on.
async function closeInstallJob(client) {
  const job = (await one(
    `insert into public.repair_records (client_id, status, problem_description, job_type, technician_user_id)
     values ($1, 'In Progress', 'New installation', 'installation', $2) returning id`, [client, TECH])).id
  await db.query(`update public.repair_records set status = 'Completed' where id = $1`, [job])
}
const every = [['A', 'G1'], ['A', 'G2'], ['B', 'G1'], ['B', 'G2']]

section('Install finish')
for (const [router, group] of every) {
  await t(`router ${router}, ${group}: the account is created on ${group}`, async () => {
    const { client, service } = await addLine(router, group)
    await finishInstall(client)
    eq(await commands(service), `create:${group}-P750`, 'commands')
  })
}
await t('closing the installation job creates a G2 line on G2, once', async () => {
  const { client, service } = await addLine('A', 'G2')
  await closeInstallJob(client)
  eq((await one(`select status from public.client_services where id = $1`, [service])).status, 'active', 'line status')
  eq(await commands(service), 'create:G2-P750', 'commands')
})
await t('staff provision a G2 line, then the technician finishes it: still G2 (2026-12-23)', async () => {
  const { client, service } = await addLine('A', 'G2', { plan: 'G1_P1500' })
  await queue(ADMIN, service, 'create')
  await commandsDone()
  await finishInstall(client)
  eq(await commands(service), 'create:G2-P1500 create:G2-P1500', 'commands')
})
await t('a terminated G2 line that comes back stays on G2', async () => {
  const { client, service } = await addLine('A', 'G2', { installed: true })
  await setClient(client, 'Terminated', 'Inactive')
  await finishInstall(client)
  const sent = (await commands(service)).split(' ')
  ok(sent.length > 0 && sent.every((c) => c === 'create:G2-P750'), `commands: ${sent.join(' ')}`)
})

section('Plan change')
for (const [router, group] of every) {
  await t(`router ${router}, ${group}: a new plan keeps the line on ${group}`, async () => {
    const { client, service } = await addLine(router, group, { installed: true })
    await changePlan(client, 'G1_P1000')
    eq(await commands(service), `change_profile:${group}-P1000`, 'commands')
  })
}

section('Staff function')
for (const [router, group] of every) {
  await t(`router ${router}, ${group}: every action uses ${group}`, async () => {
    const { service } = await addLine(router, group, { installed: true })
    for (const [action, profile] of [['create', `${group}-P750`], ['change_profile', `${group}-P750`],
      ['reconnect', `${group}-P750`], ['suspend', 'Reminder'], ['disconnect', '-']]) {
      await queue(ADMIN, service, action)
      eq(await commands(service), `${action}:${profile}`, action)
      await db.query(`delete from public.device_commands where client_service_id = $1`, [service])
    }
  })
}
await t('an empty or unknown action is refused', async () => {
  const { service } = await addLine('A', 'G1', { installed: true })
  await rejects(() => queue(ADMIN, service, null), /Unknown action/)
  await rejects(() => queue(ADMIN, service, 'reboot'), /Unknown action/)
})
await t('a technician cannot send router commands', async () => {
  const { service } = await addLine('A', 'G1', { installed: true })
  await rejects(() => queue(TECH, service, 'suspend'), /Only network staff/)
})

section('Group without a profile: refuse, never use the other group')
await db.query(
  `delete from public.plan_profile_map m using public.internet_plans p
   where p.id = m.plan_id and p.plan_name = 'G1_P2000' and m.device_id = $1 and m.group_code = 'G2'`, [ROUTERS.A])
const activate = (service) =>
  db.query(`update public.client_services set status = 'active', installation_status = 'Installed' where id = $1`, [service])
await t('install finish is refused with the group in the message', async () => {
  const { service } = await addLine('A', 'G2', { plan: 'G1_P2000' })
  await rejects(() => activate(service), /CCR_A has no profile for plan G1_P2000 on G2/)
  eq(await commands(service), '', 'commands')
})
await t('closing the installation job is refused too, and the customer is not switched on', async () => {
  const { client, service } = await addLine('A', 'G2', { plan: 'G1_P2000' })
  await rejects(() => closeInstallJob(client), /CCR_A has no profile for plan G1_P2000 on G2/)
  eq((await one(`select account_status from public.clients where id = $1`, [client])).account_status, 'Inactive', 'account')
  eq(await commands(service), '', 'commands')
})
await t('the other group on the same router and plan still works', async () => {
  const { service } = await addLine('A', 'G1', { plan: 'G1_P2000' })
  await activate(service)
  eq(await commands(service), 'create:G1-P2000', 'commands')
})
await t('a plan change sends nothing and raises a signal', async () => {
  const { client, service } = await addLine('A', 'G2', { installed: true })
  await changePlan(client, 'G1_P2000')
  eq(await commands(service), '', 'commands')
  const s = await one(`select summary, details->>'group_code' g from public.ops_signals where kind = 'router_profile_missing' and entity_id = $1`, [service])
  ok(s && /no profile for it on G2/.test(s.summary), `signal: ${s?.summary}`)
  eq(s.g, 'G2', 'signal group')
})
await t('the staff function is refused', async () => {
  const { service } = await addLine('A', 'G2', { plan: 'G1_P2000' })
  await rejects(() => queue(ADMIN, service, 'create'), /no profile for the line's plan on G2/)
})

section('The plan change flag closes once the router has the new speed')
const flag = async (service) =>
  (await one(`select status from public.ops_signals where kind = 'router_profile_missing' and entity_id = $1`, [service]))?.status
const routerDid = (service, profile) =>
  db.query(`update public.device_commands set status = 'done', finished_at = now()
            where client_service_id = $1 and desired_profile = $2`, [service, profile])
await t('an older command that finishes late leaves it open', async () => {
  const { client, service } = await addLine('A', 'G2', { installed: true })
  await changePlan(client, 'G1_P1000')
  await changePlan(client, 'G1_P2000')
  eq(await commands(service), 'change_profile:G2-P1000', 'commands')
  await routerDid(service, 'G2-P1000')
  eq(await flag(service), 'open', 'flag')
})
await t('it closes after the speed is set and Change profile is done, for that line only', async () => {
  const { client, service } = await addLine('A', 'G2', { installed: true })
  const other = await addLine('A', 'G2', { installed: true })
  await changePlan(client, 'G1_P2000')
  await changePlan(other.client, 'G1_P2000')
  await db.query(
    `insert into public.plan_profile_map (device_id, plan_id, group_code, profile_name)
     select $1, id, 'G2', 'G2-P2000' from public.internet_plans where tenant_id = $2 and plan_name = 'G1_P2000'`, [ROUTERS.A, T])
  await queue(ADMIN, service, 'change_profile')
  eq(await flag(service), 'open', 'flag before the router has done it')
  await routerDid(service, 'G2-P2000')
  eq([await flag(service), await flag(other.service)].join(','), 'resolved,open', 'this line, the other line')
})
await t('it opens again at the next plan change that cannot reach the router', async () => {
  const { client, service } = await addLine('B', 'G2', { installed: true })
  await db.query(`delete from public.plan_profile_map m using public.internet_plans p
                  where p.id = m.plan_id and p.plan_name = 'G1_P1500' and m.device_id = $1 and m.group_code = 'G2'`, [ROUTERS.B])
  await changePlan(client, 'G1_P1500')
  await changePlan(client, 'G1_P1000')
  await routerDid(service, 'G2-P1000')
  eq(await flag(service), 'resolved', 'back on a plan the router knows')
  await changePlan(client, 'G1_P1500')
  eq(await flag(service), 'open', 'flag')
})

section('Unchanged')
await t('a business without routers is not affected', async () => {
  const client = (await one(
    `insert into public.clients (id, tenant_id, customer_name, account_status, installation_status)
     values (gen_random_uuid(), $1, 'No router', 'Inactive', 'Pending') returning id`, [ID.tenant2])).id
  await finishInstall(client)
  const line = await one(`select id, status from public.client_services where client_id = $1`, [client])
  eq(line.status, 'active', 'line status')
  eq(await commands(line.id), '', 'commands')
})
await t('signed-in users cannot run the trigger functions, visitors cannot run the staff function', async () => {
  const p = await one(`select has_function_privilege('authenticated', 'public.router_activation_check()', 'execute') a,
    has_function_privilege('authenticated', 'public.router_queue_from_service()', 'execute') b,
    has_function_privilege('anon', 'public.queue_router_command(uuid, text)', 'execute') c,
    has_function_privilege('authenticated', 'public.queue_router_command(uuid, text)', 'execute') d,
    has_function_privilege('authenticated', 'public.resolve_command_signals()', 'execute') e`)
  eq([p.a, p.b, p.c, p.d, p.e].join(','), 'false,false,false,true,false', 'privileges')
})

summary()
