// Second security pass (2026-12-30): cross-business reads, hand-written job proof, and guessing emailed codes.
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
await applyMigrations(db, ['20261230130000_close_direct_write_holes.sql'])
// Live policies and tables that the schema snapshot does not have.
await db.exec(`
  create policy "admins read technician locations" on public.technician_locations for select to authenticated
    using (exists (select 1 from public.tenant_users tu where tu.user_id = (select auth.uid()) and tu.role = 'admin'));
  alter table public.user_profiles add column if not exists birthday date;
  alter table public.clients add column if not exists removed_at timestamptz;
  create or replace function public.actor_is_client_admin(p_client uuid) returns boolean language sql stable security definer set search_path = public as $f$
    select public.user_is_global_admin() or exists (select 1 from public.clients c join public.tenant_users tu on tu.tenant_id = c.tenant_id
      where c.id = p_client and tu.user_id = auth.uid() and tu.role = 'admin') $f$;
  revoke all on function public.actor_is_client_admin(uuid) from public, anon, authenticated; -- as on live
  create or replace function public.can_view_technician(p_tech uuid) returns boolean language sql stable security definer set search_path = public as $f$
    select auth.uid() is not null and exists (select 1 from public.tenant_users t where t.user_id = p_tech and t.role = 'technician' and (
      t.tenant_id in (select tu.tenant_id from public.tenant_users tu where tu.user_id = auth.uid())
      or t.tenant_id in (select c.tenant_id from public.clients c where c.user_id = auth.uid()))) $f$;
  drop policy if exists "authenticated users can view technician contact profiles" on public.user_profiles;
  create policy "authenticated users can view technician contact profiles" on public.user_profiles for select to authenticated using (public.can_view_technician(user_id));
  alter table public.user_profiles enable row level security;
  alter table public.profiles enable row level security;
  drop policy if exists "users can read own profile" on public.user_profiles;
  create policy "users can read own profile" on public.user_profiles for select to authenticated using (user_id = (select auth.uid()));
  drop policy if exists "Users can update their own profile" on public.profiles;
  create policy "Users can update their own profile" on public.profiles for update to authenticated using (id = (select auth.uid())) with check (id = (select auth.uid()));
  drop policy if exists "Users can read their own profile" on public.profiles;
  create policy "Users can read their own profile" on public.profiles for select to authenticated using (id = (select auth.uid()));
  drop trigger if exists profiles_role_guard on public.profiles;
  create or replace function public.guard_profile_role() returns trigger language plpgsql as $f$ begin return new; end $f$;
  create trigger profiles_role_guard before update on public.profiles for each row execute function public.guard_profile_role();
  alter table public.repair_records add column if not exists checklist jsonb, add column if not exists customer_signed_at timestamptz,
    add column if not exists completed_at timestamptz, add column if not exists started_at timestamptz;
  create or replace function public.guard_service_request_insert() returns trigger language plpgsql as $f$ begin return new; end $f$;
  drop trigger if exists service_requests_insert_guard on public.service_requests;
  create trigger service_requests_insert_guard before insert on public.service_requests for each row execute function public.guard_service_request_insert();
  alter table public.service_requests add column if not exists reviewed_by uuid, add column if not exists reviewed_at timestamptz,
    add column if not exists review_note text, add column if not exists payment_mode text, add column if not exists effective_at timestamptz;
  create table if not exists public.signup_codes (user_id uuid primary key references auth.users(id) on delete cascade, code_hash text not null,
    expires_at timestamptz not null, attempts integer not null default 0, created_at timestamptz not null default now());
  create table if not exists public.staff_email_codes (user_id uuid not null references auth.users(id) on delete cascade, purpose text not null, code_hash text not null,
    expires_at timestamptz not null, attempts integer not null default 0, created_at timestamptz not null default now(), primary key (user_id, purpose));
  create table if not exists public.cash_advances (id uuid primary key default gen_random_uuid(), tenant_id uuid, user_id uuid, amount numeric);
  create table if not exists public.payroll_advance_deductions (advance_id uuid, amount numeric, finalized boolean);
  create table if not exists public.tool_charges (id uuid primary key default gen_random_uuid(), tenant_id uuid, user_id uuid, amount numeric, cancelled_at timestamptz);
  create table if not exists public.payroll_tool_deductions (charge_id uuid, amount numeric, finalized boolean);
  create or replace function public.hr_is_manager(p_tenant uuid) returns boolean language sql stable security definer set search_path = public as $f$
    select auth.uid() is not null and public.actor_is_payment_staff(auth.uid(), p_tenant) $f$;
  insert into storage.buckets (id) values ('client-media') on conflict do nothing;
  drop policy if exists tenant_isolation_client_media_select on storage.objects;
  create policy tenant_isolation_client_media_select on storage.objects for select to authenticated using (bucket_id = 'client-media');
  drop policy if exists tenant_isolation_client_media_delete on storage.objects;
  create policy tenant_isolation_client_media_delete on storage.objects for delete to authenticated using (bucket_id = 'client-media' and exists (
    select 1 from public.clients c join public.tenant_users tu on tu.tenant_id = c.tenant_id
    where c.id::text = (storage.foldername(objects.name))[2] and tu.user_id = auth.uid()));
`)
if (!process.env.NO_FIX) await applyMigrations(db, ['20261230150000_close_remaining_holes.sql', '20261230160000_hide_technician_details.sql'])
await seed(db)

const T = ID.tenant
const COLL = 'e0000000-0000-0000-0000-000000000001'
const TECH = 'e0000000-0000-0000-0000-000000000002'
const TECH2 = 'e0000000-0000-0000-0000-000000000003' // technician of the other business
const ADMIN = 'e0000000-0000-0000-0000-000000000004'
const ADMIN2 = 'e0000000-0000-0000-0000-000000000005' // admin of the other business
const JOB = 'e2000000-0000-0000-0000-000000000001'
const ADV = 'e3000000-0000-0000-0000-000000000001'
await db.exec(`
  insert into auth.users (id, email) values ('${COLL}', 'coll@pkc.test'), ('${TECH}', 'tech@pkc.test'), ('${TECH2}', 'tech2@isp.test'),
    ('${ADMIN}', 'admin@pkc.test'), ('${ADMIN2}', 'admin2@isp.test');
  insert into public.tenant_users (user_id, tenant_id, role) values ('${COLL}', '${T}', 'collector'), ('${TECH}', '${T}', 'technician'),
    ('${TECH2}', '${ID.tenant2}', 'technician'), ('${ADMIN}', '${T}', 'admin'), ('${ADMIN2}', '${ID.tenant2}', 'admin');
  insert into public.profiles (id, email, role) values ('${TECH}', 'tech@pkc.test', 'technician') on conflict (id) do update set email = excluded.email, role = excluded.role;
  insert into public.user_profiles (user_id, full_name, mobile_number, birthday) values ('${TECH}', 'Tech One', '09170000009', '1999-01-01')
    on conflict (user_id) do update set full_name = excluded.full_name, mobile_number = excluded.mobile_number, birthday = excluded.birthday;
  insert into public.technician_locations (user_id, latitude, longitude) values ('${TECH}', 7, 125), ('${TECH2}', 8, 126);
  insert into public.repair_records (id, client_id, repair_date, problem_description, status, job_type, technician_user_id)
    values ('${JOB}', '${ID.c1}', current_date, 'Slow', 'Assigned', 'repair', '${TECH}');
  insert into public.cash_advances (id, tenant_id, user_id, amount) values ('${ADV}', '${T}', '${TECH}', 500);
  insert into storage.objects (bucket_id, name, owner) values
    ('client-media', 'jobs/${ID.c1}/${JOB}/after-1.jpg', '${TECH}'), ('client-media', 'jobs/${ID.c1}/${JOB}/after-2.jpg', '${TECH}');
`)
const as = (user, sql) => asUser(db, user, () => db.query(sql))
const one = async (sql) => (await db.query(sql)).rows[0]
const job = () => one(`select * from public.repair_records where id = '${JOB}'`)

section('1. Technician map and details stay inside the business')
await t('an admin sees only the technicians of the own business', async () => {
  eq((await as(ADMIN, 'select user_id from public.technician_locations')).rows.map((r) => r.user_id).join(), TECH, 'own business')
  eq((await as(ADMIN2, 'select user_id from public.technician_locations')).rows.map((r) => r.user_id).join(), TECH2, 'other business')
})
await t('a customer gets the contact card of the own technicians, and nothing else', async () => {
  const { rows } = await as(ID.u1, 'select * from public.customer_technicians()')
  eq(rows.length, 1, 'technicians')
  eq(Object.keys(rows[0]).sort().join(), 'email,full_name,mobile_number,user_id', 'columns')
  eq(rows[0].full_name, 'Tech One', 'name')
})
await t('a customer or collector cannot read the profile row of a technician', async () => {
  for (const id of [ID.u1, COLL]) eq((await as(id, `select 1 from public.user_profiles where user_id = '${TECH}'`)).rows.length, 0, 'rows')
})
await t('somebody who is no customer gets no contact card', async () => eq((await as(COLL, 'select * from public.customer_technicians()')).rows.length, 0, 'rows'))

section('2. A technician cannot write job proof by hand')
const HAND = /Technicians can only change/
await t('cannot move the job to another customer', () => rejects(() => as(TECH, `update public.repair_records set client_id = '${ID.c3}' where id = '${JOB}'`), HAND))
await t('cannot write the arrival, finish or signature time', async () => {
  for (const col of ['arrived_at', 'completed_at', 'customer_signed_at', 'started_at', 'accepted_at'])
    await rejects(() => as(TECH, `update public.repair_records set ${col} = now() where id = '${JOB}'`), HAND)
})
await t('can still start the job, save the pin and the checklist', async () => {
  await as(TECH, `update public.repair_records set status = 'In Progress', latitude = 7.1, longitude = 125.1, checklist = '[]', resolution = 'ok' where id = '${JOB}'`)
  const j = await job(); eq(j.status, 'In Progress', 'status'); eq(j.latitude, 7.1, 'pin')
})
await t('can still accept an open job, and the name is filled in', async () => {
  await db.exec(`insert into public.repair_records (id, client_id, repair_date, problem_description, status, job_type) values ('e2000000-0000-0000-0000-000000000002', '${ID.c3}', current_date, 'x', 'Pending', 'repair')`)
  await as(TECH, `update public.repair_records set technician_user_id = '${TECH}', status = 'Assigned' where id = 'e2000000-0000-0000-0000-000000000002'`)
  const j = await one(`select * from public.repair_records where id = 'e2000000-0000-0000-0000-000000000002'`)
  eq(j.technician_user_id, TECH, 'technician'); ok(j.accepted_at, 'accepted time missing')
})
await t('an admin can still edit any field of a job', async () => {
  await as(ADMIN, `update public.repair_records set problem_description = 'Edited' where id = '${JOB}'`)
  eq((await job()).problem_description, 'Edited', 'description')
})

section('3. Requests, profile email, photos, HR balance')
await t('a request always starts as Pending', async () => {
  await as(ID.u1, `insert into public.service_requests (client_id, user_id, request_type, issue_type, status) values ('${ID.c1}', '${ID.u1}', 'help', 'x', 'Completed')`)
  eq((await one(`select status from public.service_requests where client_id = '${ID.c1}' and request_type = 'help'`)).status, 'Pending', 'status')
})
await t('nobody can put another email on the own profile', () => rejects(() => as(TECH, `update public.profiles set email = 'boss@pkc.test' where id = '${TECH}'`), /account settings/))
await t('a collector cannot delete job photos; the uploader and an admin can', async () => {
  const count = async () => (await one(`select count(*)::int n from storage.objects where bucket_id = 'client-media'`)).n
  await as(COLL, `delete from storage.objects where bucket_id = 'client-media'`); eq(await count(), 2, 'after collector')
  await as(ADMIN2, `delete from storage.objects where bucket_id = 'client-media'`); eq(await count(), 2, 'after other admin')
  await as(TECH, `delete from storage.objects where name like '%after-1.jpg'`); eq(await count(), 1, 'after uploader')
  await as(ADMIN, `delete from storage.objects where name like '%after-2.jpg'`); eq(await count(), 0, 'after admin')
})
await t('an advance balance is only for the employee, HR and the server', async () => {
  const q = `select public.hr_advance_balance('${ADV}') b`
  eq(Number((await as(TECH, q)).rows[0].b), 500, 'employee'); eq(Number((await as(ID.acc, q)).rows[0].b), 500, 'HR'); eq(Number((await one(q)).b), 500, 'server')
  eq((await as(COLL, q)).rows[0].b, null, 'collector'); eq((await as(ID.acc2, q)).rows[0].b, null, 'other business')
})

section('4. Emailed codes cannot be guessed')
for (const [label, purpose, table] of [['sign-up / reset', 'null', 'signup_codes'], ['staff', `'login'`, 'staff_email_codes']]) {
  const start = async (h = 'H') => (await one(`select public.start_email_code('${ID.u1}', ${purpose}, '${h}') r`)).r
  const take = async () => (await one(`select public.take_email_code_attempt('${ID.u1}', ${purpose}) r`)).r
  await t(`${label}: 5 tries, then locked`, async () => {
    eq((await take()).reason, 'expired', 'no code yet')
    eq((await start()).ok, true, 'first code')
    for (let i = 0; i < 5; i++) eq((await take()).hash, 'H', `try ${i + 1}`)
    eq((await take()).reason, 'locked', 'sixth try')
  })
  await t(`${label}: a new code after 30 seconds, at most 6 an hour`, async () => {
    eq((await start()).reason, 'wait', 'too soon')
    for (let i = 2; i <= 6; i++) {
      await db.exec(`update public.${table} set created_at = now() - interval '31 seconds'`)
      const r = await start('H' + i); eq(r.ok, true, `code ${i}`); eq(r.again, true, 'again')
    }
    await db.exec(`update public.${table} set created_at = now() - interval '31 seconds'`)
    eq((await start()).reason, 'limit', 'seventh code')
    await db.exec(`update public.${table} set window_started_at = now() - interval '61 minutes'`)
    eq((await start()).ok, true, 'after an hour')
  })
  await t(`${label}: an expired code is refused`, async () => {
    await db.exec(`update public.${table} set expires_at = now() - interval '1 second'`)
    eq((await take()).reason, 'expired', 'reason')
  })
}
await t('a browser login cannot call the code functions', async () => {
  await rejects(() => as(ID.u1, `select public.take_email_code_attempt('${ID.u1}', null)`), /permission denied/)
  await rejects(() => as(ID.u1, `select public.start_email_code('${ID.u1}', null, 'x')`), /permission denied/)
})

summary()
