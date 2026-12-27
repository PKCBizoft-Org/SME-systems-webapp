// Tests for:
// 1. Complete new-line activation flow (admin_add_line_as -> client_services + repair_records + Installation Fee bill)
// 2. Mid-month vs End-of-month billing separation + Prorated first bill
// 3. Billing SMS & Email alerts (due_soon, due_today/due0, daily overdue, disconnect, terminated, reconnected)
import { createDb } from './lib.mjs'
import { applyMigrations } from './migrate.mjs'
import { ID, seed, addBill } from './seed.mjs'
import { t, eq, ok, section, summary } from './kit.mjs'

const { db } = await createDb()
await db.exec(`
  create table if not exists public.profiles (id uuid primary key, email text, role text);
  create table if not exists public.user_profiles (user_id uuid primary key, full_name text, purok text, mobile_number text);
  create table if not exists public.outages (id uuid primary key default gen_random_uuid(), tenant_id uuid, areas text[] not null default '{}',
    title text, message text, ends_at timestamptz, resolved_at timestamptz, created_at timestamptz default now());
  alter table public.clients add column if not exists referred_by_staff_id uuid, add column if not exists address text;
  create table if not exists public.staff_referral_rewards (id uuid primary key default gen_random_uuid(), tenant_id uuid, staff_user_id uuid, client_id uuid, amount numeric);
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
  '20261227100000_reminder_flow_paul.sql',
])
await seed(db)

const q = async (sql, params) => (await db.query(sql, params)).rows
const one = async (sql, params) => (await q(sql, params))[0]
const today = `public.today_ph()`

section('1. New line activation flow')
await t('admin_add_line_as creates client_services and a Pending installation job, but no install-fee bill', async () => {
  await db.exec(`update public.tenants set install_fee = 250 where id = '${ID.tenant}'`)
  await db.exec(`
    drop trigger if exists repair_installation_open_notice on public.repair_records;
    create trigger repair_installation_open_notice after insert on public.repair_records
      for each row execute function public.notify_installation_open();
    insert into auth.users (id, email) values ('e0000000-0000-0000-0000-000000000071', 'tech@pkc.test') on conflict do nothing;
    insert into public.tenant_users (user_id, tenant_id, role) values ('e0000000-0000-0000-0000-000000000071', '${ID.tenant}', 'technician');
    delete from net.sent;
    -- sandbox snapshot predates the collector columns a payment trigger reads
    alter table public.payment_submissions add column if not exists collected_by uuid;
  `)
  const res = (await one(
    `select public.admin_add_line_as($1, $2, 'Store', 'Purok 2', '123 Main', 'G1_P750', 15) r`,
    [ID.acc, ID.c1],
  )).r
  ok(res.id && res.job_id, JSON.stringify(res))
  ok(!res.bill_id, 'no bill id returned')

  const svc = await one(`select status, installation_status from public.client_services where client_id = $1`, [res.id])
  eq(svc.status, 'pending')
  eq(svc.installation_status, 'For installation')

  const job = await one(`select job_type, status from public.repair_records where id = $1`, [res.job_id])
  eq(job.job_type, 'installation')
  eq(job.status, 'Pending')

  // The customer pays the install fee through the app; a bill here would charge it twice.
  eq((await q(`select 1 from public.billing where client_id = $1`, [res.id])).length, 0)
  globalThis.NEW_LINE = res
})

await t('a job opened before payment does not say "payment confirmed"', async () => {
  const sent = (await q(`select body from net.sent`)).map((r) => JSON.stringify(r.body)).join(' ')
  ok(/Installation scheduled/.test(sent) && /New line for/.test(sent), sent.slice(0, 400))
  ok(!/payment is confirmed|Payment confirmed/i.test(sent), 'no payment wording: ' + sent.slice(0, 400))
})

await t('verifying the install payment of a new line reuses its open job (no second job)', async () => {
  const line = globalThis.NEW_LINE
  const sr = (await one(
    `insert into public.service_requests (client_id, user_id, requested_plan, requested_amount, status)
     values ($1, $2, 'G1_P750', 250, 'Pending') returning id`, [line.id, ID.u1])).id
  const sub = (await one(
    `insert into public.payment_submissions (tenant_id, client_id, user_id, service_request_id, amount_claimed, reference_number, status, payment_method, proof_path)
     values ($1, $2, $3, $4, 250, 'NEWLINE-REF-1', 'Pending', 'GCash', 'x/y/p.jpg') returning id`, [ID.tenant, line.id, ID.u1, sr])).id
  await one(`select public.verify_payment_submission_as($1, $2) r`, [sub, ID.acc])
  const jobs = await q(`select id, service_request_id from public.repair_records where client_id = $1 and job_type = 'installation'`, [line.id])
  eq(jobs.length, 1)
  eq(jobs[0].id, line.job_id)
  eq(jobs[0].service_request_id, sr)
})

section('2. Mid-month vs End-of-month separation and prorated billing')
await t('end-of-month first bill is prorated from install_date to month end', async () => {
  await db.exec(`delete from public.billing;`)
  // Fix today_ph() to 2026-12-20 for deterministic math
  await db.exec(`create or replace function public.today_ph() returns date language sql immutable as $$ select date '2026-12-20'; $$;`)
  await db.exec(`
    update public.clients
    set account_status = 'Active',
        installation_status = 'Installed',
        install_date = date '2026-12-16',
        billing_schedule = 'end_of_month',
        billing_day = 15,
        plan_name = 'G1_P750'
    where id = '${ID.c1}';
    update public.clients set account_status = 'Inactive' where id <> '${ID.c1}';
  `)
  const r = (await one(`select public.run_billing_automation() r`)).r
  eq(r.generated, 1)
  const b = await one(`select amount_due, due_date::text, billing_period_start::text, billing_period_end::text from public.billing where client_id = $1`, [ID.c1])
  // Dec 16..31 = 16 days out of 31 days * 750 = 387.10
  eq(Number(b.amount_due), 387.10)
  eq(b.due_date.slice(0, 10), '2026-12-31')
  eq(b.billing_period_start.slice(0, 10), '2026-12-16')
  eq(b.billing_period_end.slice(0, 10), '2026-12-31')
})

await t('mid-month client gets mid-month bill_date, due_date, and period_end', async () => {
  await db.exec(`delete from public.billing;`)
  await db.exec(`
    update public.clients
    set account_status = 'Active',
        installation_status = 'Installed',
        install_date = date '2026-11-15',
        billing_schedule = 'mid_month',
        billing_day = 15,
        due_day = 15,
        plan_name = 'G1_P750'
    where id = '${ID.c3}';
    update public.clients set account_status = 'Inactive' where id <> '${ID.c3}';
  `)
  // Add a prior month bill so Dec 15..Jan 14 is a full-price cycle
  await db.exec(`
    insert into public.billing (tenant_id, client_id, bill_id, status, bill_type, bill_date, due_date, billing_period_start, billing_period_end, amount_due, original_amount, final_amount)
    values ('${ID.tenant}', '${ID.c3}', 'SAM-PREV', 'Paid', 'Monthly', date '2026-11-15', date '2026-12-15', date '2026-11-15', date '2026-12-14', 750, 750, 750);
  `)
  const r = (await one(`select public.run_billing_automation() r`)).r
  eq(r.generated, 1)
  const b = await one(`select amount_due, bill_date::text, due_date::text, billing_period_start::text, billing_period_end::text from public.billing where client_id = $1 and bill_id <> 'SAM-PREV'`, [ID.c3])
  eq(Number(b.amount_due), 750)
  eq(b.bill_date.slice(0, 10), '2026-12-15')
  eq(b.due_date.slice(0, 10), '2027-01-15')
  eq(b.billing_period_start.slice(0, 10), '2026-12-15')
  eq(b.billing_period_end.slice(0, 10), '2027-01-14')
})

await t('switching end-of-month -> mid-month bills only the days not billed yet (no double billing)', async () => {
  await db.exec(`delete from public.billing;`)
  await db.exec(`create or replace function public.today_ph() returns date language sql immutable as $$ select date '2026-12-20'; $$;`)
  await db.exec(`
    update public.clients
    set account_status = 'Active', installation_status = 'Installed', install_date = date '2026-10-01',
        billing_schedule = 'mid_month', billing_day = 15, due_day = 15, plan_name = 'G1_P750'
    where id = '${ID.c1}';
    update public.clients set account_status = 'Inactive' where id <> '${ID.c1}';
    insert into public.billing (tenant_id, client_id, bill_id, status, bill_type, bill_date, due_date, billing_period_start, billing_period_end, amount_due, original_amount, final_amount)
    values ('${ID.tenant}', '${ID.c1}', 'SAM-DEC', 'Unpaid', 'Monthly', date '2026-12-01', date '2026-12-31', date '2026-12-01', date '2026-12-31', 750, 750, 750);
  `)
  const r = (await one(`select public.run_billing_automation() r`)).r
  eq(r.generated, 1)
  const b = await one(`select amount_due, billing_period_start::text s, billing_period_end::text e from public.billing where client_id = $1 and bill_id <> 'SAM-DEC'`, [ID.c1])
  // Dec 15..Jan 14 cycle, Dec 15..31 already billed: only Jan 1..14 = 14/31 * 750 = 338.71
  eq(b.s.slice(0, 10), '2027-01-01')
  eq(b.e.slice(0, 10), '2027-01-14')
  eq(Number(b.amount_due), 338.71)
  // Running again the same day bills nothing more.
  eq((await one(`select public.run_billing_automation() r`)).r.generated, 0)
})

await t('a Waived monthly bill is not billed again', async () => {
  await db.exec(`delete from public.billing;`)
  await db.exec(`
    update public.clients set billing_schedule = 'end_of_month', billing_day = 1, due_day = null where id = '${ID.c1}';
    insert into public.billing (tenant_id, client_id, bill_id, status, bill_type, bill_date, due_date, billing_period_start, billing_period_end, amount_due, original_amount, final_amount)
    values ('${ID.tenant}', '${ID.c1}', 'SAM-WAIVED', 'Waived', 'Monthly', date '2026-12-01', date '2026-12-31', date '2026-12-01', date '2026-12-31', 750, 750, 750);
  `)
  eq((await one(`select public.run_billing_automation() r`)).r.generated, 0)
})

section('3. Billing SMS & Email notifications')
await t('SMS (PKC 2026-12-27) only on due day, suspension and termination: no 3-days-before text', async () => {
  await db.exec(`
    update public.tenants set sms_enabled = true where id = '${ID.tenant}';
    delete from public.sms_sent;
    delete from public.billing;
    update public.clients set disconnection_flag = false, installation_status = 'Installed', mobile_number = '09170000001' where id = '${ID.c1}';
  `)
  // 3 days before due
  await addBill(db, { client: ID.c1, billId: 'SMS-D3', amount: 750, dueOffset: 3, periodStartOffset: -20 })
  await db.exec(`update public.billing set bill_date = ${today} - 10, due_date = ${today} + 3 where bill_id = 'SMS-D3'`)
  // due today
  await addBill(db, { client: ID.c1, billId: 'SMS-D0', amount: 750, dueOffset: 0, periodStartOffset: -25 })
  await db.exec(`update public.billing set bill_date = ${today} - 15, due_date = ${today} where bill_id = 'SMS-D0'`)
  // terminated
  await db.exec(`update public.clients set installation_status = 'Terminated', mobile_number = '09170000003' where id = '${ID.c3}'`)
  await addBill(db, { client: ID.c3, billId: 'SMS-TERM', amount: 750, dueOffset: -15, periodStartOffset: -45 })
  await db.exec(`update public.billing set bill_date = ${today} - 30, due_date = ${today} - 15, disconnect_date = ${today} - 10, terminate_date = ${today} where bill_id = 'SMS-TERM'`)

  const rows = (await q(`select kind, bill_ref from public.pending_billing_sms() order by bill_ref, kind`))
    .map((r) => `${r.kind}:${r.bill_ref}`).join(',')
  eq(rows, 'due_today:SMS-D0,terminated:SMS-TERM')
})

await t('Email picks due_soon, due0, daily overdue before suspension, and terminated', async () => {
  await db.exec(`
    delete from public.billing_reminders_sent;
    delete from public.billing;
    update public.clients set disconnection_flag = false, installation_status = 'Installed', email = 'c1@pkc.test' where id = '${ID.c1}';
    update public.clients set disconnection_flag = false, installation_status = 'Terminated', email = 'c3@pkc.test' where id = '${ID.c3}';
  `)
  // 2 days overdue (between due day and suspension day)
  await addBill(db, { client: ID.c1, billId: 'EM-DAILY', amount: 750, dueOffset: -2, periodStartOffset: -20 })
  await db.exec(`update public.billing set bill_date = ${today} - 15, due_date = ${today} - 2, grace_until = ${today} + 2, disconnect_date = ${today} + 3 where bill_id = 'EM-DAILY'`)
  // terminated
  await addBill(db, { client: ID.c3, billId: 'EM-TERM', amount: 750, dueOffset: -15, periodStartOffset: -45 })
  await db.exec(`update public.billing set bill_date = ${today} - 30, due_date = ${today} - 15, disconnect_date = ${today} - 10, terminate_date = ${today} where bill_id = 'EM-TERM'`)

  const rows = (await q(`select kind, bill_ref from public.pending_billing_event_emails() order by bill_ref, kind`))
    .map((r) => `${r.kind}:${r.bill_ref}`).join(',')
  eq(rows, 'overdue_daily_2026-12-20:EM-DAILY,terminated:EM-TERM')
})

await t('Email: last grace day gets grace_last only (no daily email the same day)', async () => {
  await db.exec(`delete from public.billing_reminders_sent; delete from public.billing;
    update public.clients set disconnection_flag = false, installation_status = 'Installed', email = 'c1@pkc.test' where id = '${ID.c1}';`)
  await addBill(db, { client: ID.c1, billId: 'EM-GRACE', amount: 750, dueOffset: -4, periodStartOffset: -20 })
  await db.exec(`update public.billing set bill_date = ${today} - 15, due_date = ${today} - 4, grace_until = ${today}, disconnect_date = ${today} + 1, terminate_date = ${today} + 11 where bill_id = 'EM-GRACE'`)
  const rows = (await q(`select kind from public.pending_billing_event_emails() where bill_ref = 'EM-GRACE' order by kind`)).map((r) => r.kind).join(',')
  eq(rows, 'grace_last')
})

await t('Email: suspended customers get a daily reminder until termination', async () => {
  await db.exec(`delete from public.billing_reminders_sent; delete from public.billing;
    update public.clients set disconnection_flag = true, installation_status = 'Installed', email = 'c1@pkc.test' where id = '${ID.c1}';`)
  await addBill(db, { client: ID.c1, billId: 'EM-SUSP', amount: 750, dueOffset: -10, periodStartOffset: -30 })
  await db.exec(`update public.billing set bill_date = ${today} - 20, due_date = ${today} - 10, grace_until = ${today} - 6, disconnect_date = ${today} - 5, terminate_date = ${today} + 5 where bill_id = 'EM-SUSP'`)
  const kinds = async () => (await q(`select kind from public.pending_billing_event_emails() where bill_ref = 'EM-SUSP' order by kind`)).map((r) => r.kind).join(',')
  eq(await kinds(), 'suspended_daily_2026-12-20')
  await db.exec(`insert into public.billing_reminders_sent (billing_id, kind) select id, 'suspended_daily_2026-12-20' from public.billing where bill_id = 'EM-SUSP'`)
  eq(await kinds(), '', 'once per day')
  await db.exec(`delete from public.billing_reminders_sent; update public.billing set disconnect_date = ${today}, grace_until = ${today} - 1 where bill_id = 'EM-SUSP'`)
  eq(await kinds(), 'disconnect', 'suspension day: the notice, not the daily reminder')
  await db.exec(`update public.clients set disconnection_flag = false where id = '${ID.c1}'`)
})

await t('SMS: suspended customers are not texted daily', async () => {
  await db.exec(`delete from public.sms_sent; update public.clients set disconnection_flag = true where id = '${ID.c1}';
    update public.billing set disconnect_date = ${today} - 5 where bill_id = 'EM-SUSP'`)
  eq((await q(`select kind from public.pending_billing_sms() where bill_ref = 'EM-SUSP'`)).length, 0)
  await db.exec(`update public.clients set disconnection_flag = false where id = '${ID.c1}'`)
})

await t('the older reminder list is retired (no due5 / late1 / late7)', async () => {
  eq((await q(`select * from public.pending_billing_reminders()`)).length, 0)
})

await t('reconnection trigger pings /api/sms/reconnected when disconnection_flag clears', async () => {
  await db.exec(`delete from net.sent;`)
  await db.exec(`update public.clients set disconnection_flag = true where id = '${ID.c1}';`)
  await db.exec(`update public.clients set disconnection_flag = false where id = '${ID.c1}';`)
  const sent = await q(`select url, body from net.sent order by id`)
  ok(sent.some((r) => String(r.url).includes('/api/sms/reconnected') && r.body?.client_id === ID.c1), JSON.stringify(sent))
})

summary()
