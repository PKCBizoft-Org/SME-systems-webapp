// Cancelling a stock receipt that was entered by mistake (PKC 2027-01-02).
import { createDb, asUser } from './lib.mjs'
import { applyMigrations } from './migrate.mjs'
import { ID, seed } from './seed.mjs'
import { t, rejects, eq, section, summary } from './kit.mjs'

const { db } = await createDb()
await db.exec(`
  drop view if exists public.inventory_catalog;
  drop table if exists public.inventory_kit_items cascade;
  drop table if exists public.inventory_movements cascade;
  drop table if exists public.inventory_items cascade;
  create table public.inventory_items (
    id uuid primary key default gen_random_uuid(), tenant_id uuid not null, name text not null,
    quantity_on_hand numeric not null default 0, unit_cost numeric, is_active boolean not null default true);
  create table public.inventory_movements (
    id uuid primary key default gen_random_uuid(), tenant_id uuid not null, item_id uuid not null references public.inventory_items(id),
    movement_type text not null, quantity_change numeric not null, client_id uuid, repair_id uuid, backbone_job_id uuid,
    unit_cost numeric, serials text[], created_at timestamptz default now());
  create table if not exists public.truck_stock_log (tenant_id uuid, item_id uuid, change numeric, kind text, created_at timestamptz);
  create table if not exists public.expenses (tenant_id uuid, category text, amount numeric, voided_at timestamptz, expense_date date);
  create or replace function public.actor_is_payment_staff(p_actor uuid, p_tenant uuid) returns boolean language sql stable security definer as
    $f$ select exists (select 1 from public.tenant_users where user_id = p_actor and tenant_id = p_tenant and role in ('admin', 'accounting')) $f$;
  create or replace function public.actor_is_tenant_role(p_actor uuid, p_tenant uuid, p_roles text[]) returns boolean language sql stable security definer as
    $f$ select exists (select 1 from public.tenant_users where user_id = p_actor and tenant_id = p_tenant and role = any (p_roles)) $f$;
  grant all on public.inventory_items, public.inventory_movements to authenticated, service_role;
`)
await applyMigrations(db, ['20270102190000_cancel_wrong_stock_receipt.sql'])
await db.exec(`create trigger inventory_movements_immutable_trg before delete or update on public.inventory_movements
  for each row execute function public.inventory_movements_immutable();
  -- The live rule: quantity only changes from inside a movement trigger.
  create or replace function public.inventory_items_guard() returns trigger language plpgsql as $f$
  begin
    if NEW.quantity_on_hand is distinct from OLD.quantity_on_hand and pg_trigger_depth() < 2 then
      raise exception 'Stock quantity cannot be edited directly. Record a stock movement instead.';
    end if;
    return NEW;
  end $f$;
  create trigger inventory_items_guard_trg before update on public.inventory_items
    for each row execute function public.inventory_items_guard();`)
await seed(db)

const ADMIN = 'e0000000-0000-0000-0000-000000000071'
const INV = 'e0000000-0000-0000-0000-000000000072'
await db.exec(`
  insert into auth.users (id, email) values ('${ADMIN}', 'admin@pkc.test'), ('${INV}', 'inv@pkc.test');
  insert into public.tenant_users (user_id, tenant_id, role) values ('${ADMIN}', '${ID.tenant}', 'admin'), ('${INV}', '${ID.tenant}', 'inventory');
`)
const one = async (sql, params) => (await db.query(sql, params)).rows[0]
const item = async (qty, active = true) =>
  (await one(`insert into public.inventory_items (tenant_id, name, quantity_on_hand, unit_cost, is_active) values ($1, 'NAP box', $2, 520, $3) returning id`, [ID.tenant, qty, active])).id
const move = async (id, type, qty, serials = null) =>
  (await one(`insert into public.inventory_movements (tenant_id, item_id, movement_type, quantity_change, unit_cost, serials) values ($1, $2, $3, $4, 520, $5) returning id`, [ID.tenant, id, type, qty, serials])).id
const voidIt = (actor, id) => one(`select public.admin_void_receipt_as($1, $2) n`, [actor, id])
const bought = async () =>
  Number((await asUser(db, ADMIN, () => db.query(`select public.profit_summary($1, current_date - 2, current_date + 2) p`, [ID.tenant]))).rows[0].p.stock_bought)
const onHand = async (id) => Number((await one(`select quantity_on_hand q from public.inventory_items where id = $1`, [id])).q)

const NAP = await item(277, false)
await move(NAP, 'stock_in', 2)
const WRONG = await move(NAP, 'stock_in', 275)

section('Cancel a wrong receipt')
await t('a removed item still counts as bought until its receipt is cancelled', async () => eq(await bought(), 277 * 520))
await t('inventory staff cannot cancel', () => rejects(() => voidIt(INV, WRONG), /Only an admin/))
await t('the browser cannot call it or mark a row itself', async () => {
  await rejects(() => asUser(db, ADMIN, () => db.query(`select public.admin_void_receipt_as($1, $2)`, [ADMIN, WRONG])), /permission denied/)
  await rejects(() => asUser(db, ADMIN, () => db.query(`update public.inventory_movements set voided_at = now() where id = $1`, [WRONG])), /cannot be changed/)
})
await t('an admin cancels it: stock and stock bought go down, the row and a log entry stay', async () => {
  await voidIt(ADMIN, WRONG)
  eq(await bought(), 2 * 520)
  eq(await onHand(NAP), 2)
  eq((await one(`select voided_by_email e from public.inventory_movements where id = $1`, [WRONG])).e, 'admin@pkc.test')
  eq((await one(`select count(*)::int n from public.audit_log where field_name = 'stock_receipt_cancelled'`)).n, 1)
})
await t('it cannot be cancelled twice', () => rejects(() => voidIt(ADMIN, WRONG), /already cancelled/))
await t('used stock, serials and other movements are refused', async () => {
  const used = await item(3)
  const r = await move(used, 'stock_in', 10)
  await rejects(() => voidIt(ADMIN, r), /already used/)
  const s = await item(1)
  const sr = await move(s, 'stock_in', 1, ['SN1'])
  await rejects(() => voidIt(ADMIN, sr), /serial numbers/)
  const o = await move(used, 'stock_out', -1)
  await rejects(() => voidIt(ADMIN, o), /Only received stock/)
})
await t('a new row cannot arrive already cancelled', async () => {
  const x = await item(5)
  eq((await one(`insert into public.inventory_movements (tenant_id, item_id, movement_type, quantity_change, voided_at) values ($1, $2, 'stock_in', 5, now()) returning voided_at v`, [ID.tenant, x])).v, null)
})
summary()
