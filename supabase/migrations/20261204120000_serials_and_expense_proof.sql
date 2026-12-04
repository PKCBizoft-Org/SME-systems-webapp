-- PKC requests 2026-12-04
-- 1. Serial numbers for routers/ONUs and network switches.
--    * Two new inventory categories: router_onu and network_switch. Items in them
--      are serial-tracked: receiving stock needs one scanned serial per unit.
--    * inventory_serials: one row per unit (in_stock / deployed / damaged /
--      removed / returned), written only by triggers and set_modem_serial().
--    * inventory_movements.serials: the serials a movement covers. stock_in adds
--      them; damaged / stock_out (optional) take them out of stock.
--    * set_modem_serial() (technician at installation) marks that unit deployed
--      to the client; the client's previous unit, if any, becomes "returned".
-- 2. Expenses: "Others" as a paid-from choice (with a typed note, e.g. Atome,
--    credit card) and a proof photo in the private expense-proofs bucket.

-- ---- 1. categories ---------------------------------------------------------
alter table public.inventory_items drop constraint if exists inventory_items_category_check;
alter table public.inventory_items add constraint inventory_items_category_check
  check (category = any (array['cable','connector','network_device','router_onu','network_switch','tool','accessory','other']));

-- Move PKC's existing devices into the new categories (names they already use).
update public.inventory_items set category = 'router_onu'
where category = 'network_device' and (name ~* '\m(onu|router|modem)\M' or name ~* 'omada');
update public.inventory_items set category = 'network_switch'
where category = 'network_device' and (name ~* '\mswitch\M' or name ~* '\d+-port');

create or replace function public.inventory_is_serial_category(p_category text)
returns boolean language sql immutable as $$
  select p_category in ('router_onu', 'network_switch')
$$;

-- ---- 1. serial rows ----------------------------------------------------------
alter table public.inventory_movements add column if not exists serials text[];

create table if not exists public.inventory_serials (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  item_id uuid not null references public.inventory_items(id) on delete restrict,
  serial text not null check (char_length(serial) between 3 and 64),
  status text not null default 'in_stock' check (status in ('in_stock','deployed','damaged','removed','returned')),
  client_id uuid references public.clients(id) on delete set null,
  received_movement_id uuid references public.inventory_movements(id) on delete set null,
  last_movement_id uuid references public.inventory_movements(id) on delete set null,
  received_at timestamptz not null default now(),
  deployed_at timestamptz,
  deployed_by uuid,
  updated_at timestamptz not null default now(),
  unique (tenant_id, serial)
);
create index if not exists inventory_serials_item_idx on public.inventory_serials (item_id, status);
create index if not exists inventory_serials_client_idx on public.inventory_serials (client_id);

alter table public.inventory_serials enable row level security;
drop policy if exists inventory_serials_select on public.inventory_serials;
create policy inventory_serials_select on public.inventory_serials for select to authenticated
  using (exists (
    select 1 from public.tenant_users tu
    where tu.user_id = auth.uid() and tu.tenant_id = inventory_serials.tenant_id
      and tu.role in ('admin', 'inventory', 'accounting', 'technician')
  ));
-- No insert/update/delete policies: only the triggers and set_modem_serial() write.
revoke insert, update, delete on public.inventory_serials from anon, authenticated;

-- Clean serials the same way set_modem_serial() does.
create or replace function public.inventory_clean_serials(p text[])
returns text[] language sql immutable as $$
  select coalesce(array_agg(s order by ord), '{}')
  from (
    select upper(regexp_replace(btrim(x), '\s+', '', 'g')) as s, ord
    from unnest(coalesce(p, '{}')) with ordinality as t(x, ord)
  ) c
  where s <> ''
$$;

create or replace function public.inventory_movements_serials_before()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  v_category text;
  v_tracked boolean;
  v_count int;
  v_bad text;
begin
  select category into v_category from public.inventory_items where id = NEW.item_id;
  v_tracked := public.inventory_is_serial_category(v_category);
  NEW.serials := nullif(public.inventory_clean_serials(NEW.serials), '{}');
  v_count := coalesce(array_length(NEW.serials, 1), 0);

  if not v_tracked then
    if v_count > 0 then raise exception 'Serial numbers are only kept for routers/ONUs and network switches.'; end if;
    return NEW;
  end if;

  if v_count > 0 and v_count <> (select count(distinct s) from unnest(NEW.serials) s) then
    raise exception 'The same serial number was entered twice.';
  end if;
  select s into v_bad from unnest(NEW.serials) s where s !~ '^[A-Z0-9][A-Z0-9._:/-]*$' or char_length(s) < 3 limit 1;
  if v_bad is not null then raise exception 'Serial "%" has characters that are not allowed.', v_bad; end if;

  if NEW.movement_type = 'stock_in' then
    if v_count = 0 then
      raise exception 'Routers/ONUs and switches are received by scanning each serial number.';
    end if;
    if NEW.quantity_change <> v_count then
      raise exception 'Received % but scanned % serial numbers. Scan one per unit.', trim_scale(NEW.quantity_change), v_count;
    end if;
    select s into v_bad from unnest(NEW.serials) s
    where exists (select 1 from public.inventory_serials x where x.tenant_id = NEW.tenant_id and x.serial = s)
    limit 1;
    if v_bad is not null then raise exception 'Serial % is already in the system.', v_bad; end if;
  elsif v_count > 0 then
    if NEW.movement_type not in ('damaged', 'stock_out') then
      raise exception 'Serial numbers can only be picked when receiving, writing off damaged units or removing stock.';
    end if;
    if -NEW.quantity_change <> v_count then
      raise exception 'Quantity % does not match the % serial numbers picked.', trim_scale(-NEW.quantity_change), v_count;
    end if;
    select s into v_bad from unnest(NEW.serials) s
    where not exists (select 1 from public.inventory_serials x
                      where x.tenant_id = NEW.tenant_id and x.item_id = NEW.item_id and x.serial = s and x.status = 'in_stock')
    limit 1;
    if v_bad is not null then raise exception 'Serial % is not in stock for this item.', v_bad; end if;
  end if;
  return NEW;
end;
$$;
revoke execute on function public.inventory_movements_serials_before() from public, anon, authenticated;

-- Runs after inventory_movements_before_insert_trg (alphabetical), so tenant_id is set.
drop trigger if exists inventory_movements_serials_trg on public.inventory_movements;
create trigger inventory_movements_serials_trg
  before insert on public.inventory_movements
  for each row execute function public.inventory_movements_serials_before();

create or replace function public.inventory_movements_serials_after()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if NEW.serials is null then return NEW; end if;
  if NEW.movement_type = 'stock_in' then
    insert into public.inventory_serials (tenant_id, item_id, serial, received_movement_id, last_movement_id)
    select NEW.tenant_id, NEW.item_id, s, NEW.id, NEW.id from unnest(NEW.serials) s;
  else
    update public.inventory_serials
    set status = case when NEW.movement_type = 'damaged' then 'damaged' else 'removed' end,
        last_movement_id = NEW.id, updated_at = now()
    where tenant_id = NEW.tenant_id and item_id = NEW.item_id and serial = any (NEW.serials);
  end if;
  return NEW;
end;
$$;
revoke execute on function public.inventory_movements_serials_after() from public, anon, authenticated;

drop trigger if exists inventory_movements_serials_after_trg on public.inventory_movements;
create trigger inventory_movements_serials_after_trg
  after insert on public.inventory_movements
  for each row execute function public.inventory_movements_serials_after();

-- ---- 1. installation: the saved modem serial marks the unit deployed ----------
create or replace function public.set_modem_serial(p_client_id uuid, p_serial text)
returns text
language plpgsql
security definer
set search_path = public
as $fn$
declare
  v_uid uuid := auth.uid();
  v_client public.clients%rowtype;
  v_serial text := upper(regexp_replace(btrim(coalesce(p_serial, '')), '\s+', '', 'g'));
  v_email text;
  v_unit public.inventory_serials%rowtype;
begin
  if v_uid is null then
    raise exception 'You must be signed in.';
  end if;

  select * into v_client from public.clients where id = p_client_id;
  if not found then
    raise exception 'That customer could not be found.';
  end if;

  if not (
    public.user_is_global_admin()
    or exists (
      select 1 from public.tenant_users tu
      where tu.user_id = v_uid
        and tu.tenant_id = v_client.tenant_id
        and tu.role in ('technician', 'admin', 'accounting')
    )
  ) then
    raise exception 'Only PKC BIZOFT staff can set a modem serial number.';
  end if;

  if char_length(v_serial) < 4 or char_length(v_serial) > 64 then
    raise exception 'A modem serial number has 4 to 64 characters.';
  end if;
  if v_serial !~ '^[A-Z0-9][A-Z0-9._:/-]*$' then
    raise exception 'Use only letters, numbers and . _ : / - in the serial number.';
  end if;

  if exists (
    select 1 from public.clients c
    where c.tenant_id = v_client.tenant_id and c.modem_serial = v_serial and c.id <> v_client.id
  ) then
    raise exception 'That serial number is already registered to another account. Check the label and try again.';
  end if;

  -- A unit from inventory must still be in stock (or already on this client).
  select * into v_unit from public.inventory_serials
  where tenant_id = v_client.tenant_id and serial = v_serial;
  if found and v_unit.status <> 'in_stock' and v_unit.client_id is distinct from v_client.id then
    raise exception 'Serial % is marked % in inventory, not in stock.', v_serial, replace(v_unit.status, '_', ' ');
  end if;

  perform set_config('app.bypass_client_guard', 'on', true);
  update public.clients
  set modem_serial = v_serial, modem_serial_at = now(), modem_serial_by = v_uid
  where id = v_client.id;
  perform set_config('app.bypass_client_guard', 'off', true);

  -- The unit that was on this client before (a replacement) comes back.
  update public.inventory_serials
  set status = 'returned', updated_at = now()
  where tenant_id = v_client.tenant_id and client_id = v_client.id and status = 'deployed' and serial <> v_serial;

  if v_unit.id is not null then
    update public.inventory_serials
    set status = 'deployed', client_id = v_client.id, deployed_at = now(), deployed_by = v_uid, updated_at = now()
    where id = v_unit.id;
  end if;

  select email into v_email from auth.users where id = v_uid;
  insert into public.audit_log (tenant_id, client_id, changed_by_email, field_name, old_value, new_value)
  values (v_client.tenant_id, v_client.id, coalesce(v_email, 'Unknown'), 'modem_serial',
          coalesce(v_client.modem_serial, ''), v_serial);

  return v_serial;
end;
$fn$;

-- ---- 2. expenses ---------------------------------------------------------------
alter table public.expenses add column if not exists paid_from_note text check (paid_from_note is null or char_length(paid_from_note) <= 60);
alter table public.expenses add column if not exists proof_path text;
alter table public.expenses drop constraint if exists expenses_paid_from_check;
alter table public.expenses add constraint expenses_paid_from_check
  check (paid_from = any (array['Cash','GCash','Bank','Others']));

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('expense-proofs', 'expense-proofs', false, 8388608, array['image/jpeg','image/png','image/webp'])
on conflict (id) do nothing;

drop policy if exists expense_proofs_insert on storage.objects;
create policy expense_proofs_insert on storage.objects for insert to authenticated
  with check (
    bucket_id = 'expense-proofs'
    and (storage.foldername(name))[1] ~ '^[0-9a-f-]{36}$'
    and public.actor_is_payment_staff(auth.uid(), ((storage.foldername(name))[1])::uuid)
  );
drop policy if exists expense_proofs_select on storage.objects;
create policy expense_proofs_select on storage.objects for select to authenticated
  using (
    bucket_id = 'expense-proofs'
    and (storage.foldername(name))[1] ~ '^[0-9a-f-]{36}$'
    and public.actor_is_payment_staff(auth.uid(), ((storage.foldername(name))[1])::uuid)
  );

drop function if exists public.add_expense(uuid, date, text, text, numeric, text);
create or replace function public.add_expense(
  p_tenant uuid, p_date date, p_category text, p_description text, p_amount numeric, p_paid_from text,
  p_paid_from_note text default null, p_proof_path text default null
)
returns uuid language plpgsql security definer set search_path = public as $function$
declare
  v_id uuid;
  v_note text := nullif(btrim(coalesce(p_paid_from_note, '')), '');
begin
  if not public.actor_is_payment_staff(auth.uid(), p_tenant) then
    raise exception 'Only accounting or admin staff can record expenses.';
  end if;
  if p_date is null or p_date > public.today_ph() then raise exception 'The date can''t be in the future.'; end if;
  if p_date < public.today_ph() - 366 then raise exception 'The date is more than a year ago.'; end if;
  if p_amount is null or p_amount <= 0 then raise exception 'Enter an amount above 0.'; end if;
  if round(p_amount, 2) <> p_amount then raise exception 'Use at most 2 decimal places.'; end if;
  if p_paid_from = 'Others' and v_note is null then
    raise exception 'Type what it was paid with (e.g. Atome, credit card).';
  end if;
  if p_paid_from <> 'Others' then v_note := null; end if;
  if p_proof_path is not null and (
    split_part(p_proof_path, '/', 1) <> p_tenant::text
    or not exists (select 1 from storage.objects o where o.bucket_id = 'expense-proofs' and o.name = p_proof_path)
  ) then
    raise exception 'The proof photo was not uploaded. Try again.';
  end if;
  insert into public.expenses (tenant_id, expense_date, category, description, amount, paid_from, paid_from_note, proof_path, created_by)
  values (p_tenant, p_date, p_category, btrim(coalesce(p_description, '')), p_amount, p_paid_from, v_note, p_proof_path, auth.uid())
  returning id into v_id;
  return v_id;
end;
$function$;
revoke execute on function public.add_expense(uuid, date, text, text, numeric, text, text, text) from public, anon;
grant execute on function public.add_expense(uuid, date, text, text, numeric, text, text, text) to authenticated;
