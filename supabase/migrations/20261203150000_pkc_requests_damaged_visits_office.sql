-- PKC requests 2026-12-03:
--   1. Damaged items are deducted from stock (new movement type 'damaged'; technicians
--      can hand back a damaged item, which is logged as returned then written off).
--   2. Removing (archiving) or restoring an item is admin-only.
--   3. Office staff (admin, accounting, inventory) time in/out on the web, only from
--      the office network and near the office.
--   4. Collectors tag a visit: "visited, no payment" / "visited, no answer".

-- 1. Damaged ------------------------------------------------------------------
alter table public.inventory_movements drop constraint if exists inventory_movements_movement_type_check;
alter table public.inventory_movements add constraint inventory_movements_movement_type_check
  check (movement_type = any (array['stock_in', 'installation_use', 'return', 'stock_out', 'adjustment', 'damaged']));

create or replace function public.inventory_movements_before_insert()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_tenant uuid;
  v_active boolean;
  v_on_hand numeric;
  v_client_tenant uuid;
  v_taken numeric;
  v_job_tenant uuid;
  v_job_tech uuid;
  v_job_status text;
  v_job_client uuid;
begin
  select i.tenant_id, i.is_active, i.quantity_on_hand into v_tenant, v_active, v_on_hand
  from public.inventory_items i where i.id = NEW.item_id for update;
  if v_tenant is null then raise exception 'Inventory item not found.'; end if;

  NEW.tenant_id := v_tenant;
  NEW.created_by := coalesce(auth.uid(), NEW.created_by);
  NEW.created_at := now();
  select u.email into NEW.created_by_email from auth.users u where u.id = NEW.created_by;
  select p.full_name into NEW.created_by_name from public.user_profiles p where p.user_id = NEW.created_by;

  if NEW.repair_id is not null and NEW.backbone_job_id is not null then
    raise exception 'A movement belongs to one job only.';
  end if;
  if NEW.repair_id is not null then
    select r.client_id, r.technician_user_id, r.status into v_job_client, v_job_tech, v_job_status
    from public.repair_records r where r.id = NEW.repair_id;
    if v_job_client is null then raise exception 'That job could not be found.'; end if;
    NEW.client_id := v_job_client;
  end if;
  if NEW.backbone_job_id is not null then
    select b.tenant_id, b.technician_user_id, b.status into v_job_tenant, v_job_tech, v_job_status
    from public.backbone_jobs b where b.id = NEW.backbone_job_id;
    if v_job_tenant is distinct from v_tenant then raise exception 'That backbone job belongs to another company.'; end if;
    NEW.client_id := null;
  end if;

  if not v_active then raise exception 'This item is archived. Reactivate it before recording stock.'; end if;
  if NEW.movement_type in ('stock_in','return') and NEW.quantity_change <= 0 then
    raise exception '% must add stock (positive quantity).', NEW.movement_type;
  end if;
  if NEW.movement_type in ('installation_use','stock_out','damaged') and NEW.quantity_change >= 0 then
    raise exception '% must remove stock (negative quantity).', NEW.movement_type;
  end if;
  if NEW.movement_type = 'damaged' and nullif(btrim(coalesce(NEW.notes, '')), '') is null then
    raise exception 'Say what is damaged and how (notes).';
  end if;
  if NEW.movement_type = 'installation_use' and NEW.client_id is null and NEW.backbone_job_id is null then
    raise exception 'Select the client installation these materials were used on.';
  end if;
  if NEW.client_id is not null then
    select c.tenant_id into v_client_tenant from public.clients c where c.id = NEW.client_id;
    if v_client_tenant is distinct from v_tenant then raise exception 'That client does not belong to this tenant.'; end if;
  end if;

  if auth.uid() is not null and not public.inventory_has_access(v_tenant) then
    -- A technician's damaged item comes only through inventory_return_damaged().
    if NEW.movement_type = 'damaged' and current_setting('pkc.damaged_return', true) = 'on' then
      null;
    elsif NEW.movement_type not in ('installation_use','return') then
      raise exception 'Technicians can only take materials for a job or return unused ones.';
    end if;

    if NEW.repair_id is not null or NEW.backbone_job_id is not null then
      if v_job_tech is distinct from auth.uid() and not exists (
        select 1 from public.repair_job_crew cr
        where NEW.repair_id is not null and cr.repair_id = NEW.repair_id and cr.user_id = auth.uid() and cr.status = 'accepted'
      ) then
        raise exception 'You can only take materials for your own jobs.';
      end if;
      if NEW.movement_type = 'installation_use'
         and lower(coalesce(v_job_status, '')) ~ '(complete|resolved|done|fixed|cancel)' then
        raise exception 'This job is already closed.';
      end if;
      if NEW.movement_type = 'return' then
        select coalesce(sum(-m.quantity_change), 0) into v_taken
        from public.inventory_movements m
        where m.item_id = NEW.item_id and m.movement_type in ('installation_use','return')
          and ((NEW.repair_id is not null and m.repair_id = NEW.repair_id)
            or (NEW.backbone_job_id is not null and m.backbone_job_id = NEW.backbone_job_id));
        if NEW.quantity_change > v_taken then
          raise exception 'You can only return up to % that was taken for this job.', v_taken;
        end if;
      end if;
    elsif NEW.movement_type = 'return' then
      if NEW.client_id is null then raise exception 'Select the client job these materials are being returned from.'; end if;
      select coalesce(sum(-m.quantity_change), 0) into v_taken
      from public.inventory_movements m
      where m.item_id = NEW.item_id and m.client_id = NEW.client_id and m.created_by = NEW.created_by
        and m.movement_type in ('installation_use','return');
      if NEW.quantity_change > v_taken then
        raise exception 'You can only return up to % that you took for this client.', v_taken;
      end if;
    end if;
  end if;

  if v_on_hand + NEW.quantity_change < 0 then
    raise exception 'Insufficient stock: % on hand, cannot remove %.', v_on_hand, abs(NEW.quantity_change);
  end if;
  return NEW;
end;
$$;

-- A technician brings back an item that is broken: it is returned from the job (so the
-- job's "out" count is right) and written off as damaged in the same step, so the store
-- count does not go up.
create or replace function public.inventory_return_damaged(
  p_item uuid,
  p_qty numeric,
  p_note text,
  p_client uuid default null,
  p_repair uuid default null,
  p_backbone uuid default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_note text := nullif(btrim(coalesce(p_note, '')), '');
  v_tenant uuid;
begin
  if auth.uid() is null then raise exception 'You must be signed in.'; end if;
  if p_qty is null or p_qty <= 0 then raise exception 'Enter how many are damaged.'; end if;
  if v_note is null then raise exception 'Say what is damaged and how.'; end if;
  select tenant_id into v_tenant from public.inventory_items where id = p_item;
  if v_tenant is null then raise exception 'Inventory item not found.'; end if;
  if not (public.inventory_has_access(v_tenant) or public.inventory_is_technician(v_tenant)) then
    raise exception 'You do not have access to this inventory.';
  end if;

  insert into public.inventory_movements (tenant_id, item_id, movement_type, quantity_change, client_id, repair_id, backbone_job_id, notes)
  values (v_tenant, p_item, 'return', p_qty, p_client, p_repair, p_backbone, 'Returned damaged: ' || v_note);

  perform set_config('pkc.damaged_return', 'on', true);
  insert into public.inventory_movements (tenant_id, item_id, movement_type, quantity_change, client_id, repair_id, backbone_job_id, notes)
  values (v_tenant, p_item, 'damaged', -p_qty, p_client, p_repair, p_backbone, 'Returned from the job damaged: ' || v_note);
  perform set_config('pkc.damaged_return', 'off', true);

  return jsonb_build_object('ok', true, 'qty', p_qty);
end;
$$;
revoke execute on function public.inventory_return_damaged(uuid, numeric, text, uuid, uuid, uuid) from public, anon;
grant execute on function public.inventory_return_damaged(uuid, numeric, text, uuid, uuid, uuid) to authenticated;

-- 2. Remove / restore item: admin only -----------------------------------------
create or replace function public.inventory_items_archive_guard()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if NEW.is_active is distinct from OLD.is_active and auth.uid() is not null and not exists (
    select 1 from public.tenant_users tu
    where tu.user_id = auth.uid() and tu.tenant_id = OLD.tenant_id and tu.role = 'admin'
  ) then
    raise exception 'Only an admin can remove or restore an item.';
  end if;
  return NEW;
end;
$$;
drop trigger if exists inventory_items_archive_guard_trg on public.inventory_items;
create trigger inventory_items_archive_guard_trg
  before update of is_active on public.inventory_items
  for each row execute function public.inventory_items_archive_guard();

-- 3. Office staff time in/out on the web ---------------------------------------
alter table public.tenants add column if not exists office_ips text[] not null default '{}';
alter table public.attendance_logs drop constraint if exists attendance_logs_method_check;
alter table public.attendance_logs add constraint attendance_logs_method_check
  check (method in ('qr', 'field', 'office_pc'));
alter table public.attendance_logs add column if not exists ip text;

-- Called only by the web server, after it has checked the sign-in and that the request
-- comes from one of the office's saved internet addresses.
create or replace function public.attendance_punch_office(
  p_user uuid,
  p_kind text,
  p_lat double precision,
  p_lng double precision,
  p_accuracy double precision,
  p_ip text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_tenant uuid;
  t public.tenants%rowtype;
  v_day date := (now() at time zone 'Asia/Manila')::date;
  v_last text;
  v_dist double precision;
  v_id uuid;
begin
  select tu.tenant_id into v_tenant from public.tenant_users tu
  where tu.user_id = p_user and tu.role in ('admin', 'accounting', 'inventory')
  order by case tu.role when 'admin' then 0 else 1 end limit 1;
  if v_tenant is null then raise exception 'Time in on the web is for office staff.'; end if;
  if p_kind not in ('in', 'out') then raise exception 'Choose time in or time out.'; end if;
  if p_lat is null or p_lng is null or abs(p_lat) > 90 or abs(p_lng) > 180 then
    raise exception 'Allow location in the browser to time in or out.';
  end if;

  select * into t from public.tenants where id = v_tenant;
  if t.office_lat is null or t.office_lng is null then
    raise exception 'The office location is not set yet. Ask your admin to set it in HR > Attendance.';
  end if;
  if p_ip is null or not (p_ip = any (t.office_ips)) then
    raise exception 'Time in only works on the office internet. Connect to the office Wi-Fi, or ask your admin to save this network.';
  end if;
  v_dist := public.geo_distance_m(p_lat, p_lng, t.office_lat, t.office_lng);
  -- Computers find their place from Wi-Fi, which is rougher than a phone's GPS.
  if v_dist > greatest(t.office_radius_m, 150) then
    raise exception 'This computer reports being about % m from the office. Time in only works at the office.', round(v_dist);
  end if;

  select kind into v_last from public.attendance_logs
  where user_id = p_user and work_day = v_day order by at desc limit 1;
  if p_kind = 'in' and v_last = 'in' then raise exception 'You already timed in. Time out first.'; end if;
  if p_kind = 'out' and coalesce(v_last, 'out') = 'out' then raise exception 'You have not timed in today.'; end if;

  insert into public.attendance_logs (tenant_id, user_id, kind, method, at, work_day, latitude, longitude, accuracy_m, distance_m, ip)
  values (v_tenant, p_user, p_kind, 'office_pc', clock_timestamp(), v_day, p_lat, p_lng, p_accuracy, v_dist, p_ip)
  returning id into v_id;

  return jsonb_build_object(
    'id', v_id,
    'kind', p_kind,
    'at', now(),
    'late', p_kind = 'in' and v_last is null and (now() at time zone 'Asia/Manila')::time > t.work_start
  );
end;
$$;
revoke execute on function public.attendance_punch_office(uuid, text, double precision, double precision, double precision, text) from public, anon, authenticated;
grant execute on function public.attendance_punch_office(uuid, text, double precision, double precision, double precision, text) to service_role;

-- 4. Collector visits --------------------------------------------------------------
create table if not exists public.collection_visits (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  client_id uuid not null references public.clients(id) on delete cascade,
  billing_id uuid references public.billing(id) on delete set null,
  collector_id uuid not null references auth.users(id) on delete cascade,
  outcome text not null check (outcome in ('no_payment', 'no_answer')),
  note text,
  latitude double precision,
  longitude double precision,
  visited_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  client_ref text unique
);
create index if not exists collection_visits_client_idx on public.collection_visits (client_id, visited_at desc);
create index if not exists collection_visits_tenant_idx on public.collection_visits (tenant_id, visited_at desc);
alter table public.collection_visits enable row level security;
drop policy if exists collection_visits_read on public.collection_visits;
create policy collection_visits_read on public.collection_visits
  for select to authenticated
  using (collector_id = (select auth.uid()) or public.is_payment_staff(tenant_id));

create or replace function public.collector_log_visit(
  p_billing_id uuid,
  p_outcome text,
  p_note text default null,
  p_lat double precision default null,
  p_lng double precision default null,
  p_visited_at timestamptz default null,
  p_client_ref text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  b public.billing%rowtype;
  v_id uuid;
  v_at timestamptz := coalesce(p_visited_at, now());
begin
  if v_uid is null then raise exception 'You must be signed in.'; end if;
  if p_outcome not in ('no_payment', 'no_answer') then raise exception 'Choose what happened at the visit.'; end if;
  if p_client_ref is not null then
    select id into v_id from public.collection_visits where client_ref = p_client_ref and collector_id = v_uid;
    if v_id is not null then return jsonb_build_object('id', v_id, 'repeat', true); end if;
  end if;
  select * into b from public.billing where id = p_billing_id;
  if not found then raise exception 'That bill could not be found.'; end if;
  if not public.actor_is_collector(v_uid, b.tenant_id) then raise exception 'Only collectors can log visits.'; end if;
  -- A visit saved offline may arrive later, but never from the future or long ago.
  if v_at > now() + interval '5 minutes' or v_at < now() - interval '7 days' then v_at := now(); end if;

  insert into public.collection_visits (tenant_id, client_id, billing_id, collector_id, outcome, note, latitude, longitude, visited_at, client_ref)
  values (b.tenant_id, b.client_id, b.id, v_uid, p_outcome, nullif(left(btrim(coalesce(p_note, '')), 300), ''), p_lat, p_lng, v_at, p_client_ref)
  returning id into v_id;
  return jsonb_build_object('id', v_id);
end;
$$;
revoke execute on function public.collector_log_visit(uuid, text, text, double precision, double precision, timestamptz, text) from public, anon;
grant execute on function public.collector_log_visit(uuid, text, text, double precision, double precision, timestamptz, text) to authenticated;

-- The unpaid list shows the last visit, so the next collector knows.
drop function if exists public.collector_open_bills(text, integer);
create function public.collector_open_bills(p_search text default null, p_limit integer default 300)
returns table(
  billing_id uuid, bill_id text, client_id uuid, customer_name text, account_id text, area text, address text,
  mobile_number text, balance numeric, pending numeric, due_date date, days_overdue integer, stage text,
  last_visit_outcome text, last_visit_at timestamptz
)
language sql
stable
security definer
set search_path = public
as $$
  select bb.id, bb.bill_id, c.id, c.customer_name, c.account_id, c.area, c.address, c.mobile_number,
         bb.balance, coalesce(bb.pending_review, 0), bb.due_date, coalesce(bb.days_overdue, 0)::integer, bb.stage,
         v.outcome, v.visited_at
  from public.billing_balances bb
  join public.clients c on c.id = bb.client_id
  left join lateral (
    select cv.outcome, cv.visited_at from public.collection_visits cv
    where cv.client_id = c.id and cv.visited_at > now() - interval '45 days'
    order by cv.visited_at desc limit 1
  ) v on true
  where public.actor_is_collector(auth.uid(), bb.tenant_id)
    and not coalesce(bb.closed, false)
    and bb.balance > 0
    and lower(coalesce(c.account_status, '')) <> 'terminated'
    and (
      nullif(btrim(coalesce(p_search, '')), '') is null
      or c.customer_name ilike '%' || btrim(p_search) || '%'
      or c.account_id ilike '%' || btrim(p_search) || '%'
      or c.area ilike '%' || btrim(p_search) || '%'
      or c.address ilike '%' || btrim(p_search) || '%'
      or c.mobile_number ilike '%' || btrim(p_search) || '%'
      or bb.bill_id ilike '%' || btrim(p_search) || '%'
    )
  order by coalesce(c.area, 'zzz'), c.customer_name, bb.due_date
  limit greatest(1, least(coalesce(p_limit, 300), 500));
$$;
revoke execute on function public.collector_open_bills(text, integer) from public, anon;
grant execute on function public.collector_open_bills(text, integer) to authenticated;
