// Pausing automatic cut-offs: nobody new is flagged or terminated (and nobody is told they were),
// while bills, payments and lifting a flag go on. Only an admin of that business can pause.
import { createDb, asUser } from './lib.mjs'
import { applyMigrations } from './migrate.mjs'
import { ID, seed, addBill } from './seed.mjs'
import { t, rejects, eq, ok, section, summary } from './kit.mjs'

const { db } = await createDb()
await db.exec(`
  create table if not exists public.profiles (id uuid primary key, email text, role text);
  create table if not exists public.user_profiles (user_id uuid primary key, full_name text, purok text, mobile_number text);
  create table if not exists public.outages (id uuid primary key default gen_random_uuid(), tenant_id uuid, areas text[] not null default '{}',
    title text, message text, ends_at timestamptz, resolved_at timestamptz, created_at timestamptz default now());
  alter table public.clients add column if not exists referred_by_staff_id uuid, add column if not exists address text;
  create table if not exists public.staff_referral_rewards (id uuid primary key default gen_random_uuid(), tenant_id uuid, staff_user_id uuid, client_id uuid, amount numeric);
`)
await db.exec(`
  create table if not exists public.platform_admins (user_id uuid primary key, created_at timestamptz default now());
  alter table public.tenants add column if not exists gcash_qr_url text;
  create or replace function public.user_is_global_admin() returns boolean
  language sql stable security definer set search_path = public as $f$
    select exists (select 1 from public.platform_admins pa where pa.user_id = auth.uid());
  $f$;
`)
await applyMigrations(db, [
  ...(
    process.env.MIGRATIONS ||
    '20261009220000_bill_payments.sql,20261009230000_referral_payouts.sql,20261012200000_install_needs_plan_billing_day.sql,20261013170000_billing_grace_termination.sql,20261013190000_billing_schedule_final.sql,20261014085900_billing_day_new_installs_on_the_1st.sql,20261014090000_billing_video_schedule.sql,20261017090000_bill_the_install_month.sql,20261017110000_disconnection_push.sql,20261020090000_billing_day_15_25_and_more_pushes.sql,20261020110000_billing_review_fixes.sql,20261020120000_pending_payment_hold_3_days.sql,20261020130000_pending_hold_tied_to_bill.sql'
  ).split(',').filter(Boolean),
  '20261015110000_referral_rules.sql',
  '20261016090000_installation_fee_only.sql',
  '20261025090000_pay_all_bills_one_receipt.sql',
  '20261025140000_payment_group_server_only.sql',
  '20261103160000_referral_both_active.sql',
  '20261128100000_multi_business_referrals.sql',
  '20261128120000_billing_sms.sql',
  '20261128170000_sms_alerts.sql',
  '20261203170000_claim_existing_client.sql',
  '20261206120000_admin_manual_referrer.sql',
  '20261206130000_admin_referrer_no_self.sql',
  '20261206150000_multi_line_accounts.sql',
  '20261206151000_multi_line_staff.sql',
  '20261206170000_multi_line_followups.sql',
  '20261206210000_billing_event_emails.sql',
  '20261012170000_notify_technicians_new_installation.sql',
  '20261208120000_billing_notifications_prorating_and_newline.sql',
  '20261215120000_mid_month_calendar_month_bills.sql',
  '20261215140000_mid_month_period_follows_bill_and_due_date.sql',
  '20261225150000_first_bill_at_install.sql',
  '20261226120000_prorate_30_day_month.sql',
  '20261211090000_business_billing.sql',
  '20261211100000_business_lock_enforcement.sql',
  '20261229040000_pause_customer_cutoffs.sql',
])
await seed(db)

const ADMIN = 'b0000000-0000-0000-0000-0000000000a1'
const T = ID.tenant
await db.exec(`
  insert into auth.users (id, email) values ('${ADMIN}', 'boss@pkc.test');
  insert into public.tenant_users (user_id, tenant_id, role) values ('${ADMIN}', '${T}', 'admin');
  create table public.test_pushes (u uuid, title text);
  create or replace function public.team_push(p_user uuid, p_title text, p_body text) returns void
  language sql as $f$ insert into public.test_pushes values (p_user, p_title) $f$;
`)
const one = async (sql, params) => (await db.query(sql, params)).rows[0]
const run = async () => (await one(`select public.run_billing_automation() r`)).r
const state = (c) => one(`select disconnection_flag f, installation_status s from public.clients where id = $1`, [c])
const pause = (actor, days, tenant = T) =>
  db.query(`select public.set_cutoff_pause_as($1, $2, case when $3::int is null then null else public.today_ph() + $3::int end)`, [actor, tenant, days])
const status = async (actor) => (await db.query(`select * from public.cutoff_status_as($1)`, [actor])).rows
const cutPushes = async () => Number((await one(`select count(*) n from public.test_pushes where title ~* 'disconnection|terminated'`)).n)
const terminatedLogs = async () => Number((await one(`select count(*) n from public.audit_log where field_name = 'auto_terminated'`)).n)
async function late(client, days) {
  const id = await addBill(db, { client, billId: 'PAUSE-' + days, dueOffset: -days, periodStartOffset: -days - 30 })
  await db.query(`update public.billing set grace_until = due_date + 4, disconnect_date = due_date + 5, terminate_date = due_date + 15 where id = $1`, [id])
  return id
}

section('Who can pause')
await t('only_an_admin_of_that_business', async () => {
  await rejects(() => pause(ID.acc, 3), /Only an admin/)
  await rejects(() => pause(ID.u1, 3), /Only an admin/)
  await rejects(() => pause(ADMIN, 3, ID.tenant2), /Only an admin/)
})
await t('only_tomorrow_to_7_days', async () => {
  for (const d of [0, -1, 8]) await rejects(() => pause(ADMIN, d), /up to 7 days/)
})
await t('browser_cannot_call_the_functions', async () => {
  await rejects(() => asUser(db, ADMIN, () => db.query(`select public.set_cutoff_pause_as($1, $2, null)`, [ADMIN, T])), /permission denied/)
  await rejects(() => asUser(db, ADMIN, () => db.query(`select * from public.cutoff_status_as($1)`, [ADMIN])), /permission denied/)
})

section('While paused')
await t('nobody_is_flagged_terminated_or_told_so', async () => {
  await db.query(`delete from public.billing`)
  await late(ID.c1, 8)
  await late(ID.c3, 20)
  eq(Number((await status(ADMIN))[0].due_now), 2, 'the page counts both')
  await pause(ADMIN, 3)
  const r = await run()
  eq(r.flagged, 0, 'flagged'); eq(r.terminated, 0, 'terminated')
  eq((await state(ID.c1)).f, false, 'c1 not flagged')
  eq((await state(ID.c3)).s, 'Installed', 'c3 not terminated')
  eq(await cutPushes(), 0, 'no alert'); eq(await terminatedLogs(), 0, 'no log')
})
await t('bills_still_go_overdue', async () => {
  eq((await one(`select status s from public.billing where client_id = $1 and bill_id = 'PAUSE-8'`, [ID.c1])).s, 'Overdue', 'status')
})
await t('a_flag_can_still_be_lifted', async () => {
  await pause(ADMIN, null)
  await run()
  eq((await state(ID.c1)).f, true, 'flagged after restart')
  await pause(ADMIN, 2)
  await db.query(`update public.billing set status = 'Waived' where client_id = $1`, [ID.c1])
  await db.query(`update public.clients set disconnection_flag = false, disconnection_flagged_at = null where id = $1`, [ID.c1])
  eq((await state(ID.c1)).f, false, 'lifted')
})
await t('status_for_the_page', async () => {
  const a = (await status(ADMIN))[0], b = (await status(ID.acc))[0]
  ok(a.paused_until, 'admin sees the date'); eq(a.can_change, true, 'admin can change')
  ok(b.paused_until, 'accounting sees it too'); eq(b.can_change, false, 'accounting cannot change')
  eq((await status(ID.acc2))[0].paused_until, null, 'other business not paused')
  eq((await status(ID.u1)).length, 0, 'customers see nothing')
})
await t('changes_are_logged', async () => {
  const rows = (await db.query(`select old_value o, new_value n, changed_by_email e from public.audit_log where field_name = 'automatic_cutoffs' order by id`)).rows
  eq(rows.length, 3, 'entries'); eq(rows[0].o, 'On', 'from'); ok(/^Paused until/.test(rows[0].n), 'to'); eq(rows[1].n, 'On', 'restart'); eq(rows[0].e, 'boss@pkc.test', 'who')
})

section('After the pause')
await t('cut_offs_start_again_on_the_date', async () => {
  await db.query(`update public.tenants set cutoff_paused_until = now() - interval '1 minute' where id = $1`, [T])
  await db.query(`update public.clients set installation_status = 'Installed', disconnection_flag = false where id = $1`, [ID.c3])
  const before = await cutPushes()
  const r = await run()
  ok(r.flagged >= 1, 'flagged'); ok((await cutPushes()) > before, 'told')
  eq((await state(ID.c3)).s, 'Terminated', 'terminated normally')
})
await t('a_locked_business_no_longer_sends_false_alerts', async () => {
  await db.query(`update public.clients set installation_status = 'Installed', disconnection_flag = false, disconnection_flagged_at = null where id = $1`, [ID.c3])
  await db.query(`update public.tenants set locked_manual = true where id = $1`, [T])
  const before = await cutPushes()
  const r = await run()
  eq(r.terminated, 0, 'terminated'); eq(await cutPushes(), before, 'no alert')
})
await t('migration_can_run_twice', async () => {
  await applyMigrations(db, ['20261229040000_pause_customer_cutoffs.sql'])
})

summary()
