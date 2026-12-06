// Deleting needs the admin password: the browser cannot delete directly, the server
// removes customers through admin_remove_client_as after checking the password.
import { createDb, asUser } from './lib.mjs'
import { applyMigrations } from './migrate.mjs'
import { ID, seed } from './seed.mjs'
import { t, rejects, eq, ok, section, summary } from './kit.mjs'

const { db } = await createDb()
// Tables newer than the replica.
await db.exec(`
  alter table public.clients add column if not exists referred_by_staff_id uuid, add column if not exists address text;
  create table if not exists public.staff_referral_rewards (id uuid primary key default gen_random_uuid(), tenant_id uuid, staff_user_id uuid, client_id uuid, amount numeric);
  alter table public.client_site_photos add column if not exists storage_path text;
  create table if not exists public.inventory_kits (id uuid primary key default gen_random_uuid(), tenant_id uuid, name text);
  alter table public.inventory_kit_items add column if not exists kit_id uuid references public.inventory_kits(id) on delete cascade, add column if not exists tenant_id uuid, add column if not exists quantity numeric;
  create table if not exists public.messenger_bot_phrases (id uuid primary key default gen_random_uuid(), tenant_id uuid, phrase text);
  grant all on public.client_site_photos, public.inventory_kits, public.inventory_kit_items, public.messenger_bot_phrases to authenticated;
`)
await applyMigrations(db, [
  '20261203170000_claim_existing_client.sql',
  '20261206150000_multi_line_accounts.sql',
  '20261206151000_multi_line_staff.sql',
  '20261206180000_admin_delete_with_password.sql',
  '20261206190000_admin_delete_hardening.sql',
])
await seed(db)

const ADMIN = 'b0000000-0000-0000-0000-0000000000aa'
const TECH = 'b0000000-0000-0000-0000-0000000000bb'
const EMPTY = 'd0000000-0000-0000-0000-000000000061'
const BILLED = 'd0000000-0000-0000-0000-000000000062'
await db.exec(`
  insert into auth.users (id, email) values ('${ADMIN}', 'admin@pkc.test'), ('${TECH}', 'tech@pkc.test');
  insert into public.tenant_users (user_id, tenant_id, role) values ('${ADMIN}', '${ID.tenant}', 'admin'), ('${TECH}', '${ID.tenant}', 'technician');
  insert into public.clients (id, tenant_id, customer_name, installation_status, account_status) values
    ('${EMPTY}', '${ID.tenant}', 'Duplicate Entry', 'Installed', 'Active'),
    ('${BILLED}', '${ID.tenant}', 'Billed Entry', 'Installed', 'Active');
  insert into public.billing (tenant_id, client_id, bill_id, status, amount_due) values ('${ID.tenant}', '${BILLED}', 'B-X', 'Unpaid', 1000);
  insert into public.audit_log (tenant_id, client_id, changed_by_email, field_name, old_value, new_value)
    values ('${ID.tenant}', '${EMPTY}', 'import', 'imported', '', 'J-1');
`)

const one = async (sql, params) => (await db.query(sql, params)).rows[0]
const as = (user, sql, params) => asUser(db, user, () => db.query(sql, params))

section('1. The browser cannot delete')
await t('a signed-in admin cannot delete a customer directly', async () => {
  try { await as(ADMIN, `delete from public.clients where id = $1`, [EMPTY]) } catch { /* refused */ }
  eq((await one(`select count(*)::int n from public.clients where id = $1`, [EMPTY])).n, 1)
})
await t('a site photo cannot be deleted directly', async () => {
  await db.exec(`insert into public.client_site_photos (id, client_id, storage_path) values ('d0000000-0000-0000-0000-000000000071', '${BILLED}', 'x')`)
  await rejects(() => as(ADMIN, `delete from public.client_site_photos where id = 'd0000000-0000-0000-0000-000000000071'`), /admin password/)
})
await t('a kit with items cannot be deleted directly, an empty half-built kit can', async () => {
  await db.exec(`insert into public.inventory_kits (id, tenant_id, name) values ('d0000000-0000-0000-0000-000000000081', '${ID.tenant}', 'Full'), ('d0000000-0000-0000-0000-000000000082', '${ID.tenant}', 'Empty');
    insert into public.inventory_kit_items (kit_id, tenant_id, quantity) values ('d0000000-0000-0000-0000-000000000081', '${ID.tenant}', 1)`)
  await rejects(() => as(ADMIN, `delete from public.inventory_kits where id = 'd0000000-0000-0000-0000-000000000081'`), /admin password/)
  await as(ADMIN, `delete from public.inventory_kits where id = 'd0000000-0000-0000-0000-000000000082'`)
  eq((await one(`select count(*)::int n from public.inventory_kits where id = 'd0000000-0000-0000-0000-000000000082'`)).n, 0)
})
await t('the server (service role) can still delete', async () => {
  await db.exec(`set role service_role; delete from public.client_site_photos where id = 'd0000000-0000-0000-0000-000000000071'; reset role;`)
  eq((await one(`select count(*)::int n from public.client_site_photos`)).n, 0)
})

await t('kit items cannot be deleted directly (no way around the kit rule)', async () => {
  await rejects(() => as(ADMIN, `delete from public.inventory_kit_items where kit_id = 'd0000000-0000-0000-0000-000000000081'`), /admin password/)
})
await t('wrong passwords are counted one by one and lock on the 5th', async () => {
  await db.exec(`create table if not exists public.staff_security (user_id uuid primary key, secondary_hash text, failed_attempts integer default 0, locked_until timestamptz);
    insert into public.staff_security (user_id, secondary_hash) values ('${ADMIN}', 'x') on conflict do nothing`)
  const seen = []
  for (let i = 0; i < 5; i++) seen.push((await one(`select public.staff_password_failed($1) r`, [ADMIN])).r)
  eq(seen.map((r) => r.attempts).join(','), '1,2,3,4,5')
  eq(seen[4].locked, true, 'locked on the 5th')
  ok((await one(`select locked_until from public.staff_security where user_id = $1`, [ADMIN])).locked_until, 'lock time set')
})

section('2. Remove customer')
await t('a technician cannot remove a customer', async () => {
  await rejects(() => db.query(`select public.admin_remove_client_as($1, $2)`, [TECH, EMPTY]), /Only an admin/)
})
await t('a record with no bills is deleted, its history kept unlinked', async () => {
  eq((await one(`select public.admin_remove_client_as($1, $2) r`, [ADMIN, EMPTY])).r, 'deleted')
  eq((await one(`select count(*)::int n from public.clients where id = $1`, [EMPTY])).n, 0)
  eq((await one(`select count(*)::int n from public.audit_log where field_name = 'imported' and client_id is null`)).n, 1, 'old history kept')
  ok((await one(`select new_value v from public.audit_log where field_name = 'customer_deleted'`)).v, 'deletion logged')
})
await t('a record with bills is removed: hidden, billing stopped, history kept', async () => {
  eq((await one(`select public.admin_remove_client_as($1, $2) r`, [ADMIN, BILLED])).r, 'removed')
  const c = await one(`select removed_at, removed_by, installation_status s, account_status a from public.clients where id = $1`, [BILLED])
  ok(c.removed_at, 'removed_at set'); eq(c.removed_by, 'admin@pkc.test'); eq(c.s, 'Terminated'); eq(c.a, 'Inactive')
  eq((await one(`select count(*)::int n from public.billing where client_id = $1`, [BILLED])).n, 1, 'bill kept')
})
await t('a removed customer can be restored', async () => {
  await db.query(`select public.admin_restore_client_as($1, $2)`, [ADMIN, BILLED])
  eq((await one(`select removed_at from public.clients where id = $1`, [BILLED])).removed_at, null)
})
await t('a customer with other lines under it must lose them first', async () => {
  await db.exec(`update public.clients set account_holder_id = '${ID.c1}' where id = '${BILLED}'`)
  await rejects(() => db.query(`select public.admin_remove_client_as($1, $2)`, [ADMIN, ID.c1]), /other lines/)
})
await t('customers cannot call the remove function', async () => {
  await rejects(() => as(ID.u1, `select public.admin_remove_client_as($1, $2)`, [ADMIN, BILLED]), /permission denied/)
})

summary()
