// The prorated first bill is made the moment a client becomes Installed, and it is exactly the bill
// the nightly job would have made later (same amount, period, due and cut-off dates), so the nightly
// job never bills those days again.
import { createDb } from './lib.mjs'
import { applyMigrations } from './migrate.mjs'
import { ID, seed } from './seed.mjs'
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
  '20261215120000_mid_month_calendar_month_bills.sql',
  '20261215140000_mid_month_period_follows_bill_and_due_date.sql',
  '20261225150000_first_bill_at_install.sql',
  '20261226120000_prorate_30_day_month.sql',
])
await seed(db)

const q = async (sql, params) => (await db.query(sql, params)).rows
const one = async (sql, params) => (await q(sql, params))[0]
const setToday = (d) => db.exec(`create or replace function public.today_ph() returns date language sql immutable as $$ select date '${d}'; $$;`)
const cols = `amount_due::numeric::text a, due_date::text d, billing_period_start::text ps, billing_period_end::text pe,
  grace_until::text g, disconnect_date::text dc, terminate_date::text tm, bill_type bt, status st`
const strip = (r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, typeof v === 'string' ? v.slice(0, 10) : v]))

// Puts c1 back to "waiting for installation" with no bills; everyone else inactive.
async function fresh({ schedule = 'end_of_month', install = null, plan = 'G1_P750', active = 'Active' } = {}) {
  await db.exec(`
    delete from public.billing;
    update public.clients set account_status = 'Inactive' where id <> '${ID.c1}';
    update public.clients
    set installation_status = 'For installation', account_status = '${active}', install_date = ${install ? `date '${install}'` : 'null'},
        billing_schedule = '${schedule}', billing_day = null, due_day = null, plan_name = ${plan ? `'${plan}'` : 'null'}
    where id = '${ID.c1}';
  `)
}
const install = (date) => db.exec(`update public.clients set installation_status = 'Installed', install_date = coalesce(install_date, date '${date}') where id = '${ID.c1}'`)
const bills = () => q(`select ${cols}, bill_date::text bd from public.billing where client_id = $1 order by billing_period_start`, [ID.c1])

// What the nightly job makes for the same install when it is left to run on the billing day.
async function nightlyBill({ schedule, installDate, billingDay }) {
  await fresh({ schedule, install: installDate })
  await db.exec(`alter table public.clients disable trigger clients_first_bill_when_installed`)
  await install(installDate)
  await db.exec(`update public.clients set billing_day = ${billingDay} where id = '${ID.c1}'`)
  await db.exec(`alter table public.clients enable trigger clients_first_bill_when_installed`)
  await setToday(billingDay ? `${installDate.slice(0, 8)}${String(Math.max(billingDay, Number(installDate.slice(8)))).padStart(2, '0')}` : installDate)
  await one(`select public.run_billing_automation() r`)
  const r = await bills()
  eq(r.length, 1, 'nightly made one bill')
  return r[0]
}

section('End-of-month customers')
await t('installed Dec 16: the prorated bill appears at once (750 / 30 = 25.00 a day x 16 days, Dec 16-31)', async () => {
  await setToday('2026-12-16')
  await fresh()
  await install('2026-12-16')
  const r = await bills()
  eq(r.length, 1)
  const b = strip(r[0])
  eq(b.a, '400.00')
  eq(b.bd, '2026-12-16')
  eq(b.ps, '2026-12-16')
  eq(b.pe, '2026-12-31')
  eq(b.d, '2026-12-31')
  eq(b.bt, 'Monthly')
  eq(b.st, 'Unpaid')
  globalThis.EOM = b
})

await t('it is the same bill the nightly job would have made on the billing day (Dec 25)', async () => {
  const n = strip(await nightlyBill({ schedule: 'end_of_month', installDate: '2026-12-16', billingDay: 25 }))
  for (const k of ['a', 'd', 'ps', 'pe', 'g', 'dc', 'tm', 'bt', 'st']) eq(globalThis.EOM[k], n[k], k)
})

await t('the nightly job does not bill Dec 16-31 again, then bills January in full', async () => {
  await setToday('2026-12-16')
  await fresh()
  await install('2026-12-16')
  await setToday('2026-12-25')
  eq((await one(`select public.run_billing_automation() r`)).r.generated, 0)
  await setToday('2027-01-25')
  eq((await one(`select public.run_billing_automation() r`)).r.generated, 1)
  const r = (await bills()).map(strip)
  eq(r.length, 2)
  eq(Number(r[1].a), 750)
  eq(r[1].ps, '2027-01-01')
  eq(r[1].pe, '2027-01-31')
  eq(Number(r[0].a) + 0, 400)
})

await t('installed on the 1st: a full month, no prorating', async () => {
  await setToday('2027-02-01')
  await fresh()
  await install('2027-02-01')
  const b = strip((await bills())[0])
  eq(Number(b.a), 750)
  eq(b.ps, '2027-02-01')
  eq(b.pe, '2027-02-28')
})

section('Mid-month customers')
await t('installed Dec 20 (billing day 25): Dec 20-24 billed at once and matches the nightly job', async () => {
  await setToday('2026-12-20')
  await fresh({ schedule: 'mid_month' })
  await install('2026-12-20')
  const r = (await bills()).map(strip)
  eq(r.length, 1)
  const mine = r[0]
  // Dec 20-24 = 5 days x 25.00 = 125
  eq(mine.a, '125.00')
  eq(mine.ps, '2026-12-20')
  eq(mine.pe, '2026-12-24')
  eq(mine.d, '2026-12-25')
  // Same day, nightly finds nothing left to bill.
  eq((await one(`select public.run_billing_automation() r`)).r.generated, 0)
  // Control: without the trigger, the nightly job makes the identical bill.
  await fresh({ schedule: 'mid_month', install: '2026-12-20' })
  await db.exec(`alter table public.clients disable trigger clients_first_bill_when_installed`)
  await install('2026-12-20')
  await db.exec(`update public.clients set billing_day = 25 where id = '${ID.c1}'`)
  await db.exec(`alter table public.clients enable trigger clients_first_bill_when_installed`)
  await one(`select public.run_billing_automation() r`)
  const n = strip((await bills())[0])
  for (const k of ['a', 'd', 'ps', 'pe', 'g', 'dc', 'tm']) eq(mine[k], n[k], k)
})

section('PKC 30-day rule (2026-12-26): price / 30 rounded to 2 decimals, x days used')
const firstBill = async (plan, day) => {
  await setToday(day)
  await fresh({ plan })
  await install(day)
  const r = await bills()
  eq(r.length, 1, 'one bill')
  return strip(r[0])
}
await t("Rasselle's example: P1,000 installed Dec 22 = 33.33 x 10 = 333.30, due Dec 31", async () => {
  const b = await firstBill('G1_P1000', '2026-12-22')
  eq(b.a, '333.30'); eq(b.ps, '2026-12-22'); eq(b.pe, '2026-12-31'); eq(b.d, '2026-12-31')
})
await t('the regular bill after it is the full month from the 1st', async () => {
  await setToday('2027-01-25')
  await one(`select public.run_billing_automation() r`)
  const r = await bills()
  eq(r.length, 2); eq(Number(r[1].a), 1000); eq(r[1].ps, '2027-01-01'); eq(r[1].pe, '2027-01-31')
})
await t('a 31-day month still divides by 30: Dec 2-31 = 30 x 33.33 = 999.90', async () => {
  eq((await firstBill('G1_P1000', '2026-12-02')).a, '999.90')
})
await t('a 28-day month: Feb 2-28 = 27 x 33.33 = 899.91', async () => {
  eq((await firstBill('G1_P1000', '2027-02-02')).a, '899.91')
})
await t('installed on the last day: 1 day = 33.33', async () => {
  eq((await firstBill('G1_P1000', '2026-12-31')).a, '33.33')
})
await t('the nightly job uses the same rule', async () => {
  await fresh({ plan: 'G1_P1000', install: '2026-12-22' })
  await db.exec(`alter table public.clients disable trigger clients_first_bill_when_installed`)
  await install('2026-12-22')
  await db.exec(`alter table public.clients enable trigger clients_first_bill_when_installed`)
  await setToday('2026-12-25')
  await one(`select public.run_billing_automation() r`)
  const r = await bills()
  eq(r.length, 1); eq(Number(r[0].a), 333.3)
})

section('Only when it should')
await t('re-marking an installed customer as Installed does not make a second bill', async () => {
  await setToday('2026-12-16')
  await fresh()
  await install('2026-12-16')
  await db.exec(`update public.clients set installation_status = 'Terminated' where id = '${ID.c1}'`)
  await db.exec(`update public.clients set installation_status = 'Installed' where id = '${ID.c1}'`)
  eq((await bills()).length, 1)
})

await t('a customer without a known plan price gets no bill and no error', async () => {
  await fresh({ plan: 'NO_SUCH_PLAN' })
  await install('2026-12-16')
  eq((await bills()).length, 0)
})

await t('an inactive account gets no bill', async () => {
  await fresh({ active: 'Inactive' })
  await install('2026-12-16')
  eq((await bills()).length, 0)
})

await t('the customer gets the usual "new bill" push', async () => {
  await db.exec(`delete from net.sent`)
  await fresh()
  await install('2026-12-16')
  const sent = (await q(`select body from net.sent`)).map((r) => JSON.stringify(r.body)).join(' ')
  ok(/Your new bill is ready/.test(sent) && /400\.00/.test(sent), sent.slice(0, 300))
})

await t('bill numbers continue the business sequence', async () => {
  await fresh()
  await db.exec(`insert into public.billing (tenant_id, client_id, bill_id, status, bill_type, amount_due, original_amount, final_amount)
    values ('${ID.tenant}', '${ID.c2}', 'SAM-00041', 'Paid', 'Adjustment', 1, 1, 1)`)
  await install('2026-12-16')
  eq((await one(`select bill_id from public.billing where client_id = $1`, [ID.c1])).bill_id, 'SAM-00042')
})

await t('signed-in users cannot call the bill maker directly', async () => {
  const r = await one(`select has_function_privilege('authenticated', 'public.bill_first_cycle_now(uuid)', 'execute') a,
    has_function_privilege('anon', 'public.bill_first_cycle_now(uuid)', 'execute') b`)
  eq(r.a, false)
  eq(r.b, false)
})

summary()
