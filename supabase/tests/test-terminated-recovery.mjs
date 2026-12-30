// How a terminated customer comes back on (PKC-00082, 2026-12-30): when a payment leaves nothing overdue. The PHP 250
// reconnection fee holds the line only if accounting billed it after the termination.
import { createDb } from './lib.mjs'
import { applyMigrations } from './migrate.mjs'
import { ID, seed, addBill } from './seed.mjs'
import { t, eq, ok, section, summary } from './kit.mjs'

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
await db.query(
  `insert into public.plan_profile_map (device_id, plan_id, group_code, profile_name)
   select $1, id, 'G1', 'G1-' || split_part(plan_name, '_', 2) from public.internet_plans where tenant_id = $2 and active`,
  [ROUTER, T],
)

const q = async (sql, params) => (await db.query(sql, params)).rows
const one = async (sql, params) => (await q(sql, params))[0]
const state = async (client) => {
  const c = await one(`select installation_status i, account_status a, disconnection_flag f from public.clients where id = $1`, [client])
  return `${c.i}/${c.a}/${c.f}`
}
const OFF = 'Terminated/Inactive/true'
const ON = 'Installed/Active/false'
const commands = async (client) =>
  (await q(`select dc.action || ':' || coalesce(dc.desired_profile, '-') c from public.device_commands dc
            join public.client_services cs on cs.id = dc.client_service_id
            where cs.client_id = $1 order by dc.created_at`, [client])).map((r) => r.c).join(' ')
const alerts = async (client) =>
  Number((await one(`select count(*) n from public.ops_signals where kind = 'router_reconnect_not_queued' and entity_id = $1 and status = 'open'`, [client])).n)
// Like the website and app: the payment is not the first statement of its transaction.
const pay = async (client, bill, amount) => {
  await db.exec('begin')
  await db.query('select pg_sleep(0.01)')
  await q(`insert into public.payments (tenant_id, client_id, billing_id, amount_paid, payment_date, payment_method)
     values ($1, $2, $3, $4, current_date, 'Cash')`, [T, client, bill, amount])
  await db.exec('commit')
}
const addFee = async (client, { status = 'Unpaid', amount = 250, billed = 0 } = {}) =>
  (await one(`insert into public.billing (tenant_id, client_id, bill_id, status, bill_type, bill_date, due_date, amount_due, original_amount, final_amount, billing_period_start)
    values ($1, $2, gen_random_uuid()::text, $3, 'Reconnection Fee', current_date + $4::int, current_date + $4::int + 3, $5, $5, $5, current_date + $4::int) returning id`,
    [T, client, status, billed, amount])).id

let n = 0
// A customer whose line was on the router and was terminated 5 days ago for one overdue bill.
async function terminated({ router = true } = {}) {
  n += 1
  const client = (await one(
    `insert into public.clients (id, tenant_id, customer_name, plan_name, pppoe_name, account_status, installation_status)
     values (gen_random_uuid(), $1, $2, 'G1_P750', $3, 'Inactive', 'Pending') returning id`, [T, `Line ${n}`, `line_${n}`])).id
  if (router) await db.query(`update public.client_services set device_id = $2, group_code = 'G1' where client_id = $1`, [client, ROUTER])
  await db.query(`update public.clients set installation_status = 'Installed', account_status = 'Active' where id = $1`, [client])
  const overdue = await addBill(db, { client, billId: `OLD-${n}`, amount: 750, dueOffset: -20, periodStartOffset: -45 })
  await db.query(`update public.clients set installation_status = 'Terminated', account_status = 'Inactive', disconnection_flag = true where id = $1`, [client])
  await db.query(`delete from public.audit_log where client_id = $1`, [client])
  await db.query(`insert into public.audit_log (tenant_id, client_id, changed_by_email, field_name, old_value, new_value, changed_at)
    values ($1, $2, 'system (billing)', 'auto_terminated', 'Installed', 'Terminated', now() - interval '5 days')`, [T, client])
  await db.query(`delete from public.device_commands where client_service_id in (select id from public.client_services where client_id = $1)`, [client])
  eq(await state(client), OFF, 'start')
  return { client, overdue }
}

section('No reconnection fee was billed')
await t('paying the overdue bill turns the line back on, with one router command', async () => {
  const { client, overdue } = await terminated()
  await pay(client, overdue, 750)
  eq(await state(client), ON)
  const sent = await commands(client)
  ok(/^(create|reconnect):G1-P750$/.test(sent), `commands: ${sent}`)
  eq(await alerts(client), 0, 'alerts')
  const log = await one(`select new_value v from public.audit_log where client_id = $1 and field_name = 'auto_reconnected'`, [client])
  ok(/no reconnection fee billed/.test(log?.v), `history: ${log?.v}`)
})
await t('a bill that is not overdue yet does not hold the line (PKC-00082, 2026-12-30)', async () => {
  const { client, overdue } = await terminated()
  await addBill(db, { client, billId: `NEXT-${n}`, amount: 750, dueOffset: 5, periodStartOffset: -10 })
  eq(await state(client), OFF, 'before paying')
  await pay(client, overdue, 750)
  eq(await state(client), ON)
})
await t('paying only part of the overdue bill does not', async () => {
  const { client, overdue } = await terminated()
  await pay(client, overdue, 700)
  eq(await state(client), OFF)
  eq(await commands(client), '', 'commands')
})
await t('cancelled, zero-amount and pre-termination fees do not count as billed', async () => {
  const { client, overdue } = await terminated()
  await addFee(client, { status: 'Cancelled' })
  await addFee(client, { amount: 0, billed: -1 })
  await pay(client, await addFee(client, { billed: -40 }), 250)
  eq(await state(client), OFF, 'before paying the bill')
  await pay(client, overdue, 750)
  eq(await state(client), ON)
})

section('A reconnection fee was billed after the termination')
await t('the line stays off until the fee is paid too, even before the fee is due', async () => {
  const { client, overdue } = await terminated()
  const fee = await addFee(client)
  await pay(client, overdue, 750)
  eq(await state(client), OFF, 'fee unpaid')
  await pay(client, fee, 250)
  eq(await state(client), ON, 'fee paid')
})
await t('paying the fee alone is not enough', async () => {
  const { client } = await terminated()
  await pay(client, await addFee(client), 250)
  eq(await state(client), OFF)
})

section('Nothing was paid')
for (const status of ['Cancelled', 'Waived']) {
  await t(`a ${status.toLowerCase()} overdue bill does not turn the line back on`, async () => {
    const { client, overdue } = await terminated()
    await db.query(`update public.billing set status = $2 where id = $1`, [overdue, status])
    eq(await state(client), OFF)
    eq(await commands(client), '', 'commands')
  })
}
await t('a new bill for a customer with nothing overdue does not either; paying it does', async () => {
  const { client, overdue } = await terminated()
  await db.query(`delete from public.billing where id = $1`, [overdue])
  const next = await addBill(db, { client, billId: `NEW-${n}`, amount: 750, dueOffset: 20, periodStartOffset: 0 })
  eq(await state(client), OFF, 'bill added')
  await pay(client, next, 750)
  eq(await state(client), ON, 'bill paid')
})

section('Router handoff')
await t('staff are alerted when the restored line got no router command', async () => {
  const { client, overdue } = await terminated()
  await db.query(`update public.client_services set plan_id = null where client_id = $1`, [client])
  await db.exec(`create temp table saved_map as select * from public.plan_profile_map; delete from public.plan_profile_map`)
  await pay(client, overdue, 750)
  await db.exec(`insert into public.plan_profile_map select * from saved_map; drop table saved_map`)
  eq(await state(client), ON)
  eq(await commands(client), '', 'commands')
  eq(await alerts(client), 1, 'alerts')
})
await t('a line with no router comes back without an alert', async () => {
  const { client, overdue } = await terminated({ router: false })
  eq((await one(`select count(device_id) n from public.client_services where client_id = $1`, [client])).n, 0, 'routers on the line')
  await pay(client, overdue, 750)
  eq(await state(client), ON)
  eq(await commands(client), '', 'commands')
  eq(await alerts(client), 0, 'alerts')
})
await t('an active customer who pays is left alone', async () => {
  const bill = await addBill(db, { client: ID.c1, billId: 'ACT-1', amount: 750, dueOffset: -2 })
  await pay(ID.c1, bill, 750)
  eq((await one(`select count(*) n from public.audit_log where client_id = $1 and field_name = 'auto_reconnected'`, [ID.c1])).n, 0)
})

summary()
