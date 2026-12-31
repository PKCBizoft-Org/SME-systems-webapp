// Who may read the business's bills, payments and history log (2026-12-31): technicians and stockmen may not.
// NO_FIX=1 runs the same checks without the fix, to prove the test really catches the old behaviour.
import { createDb, asUser } from './lib.mjs'
import { applyMigrations } from './migrate.mjs'
import { ID, seed, addBill } from './seed.mjs'
import { t, eq, section, summary } from './kit.mjs'

const { db } = await createDb()
await db.exec(`
  create table if not exists public.platform_admins (user_id uuid primary key, created_at timestamptz default now());
  alter table public.tenants add column if not exists gcash_qr_url text;
  create or replace function public.user_is_global_admin() returns boolean
  language sql stable security definer set search_path = public as $f$
    select exists (select 1 from public.platform_admins pa where pa.user_id = auth.uid());
  $f$;
`)
await applyMigrations(db, [
  ...(process.env.MIGRATIONS || '').split(',').filter(Boolean),
  '20261211090000_business_billing.sql',
  '20261211100000_business_lock_enforcement.sql',
  ...(process.env.NO_FIX ? [] : ['20261231090000_bills_not_for_field_staff.sql']),
])
await seed(db)
// The stockman role is newer than the schema snapshot.
await db.exec('alter table public.tenant_users drop constraint if exists tenant_users_role_check')

const user = (n) => `e0000000-0000-0000-0000-00000000000${n}`
const U = { admin: user(1), collector: user(2), inventory: user(3), technician: user(4), stockman: user(5), both: user(6), otherAdmin: user(7), platform: user(8) }
for (const [name, id] of Object.entries(U)) await db.query('insert into auth.users (id, email) values ($1, $2)', [id, `${name}@pkc.test`])
for (const role of ['admin', 'collector', 'inventory', 'technician', 'stockman'])
  await db.query('insert into public.tenant_users (user_id, tenant_id, role) values ($1, $2, $3)', [U[role], ID.tenant, role])
await db.query('insert into public.tenant_users (user_id, tenant_id, role) values ($1, $2, $3)', [U.otherAdmin, ID.tenant2, 'admin'])
await db.query('insert into public.platform_admins (user_id) values ($1)', [U.platform])
// A technician who is also a customer.
await db.query(`update public.clients set user_id = $1 where id = $2`, [U.technician, ID.c3])

const b1 = await addBill(db, { client: ID.c1, billId: 'SAM-90001' })
const b3 = await addBill(db, { client: ID.c3, billId: 'SAM-90003' })
for (const [client, bill] of [[ID.c1, b1], [ID.c3, b3]])
  await db.query(`insert into public.payments (tenant_id, client_id, billing_id, amount_paid, payment_date, payment_method) values ($1, $2, $3, 100, current_date, 'Cash')`, [ID.tenant, client, bill])
await db.query(`insert into public.audit_log (tenant_id, client_id, changed_by_email, field_name, old_value, new_value) values ($1, $2, 'x@pkc.test', 'plan_name', 'a', 'b')`, [ID.tenant, ID.c1])

const total = async (table) => Number((await db.query(`select count(*) n from public.${table} where tenant_id = '${ID.tenant}'`)).rows[0].n)
const seen = async (who, table) => Number((await asUser(db, who, () => db.query(`select count(*) n from public.${table} where tenant_id = '${ID.tenant}'`))).rows[0].n)
const TABLES = ['billing', 'payments', 'audit_log', 'billing_balances']

section('1. These roles keep reading everything')
for (const role of ['admin', 'collector', 'inventory', 'platform'])
  await t(role, async () => { for (const table of TABLES) eq(await seen(U[role], table), await total(table), table) })
await t('accounting', async () => { for (const table of TABLES) eq(await seen(ID.acc, table), await total(table), table) })

section('2. Technicians and stockmen do not')
await t('a stockman reads none', async () => { for (const table of TABLES) eq(await seen(U.stockman, table), 0, table) })
await t('a technician who is also a customer reads only the own bill and payment', async () => {
  for (const table of ['billing', 'payments', 'billing_balances']) eq(await seen(U.technician, table), 1, table)
  eq(await seen(U.technician, 'audit_log'), 0, 'audit_log')
})
await t('a technician still opens the customers', async () => eq(await seen(U.technician, 'clients'), await total('clients'), 'clients'))

section('3. Nothing else moved')
await t('a customer reads the own bill only', async () => {
  eq(await seen(ID.u1, 'billing'), 1, 'billing'); eq(await seen(ID.u1, 'payments'), 1, 'payments'); eq(await seen(ID.u1, 'audit_log'), 0, 'audit_log')
})
await t('another business reads none', async () => { for (const table of TABLES) eq(await seen(U.otherAdmin, table), 0, table) })
await db.query(`update public.tenants set locked_manual = true where id = $1`, [ID.tenant])
await t('a locked business still reads none', async () => { for (const table of ['billing', 'payments', 'audit_log']) eq(await seen(U.collector, table), 0, table) })
process.exit(summary() ? 1 : 0)
