// Billing texts: pending_billing_sms() picks who gets a text today, at most once each,
// only for businesses with SMS turned on, and never for customers with no number.
import { createDb } from './lib.mjs'
import { applyMigrations } from './migrate.mjs'
import { ID, seed, addBill } from './seed.mjs'
import { t, eq, ok, section, summary } from './kit.mjs'

const { db } = await createDb()
// The 2026-10-09 snapshot predates these two tables; the multi-business migration needs them.
await db.exec(`
  create table if not exists public.profiles (id uuid primary key, email text, role text);
  create table if not exists public.user_profiles (user_id uuid primary key, full_name text, purok text, mobile_number text);
  create table if not exists public.outages (id uuid primary key default gen_random_uuid(), tenant_id uuid, areas text[] not null default '{}',
    title text, message text, ends_at timestamptz, resolved_at timestamptz, created_at timestamptz default now());
`)
await applyMigrations(db, [
  ...(
    process.env.MIGRATIONS ||
    '20261009220000_bill_payments.sql,20261009230000_referral_payouts.sql,20261012200000_install_needs_plan_billing_day.sql,20261013170000_billing_grace_termination.sql,20261013190000_billing_schedule_final.sql,20261014085900_billing_day_new_installs_on_the_1st.sql,20261014090000_billing_video_schedule.sql,20261017090000_bill_the_install_month.sql,20261017110000_disconnection_push.sql,20261020090000_billing_day_15_25_and_more_pushes.sql,20261020110000_billing_review_fixes.sql,20261020120000_pending_payment_hold_3_days.sql,20261020130000_pending_hold_tied_to_bill.sql'
  ).split(',').filter(Boolean),
  '20261103160000_referral_both_active.sql',
  '20261128100000_multi_business_referrals.sql',
  '20261128120000_billing_sms.sql',
  '20261128170000_sms_alerts.sql',
  '20261206210000_billing_event_emails.sql',
])
await seed(db)

const q = async (sql, params) => (await db.query(sql, params)).rows
const pending = async () => (await q(`select kind, bill_ref, mobile, business from public.pending_billing_sms() order by kind, bill_ref`))
const kinds = async () => (await pending()).map((r) => `${r.kind}:${r.bill_ref}`).join(',')
const today = `public.today_ph()`

await db.exec(`update public.tenants set slug = 'pkc-netlink' where id = '${ID.tenant}'`)

section('1. Only businesses with SMS turned on')
await t('off by default: nothing is picked', async () => {
  await addBill(db, { client: ID.c1, billId: 'SAM-NEW', amount: 750, dueOffset: 20, periodStartOffset: 0 })
  await db.exec(`update public.billing set bill_date = ${today}, due_date = ${today} + 20 where bill_id = 'SAM-NEW'`)
  eq(await kinds(), '')
})
await t('turned on: the new bill is picked with the business name and mobile', async () => {
  await db.exec(`update public.tenants set sms_enabled = true where id = '${ID.tenant}'`)
  const rows = await pending()
  eq(rows.map((r) => `${r.kind}:${r.bill_ref}`).join(','), 'bill_new:SAM-NEW')
  eq(rows[0].mobile, '09170000001')
  eq(rows[0].business, 'PKC')
})

section('2. Once only')
await t('a recorded text is not picked again', async () => {
  const id = (await q(`select id from public.billing where bill_id = 'SAM-NEW'`))[0].id
  await db.query(`insert into public.sms_sent (ref_id, kind, status) values ($1, 'bill_new', 'sent')`, [id])
  eq(await kinds(), '')
})

section('3. Last grace day and disconnection')
await t('grace_until today is picked as grace_last', async () => {
  await addBill(db, { client: ID.c3, billId: 'SAM-GRACE', amount: 750, dueOffset: -4, periodStartOffset: -34 })
  await db.exec(`update public.billing set grace_until = ${today}, disconnect_date = ${today} + 1 where bill_id = 'SAM-GRACE'`)
  eq(await kinds(), 'grace_last:SAM-GRACE')
})
await t('a flagged customer past the disconnect date gets the notice', async () => {
  await db.exec(`
    update public.billing set grace_until = ${today} - 1, disconnect_date = ${today} where bill_id = 'SAM-GRACE';
    update public.clients set disconnection_flag = true where id = '${ID.c3}';
  `)
  eq(await kinds(), 'disconnect:SAM-GRACE')
})
await t('an old disconnection (over 3 days ago) is not texted on first deploy', async () => {
  await db.exec(`update public.billing set disconnect_date = ${today} - 10 where bill_id = 'SAM-GRACE'`)
  eq(await kinds(), '')
  await db.exec(`update public.billing set disconnect_date = ${today} where bill_id = 'SAM-GRACE'`)
})

section('4. Who is left out')
await t('no mobile number: nothing', async () => {
  await db.exec(`update public.clients set mobile_number = '  ' where id = '${ID.c3}'`)
  eq(await kinds(), '')
  await db.exec(`update public.clients set mobile_number = '09170000003' where id = '${ID.c3}'`)
})
await t('cancelled bill: nothing', async () => {
  await db.exec(`update public.billing set status = 'Cancelled' where bill_id = 'SAM-GRACE'`)
  const k = await kinds()
  eq(k, '')
  await db.exec(`update public.billing set status = 'Overdue' where bill_id = 'SAM-GRACE'`)
})
await t('terminated customer: nothing', async () => {
  await db.exec(`update public.clients set installation_status = 'Terminated' where id = '${ID.c3}'`)
  eq(await kinds(), '')
  await db.exec(`update public.clients set installation_status = 'Installed' where id = '${ID.c3}'`)
  eq(await kinds(), 'disconnect:SAM-GRACE')
})

section('5. Every bill type, and the 3-day reminder')
await t('an installation fee bill is texted too, with its type', async () => {
  await addBill(db, { client: ID.c1, billId: 'INS-001', amount: 1500, dueOffset: 10, periodStartOffset: 200 })
  await db.exec(`update public.billing set bill_type = 'Installation Fee', bill_date = ${today} where bill_id = 'INS-001'`)
  const row = (await pending()).find((r) => r.bill_ref === 'INS-001')
  ok(row && row.kind === 'bill_new', JSON.stringify(await pending()))
  eq((await q(`select bill_type from public.pending_billing_sms() where bill_ref = 'INS-001'`))[0].bill_type, 'Installation Fee')
})
await t('3 days before the due date: a reminder (not for a bill that just came out)', async () => {
  await db.exec(`update public.billing set due_date = ${today} + 3 where bill_id = 'INS-001'`)
  eq((await pending()).filter((r) => r.bill_ref === 'INS-001').map((r) => r.kind).join(','), 'bill_new')
  await db.exec(`update public.billing set bill_date = ${today} - 10 where bill_id = 'INS-001'`)
  eq((await pending()).filter((r) => r.bill_ref === 'INS-001').map((r) => r.kind).join(','), 'due_soon')
})

section('6. Outage advisories')
await t('active customers in the outage area with a number are texted, app or no app', async () => {
  await db.exec(`update public.clients set area = 'Purok 3 Magugpo' where id = '${ID.c1}'; update public.clients set area = 'Visayan Village' where id = '${ID.c3}'`)
  const id = (await q(`insert into public.outages (tenant_id, areas, title, message) values ($1, '{magugpo}', 'Fiber cut', 'Repair ongoing') returning id`, [ID.tenant]))[0].id
  const rows = await q(`select client_id, mobile from public.outage_sms_audience($1)`, [id])
  eq(rows.map((r) => r.mobile).join(','), '09170000001')
  const all = (await q(`insert into public.outages (tenant_id, title) values ($1, 'Maintenance') returning id`, [ID.tenant]))[0].id
  eq((await q(`select * from public.outage_sms_audience($1)`, [all])).length, 2) // no areas: every active customer
})

section('7. Locked down')
await t('customers cannot call it or read the log', async () => {
  const f = (await q(`select has_function_privilege('authenticated', 'public.pending_billing_sms()', 'execute') x`))[0].x
  const tb = (await q(`select has_table_privilege('authenticated', 'public.sms_sent', 'select') x`))[0].x
  ok(!f && !tb, `function=${f} table=${tb}`)
})

section('7. The same alerts by email (backup when SMS credits run out)')
const emailKinds = async () =>
  (await q(`select kind, bill_ref, customer_email from public.pending_billing_event_emails() order by kind, bill_ref`))
    .map((r) => `${r.kind}:${r.bill_ref}:${r.customer_email ? 'email' : '-'}`).join(',')
await t('new bill, last grace day and disconnection are emailed, even with SMS off', async () => {
  await db.exec(`update public.tenants set sms_enabled = false where id = '${ID.tenant}';
    delete from public.sms_sent; delete from public.billing; update public.clients set disconnection_flag = false, installation_status = 'Installed';`)
  await addBill(db, { client: ID.c1, billId: 'EM-NEW', amount: 750, dueOffset: 20, periodStartOffset: 0 })
  await db.exec(`update public.billing set bill_date = ${today}, due_date = ${today} + 20 where bill_id = 'EM-NEW'`)
  await addBill(db, { client: ID.c3, billId: 'EM-GRACE', amount: 750, dueOffset: -4, periodStartOffset: -34 })
  await db.exec(`update public.billing set grace_until = ${today}, disconnect_date = ${today} + 1 where bill_id = 'EM-GRACE'`)
  eq(await emailKinds(), 'bill_new:EM-NEW:email,grace_last:EM-GRACE:email')
})
await t('an emailed alert is not picked again', async () => {
  const id = (await q(`select id from public.billing where bill_id = 'EM-NEW'`))[0].id
  await db.query(`insert into public.billing_reminders_sent (billing_id, kind) values ($1, 'bill_new')`, [id])
  eq(await emailKinds(), 'grace_last:EM-GRACE:email')
})
await t('no email on record: nothing', async () => {
  await db.exec(`update public.clients set email = null where id = '${ID.c3}'`)
  eq(await emailKinds(), '')
})

summary()
