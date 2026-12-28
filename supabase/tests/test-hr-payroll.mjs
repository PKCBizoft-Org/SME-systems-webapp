// HR Phase 1, part 4: semi-monthly payroll built from attendance, advances and tool charges.
// December 2026: Dec 1 is a Tuesday, Sundays are Dec 6, 13, 20, 27. Every staff member here
// has Sunday as rest day. Daily rate at 15,000/month = 15000*12/313 = 575.08.
import { createDb, asUser } from './lib.mjs'
import { applyMigrations } from './migrate.mjs'
import { ID, seed } from './seed.mjs'
import { t, rejects, eq, ok, section, summary } from './kit.mjs'

const { db } = await createDb()
await db.exec(`
  create table if not exists public.platform_admins (user_id uuid primary key, created_at timestamptz default now());
  alter table public.tenants add column if not exists gcash_qr_url text;
  create or replace function public.permission_catalog() returns text[] language sql as $f$ select array['clients', 'inventory', 'accounting'] $f$;
  create table if not exists public.profiles (id uuid primary key, email text, role text);
  create table if not exists public.user_profiles (user_id uuid primary key, full_name text, purok text, mobile_number text);
  alter table public.user_profiles add column if not exists date_hired date;
  create or replace function public.user_is_global_admin() returns boolean
  language sql stable security definer set search_path = public as $f$
    select exists (select 1 from public.platform_admins pa where pa.user_id = auth.uid());
  $f$;
  alter table storage.buckets add column if not exists name text;
`)
await applyMigrations(db, [
  ...(process.env.MIGRATIONS || '').split(',').filter(Boolean),
  '20261103160000_referral_both_active.sql',
  '20261128100000_multi_business_referrals.sql',
  '20261211090000_business_billing.sql',
  '20261211100000_business_lock_enforcement.sql',
  '20261211120000_my_business_logo.sql',
  '20261212090000_business_plans.sql',
  '20261212100000_feature_gating.sql',
  '20261212110000_plan_followups.sql',
  '20261211210000_stockman_role.sql',
  '20261130230000_attendance.sql',
  '20261228100000_hr_setup.sql',
  '20261228110000_hr_advances.sql',
  '20261228120000_hr_tools.sql',
  '20261228130000_hr_payroll.sql',
])
await seed(db)

const T = ID.tenant
const ADMIN = 'b0000000-0000-0000-0000-0000000000d0'
const S = {
  P: 'b0000000-0000-0000-0000-0000000000d1', ABS: 'b0000000-0000-0000-0000-0000000000d2',
  SWAP: 'b0000000-0000-0000-0000-0000000000d3', LATE: 'b0000000-0000-0000-0000-0000000000d4',
  NIGHT: 'b0000000-0000-0000-0000-0000000000d5', NOOUT: 'b0000000-0000-0000-0000-0000000000d6',
  HIRE: 'b0000000-0000-0000-0000-0000000000d7', SHORT: 'b0000000-0000-0000-0000-0000000000d8',
  ADV: 'b0000000-0000-0000-0000-0000000000d9', TOOL: 'b0000000-0000-0000-0000-0000000000da',
}
const NOSET = 'b0000000-0000-0000-0000-0000000000db'
const STK = 'b0000000-0000-0000-0000-0000000000dc'
const setToday = (d) => db.exec(`create or replace function public.today_ph() returns date language sql stable as $f$ select date '${d}' $f$;`)
await setToday('2026-12-20')
const users = [...Object.values(S), NOSET, ADMIN, STK]
await db.exec(`
  insert into auth.users (id, email) values ${users.map((u, i) => `('${u}', 'staff${i}@pkc.test')`).join(', ')};
  insert into public.tenant_users (user_id, tenant_id, role) values
    ${[...Object.values(S), NOSET].map((u) => `('${u}', '${T}', 'technician')`).join(', ')}, ('${ADMIN}', '${T}', 'admin'), ('${STK}', '${T}', 'stockman');
  insert into public.user_profiles (user_id, full_name, date_hired) values
    ${Object.entries(S).map(([k, u]) => `('${u}', '${k}', '${k === 'HIRE' ? '2026-12-10' : '2026-01-01'}')`).join(', ')};
  update public.tenants set work_start = '08:00' where id = '${T}';
`)
const as = (user, sql, params) => asUser(db, user, () => db.query(sql, params))
const val = async (user, sql, params) => Object.values((await as(user, sql, params)).rows[0])[0]
for (const u of Object.values(S)) {
  await as(ID.acc, `select public.hr_save_staff_pay($1, $2, '{"employment_status":"regular","monthly_rate":15000,"rest_day":0}'::jsonb)`, [T, u])
}
await as(ADMIN, `select public.hr_save_settings($1, '{"late_grace_minutes":10}'::jsonb)`, [T])

// Every staff member timed in 08:00 and out 17:00 PH on every Mon-Sat of December, then the exceptions.
await db.exec(`
  insert into public.attendance_logs (tenant_id, user_id, kind, method, at, work_day, latitude, longitude)
  select '${T}', u, k, 'qr', ((d::date + (case k when 'in' then time '08:00' else time '17:00' end)) at time zone 'Asia/Manila'), d::date, 7.4, 125.8
  from unnest(array[${Object.values(S).map((u) => `'${u}'::uuid`).join(',')}]) u,
       generate_series(date '2026-12-01', date '2026-12-31', interval '1 day') d,
       unnest(array['in', 'out']) k
  where extract(dow from d) <> 0;
  delete from public.attendance_logs where user_id = '${S.ABS}' and work_day = '2026-12-07';
  delete from public.attendance_logs where user_id = '${S.SWAP}' and work_day = '2026-12-08';
  insert into public.attendance_logs (tenant_id, user_id, kind, method, at, work_day, latitude, longitude)
    values ('${T}', '${S.SWAP}', 'in', 'qr', '2026-12-13 08:00+08', '2026-12-13', 7.4, 125.8);
  update public.attendance_logs set at = '2026-12-02 08:25+08' where user_id = '${S.LATE}' and work_day = '2026-12-02' and kind = 'in';
  update public.attendance_logs set at = '2026-12-03 23:30+00' where user_id = '${S.NIGHT}' and work_day = '2026-12-04' and kind = 'in';
  delete from public.attendance_logs where user_id = '${S.NOOUT}' and work_day = '2026-12-09' and kind = 'out';
  delete from public.attendance_logs where user_id = '${S.SHORT}';
  delete from public.attendance_logs where user_id = '${S.P}' and work_day = '2026-12-31';
`)
// Advance (released, 1000 over 2) for ADV and a small one for SHORT; tool charge 600 over 3 for TOOL.
const advance = async (u, amount, n) => {
  const id = await val(ID.acc, `select public.hr_create_advance($1, $2, $3, 'test', $4)`, [T, u, amount, n])
  await as(ID.acc, `select public.hr_release_advance($1)`, [id])
  return id
}
const advId = await advance(S.ADV, 1000, 2)
const shortAdv = await advance(S.SHORT, 300, 1)
await db.exec(`
  insert into public.tools (id, tenant_id, name, tag_code, status) values ('f0000000-0000-0000-0000-000000000001', '${T}', 'Splicer', 'SPL-9', 'damaged');
  insert into public.tool_checkouts (id, tenant_id, tool_id, user_id, returned_at, return_condition)
    values ('f0000000-0000-0000-0000-000000000002', '${T}', 'f0000000-0000-0000-0000-000000000001', '${S.TOOL}', now(), 'damaged');
  insert into public.tool_charges (tenant_id, checkout_id, user_id, amount, installments, consent, consent_photo_path)
    values ('${T}', 'f0000000-0000-0000-0000-000000000002', '${S.TOOL}', 600, 3, true, '${T}/consents/x.jpg');
`)

const line = async (run, u) => (await db.query(`select * from public.payroll_lines where run_id = $1 and user_id = $2`, [run, u])).rows[0]
const num = (v) => Number(v)

section('Cutoffs')
await t('the 31st is in the second half, paid on the 30th', async () => {
  const r = (await db.query(`select * from public.hr_period_for('2026-12-31')`)).rows[0]
  eq(r.period_start.toISOString().slice(0, 10), '2026-12-16'); eq(r.period_end.toISOString().slice(0, 10), '2026-12-31')
  eq(r.pay_date.toISOString().slice(0, 10), '2026-12-30')
})
await t('February second half ends on the 28th, paid on the 28th', async () => {
  const r = (await db.query(`select * from public.hr_period_for('2027-02-20')`)).rows[0]
  eq(r.period_end.toISOString().slice(0, 10), '2027-02-28'); eq(r.pay_date.toISOString().slice(0, 10), '2027-02-28')
})
await t('only the 1st or the 16th starts a payroll', async () => {
  await rejects(() => as(ID.acc, `select public.hr_create_run($1, '2026-12-05')`, [T]), /1st or the 16th/)
})

section('Dec 1-15 draft')
const run1 = await val(ID.acc, `select public.hr_create_run($1, '2026-12-01')`, [T])
await t('creating the same cutoff twice returns the same run', async () => {
  eq(await val(ID.acc, `select public.hr_create_run($1, '2026-12-01')`, [T]), run1)
})
await t('half-month base', async () => {
  const l = await line(run1, S.P)
  eq(l.base, '7500.00'); eq(l.daily_rate, '575.08'); eq(l.net, '7500.00'); eq(num(l.absent_days), 0)
})
await t('absences skip the rest day', async () => {
  const l = await line(run1, S.ABS)
  eq(l.absent_dates.map((d) => d.toISOString().slice(0, 10)).join(','), '2026-12-07')
  eq(l.absent_amount, '575.08'); eq(l.net, '6924.92')
})
await t('rest-day swap', async () => {
  eq(num((await line(run1, S.SWAP)).absent_days), 0)
})
await t('late with grace', async () => {
  const l = await line(run1, S.LATE)
  eq(l.late_minutes, 15); eq(l.late_amount, '17.97')
})
await t('late-night punch counts on its PH work_day', async () => {
  const l = await line(run1, S.NIGHT)
  eq(num(l.absent_days), 0, 'not absent'); eq(l.late_minutes, 0, 'not late')
})
await t('no time-out flagged, not deducted', async () => {
  const l = await line(run1, S.NOOUT)
  eq(l.no_timeout_dates.map((d) => d.toISOString().slice(0, 10)).join(','), '2026-12-09'); eq(l.net, '7500.00')
})
await t('hired mid-period prorated as not employed, not absent', async () => {
  const l = await line(run1, S.HIRE)
  eq(l.not_employed_days, 8); eq(l.not_employed_amount, '4600.64'); eq(num(l.absent_days), 0); eq(l.net, '2899.36')
})
await t('staff without pay profile is listed, not paid', async () => {
  const r = (await db.query(`select not_set_up from public.payroll_runs where id = $1`, [run1])).rows[0]
  ok(r.not_set_up.includes(NOSET), 'listed'); ok(r.not_set_up.includes(ADMIN), 'admin listed too')
  eq(await line(run1, NOSET), undefined, 'no line')
})
await t('advance deducted only after release', async () => {
  eq((await line(run1, S.ADV)).advance_deduction, '500.00'); eq((await line(run1, S.ADV)).net, '7000.00')
  eq(num((await db.query(`select public.hr_advance_balance($1) v`, [advId])).rows[0].v), 1000, 'draft does not lower the balance')
})
await t('tool charge deducted in installments', async () => {
  eq((await line(run1, S.TOOL)).tool_deduction, '200.00')
})
await t('absence override survives rebuild', async () => {
  const l = await line(run1, S.ABS)
  await rejects(() => as(ID.acc, `select public.hr_set_absent_override($1, 0.5, null)`, [l.id]), /note/)
  await as(ID.acc, `select public.hr_set_absent_override($1, 0.5, 'half day sick')`, [l.id])
  await as(ID.acc, `select public.hr_build_run($1)`, [run1])
  const l2 = await line(run1, S.ABS)
  eq(num(l2.absent_days), 0.5); eq(l2.absent_amount, '287.54')
})
await t('manual adjustment survives rebuild', async () => {
  const l = await line(run1, S.P)
  await as(ID.acc, `select public.hr_add_adjustment($1, 'earning', 'Bonus', 100)`, [l.id])
  await as(ID.acc, `select public.hr_build_run($1)`, [run1])
  eq((await line(run1, S.P)).net, '7600.00')
})
await t('shortfall: net floored at 0, advance skipped', async () => {
  let l = await line(run1, S.SHORT)
  eq(num(l.absent_days), 13); eq(l.absent_amount, '7500.00', 'no day worked: nothing earned, absences = the half-month')
  await as(ID.acc, `select public.hr_add_adjustment($1, 'deduction', 'Uniform', 100)`, [l.id])
  l = await line(run1, S.SHORT)
  eq(l.net, '0.00'); eq(l.advance_deduction, '0.00'); ok(l.flags.includes('shortfall:100.00'), `only the real deduction carries: ${l.flags}`)
  eq(num((await db.query(`select public.hr_advance_balance($1) v`, [shortAdv])).rows[0].v), 300, 'advance waits')
})
await t('staff never see a draft', async () => {
  eq((await as(S.P, `select count(*)::int n from public.payroll_lines`)).rows[0].n, 0)
  const pl = (await line(run1, S.P)).id
  await rejects(() => as(S.P, `select public.hr_payslip($1)`, [pl]), /not ready|cannot/)
})

section('Finalize')
await t('finalize freezes, lowers balances, staff see own line', async () => {
  await as(ID.acc, `select public.hr_finalize_run($1)`, [run1])
  eq((await db.query(`select status, assumed_from from public.payroll_runs where id = $1`, [run1])).rows[0].assumed_from, null, 'no assumed days')
  eq(num((await db.query(`select public.hr_advance_balance($1) v`, [advId])).rows[0].v), 500, 'balance')
  eq((await as(S.P, `select count(*)::int n from public.payroll_lines`)).rows[0].n, 1, 'own')
  eq((await as(S.P, `select count(*)::int n from public.payroll_runs where id = $1`, [run1])).rows[0].n, 1, 'own finalized run visible')
  const slip = await val(S.P, `select public.hr_payslip($1)`, [(await line(run1, S.P)).id])
  eq(slip.net, 7600); eq(slip.adjustments.length, 1)
  eq((await as(ID.acc2, `select count(*)::int n from public.payroll_lines`)).rows[0].n, 0, 'other tenant')
})
await t('finalized run cannot be rebuilt or edited', async () => {
  await rejects(() => as(ID.acc, `select public.hr_build_run($1)`, [run1]), /draft/)
  const pl = (await line(run1, S.P)).id
  await rejects(() => as(ID.acc, `select public.hr_add_adjustment($1, 'earning', 'x', 1)`, [pl]), /draft/)
})
await t('finalized line keeps the old rate after a raise', async () => {
  await as(ID.acc, `select public.hr_save_staff_pay($1, $2, '{"monthly_rate":20000}'::jsonb)`, [T, S.P])
  eq((await line(run1, S.P)).monthly_rate, '15000.00')
})

section('Dec 16-31 built and finalized on Dec 30, then Jan 1-15')
await setToday('2026-12-30')
// ABS has not timed in yet on the morning of Dec 30, and never does that day.
await db.exec(`delete from public.attendance_logs where user_id = '${S.ABS}' and work_day = '2026-12-30'`)
const run2 = await val(ID.acc, `select public.hr_create_run($1, '2026-12-16')`, [T])
await t('days not reached count present', async () => {
  eq(num((await line(run2, S.P)).absent_days), 0, 'Dec 31 not reached')
  eq(num((await line(run2, S.ABS)).absent_days), 0, 'today (Dec 30) not reached yet')
  eq((await line(run2, S.P)).daily_rate, '766.77', 'new rate on drafts')
})
await t('shortfall carries to the next payroll', async () => {
  const adj = (await db.query(`select * from public.payroll_adjustments where run_id = $1 and user_id = $2 and source = 'carry'`, [run2, S.SHORT])).rows
  eq(adj.length, 1); eq(adj[0].amount, '100.00')
})
await t('paid_off at zero', async () => {
  await as(ID.acc, `select public.hr_finalize_run($1)`, [run2])
  eq((await db.query(`select assumed_from from public.payroll_runs where id = $1`, [run2])).rows[0].assumed_from.toISOString().slice(0, 10), '2026-12-30')
  eq((await db.query(`select status from public.cash_advances where id = $1`, [advId])).rows[0].status, 'paid_off')
})
await t('next run corrects the assumed days', async () => {
  await setToday('2027-01-05')
  const run3 = await val(ID.acc, `select public.hr_create_run($1, '2027-01-01')`, [T])
  const l = await line(run3, S.P)
  eq(l.correction_amount, '766.77'); ok(String(l.correction_note).includes('2026-12-31'), l.correction_note)
  eq(num((await line(run3, S.LATE)).correction_amount), 0, 'others not corrected')
  const a = await line(run3, S.ABS)
  eq(a.correction_amount, '575.08'); ok(String(a.correction_note).includes('2026-12-30'), a.correction_note)
})
await t('mark paid and delete draft', async () => {
  const draft = (await db.query(`select id from public.payroll_runs where period_start = '2027-01-01'`)).rows[0].id
  await rejects(() => as(ID.acc, `select public.hr_mark_paid($1)`, [draft]), /finalized/)
  await as(ID.acc, `select public.hr_mark_paid($1)`, [run1])
  eq((await db.query(`select status from public.payroll_runs where id = $1`, [run1])).rows[0].status, 'paid')
  const run3 = (await db.query(`select id from public.payroll_runs where period_start = '2027-01-01'`)).rows[0].id
  await rejects(() => as(ID.acc, `select public.hr_delete_draft($1, '')`, [run3]), /reason/)
  await as(ID.acc, `select public.hr_delete_draft($1, 'test')`, [run3])
  await rejects(() => as(ID.acc, `select public.hr_delete_draft($1, 'x')`, [run1]), /draft/)
})
await t('removed staff and staff who left before the cutoff get no line', async () => {
  await setToday('2027-01-20')
  await db.exec(`delete from public.tenant_users where user_id = '${S.NOOUT}'`)
  await as(ID.acc, `select public.hr_save_staff_pay($1, $2, '{"date_left":"2026-12-31"}'::jsonb)`, [T, S.HIRE])
  const run4 = await val(ID.acc, `select public.hr_create_run($1, '2027-01-01')`, [T])
  eq(await line(run4, S.NOOUT), undefined, 'removed staff')
  eq(await line(run4, S.HIRE), undefined, 'left before the cutoff')
})
await t('stockman without pay details is listed as not set up', async () => {
  const run4 = (await db.query(`select id, not_set_up from public.payroll_runs where period_start = '2027-01-01'`)).rows[0]
  ok(run4.not_set_up.includes(STK), 'stockman listed')
})
await t('staff cannot run payroll', async () => {
  await rejects(() => as(S.P, `select public.hr_create_run($1, '2027-01-16')`, [T]), /accounting or admin/)
})

summary()
