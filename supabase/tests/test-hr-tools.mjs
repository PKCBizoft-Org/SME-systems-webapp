// HR Phase 1, part 3: field tools. Stockman/admin sign tools out and back, one holder at a
// time, due today / by a date / kept; damaged or lost returns become incidents that can be
// charged to payroll only with written consent and a photo of it.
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
  '20261228100000_hr_setup.sql',
  '20261228110000_hr_advances.sql',
  '20261228120000_hr_tools.sql',
])
await seed(db)

const STOCK = 'b0000000-0000-0000-0000-0000000000c1'
const TECH = 'b0000000-0000-0000-0000-0000000000c2'
const TECH2 = 'b0000000-0000-0000-0000-0000000000c3'
const T = ID.tenant
await db.exec(`
  insert into auth.users (id, email) values ('${STOCK}', 'stock@pkc.test'), ('${TECH}', 'tech@pkc.test'), ('${TECH2}', 'tech2@pkc.test');
  insert into public.tenant_users (user_id, tenant_id, role) values
    ('${STOCK}', '${T}', 'inventory'), ('${TECH}', '${T}', 'technician'), ('${TECH2}', '${T}', 'technician');
  insert into public.user_profiles (user_id, full_name) values ('${TECH}', 'Tech One') on conflict do nothing;
  -- Fixed clock: today 2026-12-14 (PH), work_end 17:00 PH.
  create or replace function public.today_ph() returns date language sql stable as $f$ select date '2026-12-14' $f$;
`)
const as = (user, sql, params) => asUser(db, user, () => db.query(sql, params))
const val = async (user, sql, params) => Object.values((await as(user, sql, params)).rows[0])[0]
const addTool = async (tag) => (await as(STOCK, `insert into public.tools (tenant_id, name, tag_code) values ($1, 'Fusion splicer', $2) returning id`, [T, tag])).rows[0].id
const signOut = (user, tool, mode, until = null) => val(user, `select public.hr_tool_sign_out($1, $2, $3, $4)`, [tool, TECH, mode, until])
const due = async (co) => (await db.query(`select to_char(due_at at time zone 'Asia/Manila', 'YYYY-MM-DD HH24:MI') d from public.tool_checkouts where id = $1`, [co])).rows[0].d

section('Sign out')
const splicer = await addTool('SPL-001')
await t('stockman signs out, technician cannot sign out', async () => {
  await rejects(() => signOut(TECH, splicer, 'today'), /Stockman or an admin/)
  const co = await signOut(STOCK, splicer, 'today')
  ok(co, 'checkout id')
  const tool = (await db.query(`select status, holder_user_id from public.tools where id = $1`, [splicer])).rows[0]
  eq(tool.status, 'out'); eq(tool.holder_user_id, TECH)
})
await t('a tool cannot be out twice', async () => {
  await rejects(() => signOut(STOCK, splicer, 'today'), /already out/)
})
await t('today mode due at work_end PH', async () => {
  const co = (await db.query(`select id from public.tool_checkouts where tool_id = $1 and returned_at is null`, [splicer])).rows[0].id
  eq(await due(co), '2026-12-14 17:00')
})
await t('keep mode has no due date and is never overdue', async () => {
  const ladder = await addTool('LAD-001')
  const co = await signOut(STOCK, ladder, 'keep')
  eq(await due(co), null)
  const rows = (await as(STOCK, `select tag_code from public.hr_overdue_tools($1)`, [T])).rows
  ok(!rows.some((r) => r.tag_code === 'LAD-001'), 'not overdue')
})
await t('until mode needs a date from today on', async () => {
  const opm = await addTool('OPM-001')
  await rejects(() => signOut(STOCK, opm, 'until', '2026-12-13'), /today or later/)
  // far ahead: hr_overdue_tools compares with the real clock, so a date just after the fixed 'today' goes stale
  const co = await signOut(STOCK, opm, 'until', '2099-12-16')
  eq(await due(co), '2099-12-16 17:00')
})
await t('overdue lists only past-due open checkouts', async () => {
  await db.query(`update public.tool_checkouts set due_at = now() - interval '1 hour' where tool_id = $1 and returned_at is null`, [splicer])
  const rows = (await as(STOCK, `select tag_code, holder_name from public.hr_overdue_tools($1)`, [T])).rows
  eq(rows.map((r) => r.tag_code).join(','), 'SPL-001')
  eq(rows[0].holder_name, 'Tech One')
})

section('Return and incidents')
await t('return damaged without photo or note is refused', async () => {
  await rejects(() => as(STOCK, `select public.hr_tool_return($1, 'damaged')`, [splicer]), /photo or a note/)
})
await t('return damaged with a note marks the tool damaged', async () => {
  await as(STOCK, `select public.hr_tool_return($1, 'damaged', 'cracked screen')`, [splicer])
  eq((await db.query(`select status, holder_user_id from public.tools where id = $1`, [splicer])).rows[0].status, 'damaged')
})
const coDamaged = (await db.query(`select id from public.tool_checkouts where tool_id = $1`, [splicer])).rows[0].id
await t('technician sees own checkouts; explanation only by that technician', async () => {
  ok((await as(TECH, `select count(*)::int n from public.tool_checkouts`)).rows[0].n >= 1, 'own')
  eq((await as(TECH2, `select count(*)::int n from public.tool_checkouts`)).rows[0].n, 0, 'other tech')
  await rejects(() => as(TECH2, `select public.hr_tool_explain($1, 'not me')`, [coDamaged]), /technician who had/)
  await as(TECH, `select public.hr_tool_explain($1, 'fell from the pole')`, [coDamaged])
})
await t('charge refused without consent or without photo', async () => {
  await rejects(() => as(ID.acc, `select public.hr_tool_charge($1, 2000, 2, false, 'x/consents/a.jpg')`, [coDamaged]), /agreed in writing/)
  await rejects(() => as(ID.acc, `select public.hr_tool_charge($1, 2000, 2, true, null)`, [coDamaged]), /photo of the signed/)
  const id = await val(ID.acc, `select public.hr_tool_charge($1, 2000, 2, true, $2)`, [coDamaged, `${T}/consents/a.jpg`])
  eq(Number((await db.query(`select public.hr_tool_charge_balance($1) v`, [id])).rows[0].v), 2000, 'balance')
})
await t('charge refused for a good return', async () => {
  const cleaver = await addTool('CLV-001')
  await signOut(STOCK, cleaver, 'today')
  await as(STOCK, `select public.hr_tool_return($1, 'good')`, [cleaver])
  const co = (await db.query(`select id from public.tool_checkouts where tool_id = $1`, [cleaver])).rows[0].id
  await rejects(() => as(ID.acc, `select public.hr_tool_charge($1, 100, 1, true, $2)`, [co, `${T}/consents/b.jpg`]), /damaged or lost/)
  eq((await db.query(`select status from public.tools where id = $1`, [cleaver])).rows[0].status, 'available')
})
await t('stockman cannot charge; other business sees no tools', async () => {
  await rejects(() => as(STOCK, `select public.hr_tool_charge($1, 100, 1, true, $2)`, [coDamaged, `${T}/consents/c.jpg`]), /accounting or admin/)
  eq((await as(ID.acc2, `select count(*)::int n from public.tools`)).rows[0].n, 0)
})

await t('the stockman role can sign tools out', async () => {
  const STK = 'b0000000-0000-0000-0000-0000000000c4'
  await db.exec(`insert into auth.users (id, email) values ('${STK}', 'stk2@pkc.test');
    insert into public.tenant_users (user_id, tenant_id, role) values ('${STK}', '${T}', 'stockman');`)
  const ladder = (await as(STK, `insert into public.tools (tenant_id, name, tag_code) values ($1, 'Ladder', 'LAD-1') returning id`, [T])).rows[0].id
  await signOut(STK, ladder, 'keep')
})
await t('one charge per incident; a charge can be cancelled with a reason', async () => {
  await rejects(() => as(ID.acc, `select public.hr_tool_charge($1, 500, 1, true, $2)`, [coDamaged, `${T}/consents/d.jpg`]), /already charged/)
  const id = (await db.query(`select id from public.tool_charges where checkout_id = $1`, [coDamaged])).rows[0].id
  await rejects(() => as(STOCK, `select public.hr_cancel_tool_charge($1, 'typo')`, [id]), /accounting or admin/)
  await rejects(() => as(ID.acc, `select public.hr_cancel_tool_charge($1, '')`, [id]), /reason/)
  await as(ID.acc, `select public.hr_cancel_tool_charge($1, 'typed 2000 instead of 200')`, [id])
  eq(Number((await db.query(`select public.hr_tool_charge_balance($1) v`, [id])).rows[0].v), 0, 'nothing more taken')
  await as(ID.acc, `select public.hr_tool_charge($1, 200, 1, true, $2)`, [coDamaged, `${T}/consents/e.jpg`])
})

summary()
