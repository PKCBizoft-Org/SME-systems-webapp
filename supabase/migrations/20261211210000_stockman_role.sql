-- Stockman (PKC 2026-12-11): warehouse staff under Inventory. They see stock and record
-- receiving (with photo proof), releases, returns and damaged items. They cannot add or
-- edit items or kits, cannot run stock audits and cannot record adjustments: those stay
-- with admins and Inventory staff.

-- Reading stock and recording movements: admin, inventory, stockman.
create or replace function public.inventory_has_access(p_tenant uuid)
returns boolean language sql stable security definer set search_path to 'public' as $$
  select exists (select 1 from public.tenant_users tu where tu.user_id = auth.uid() and tu.tenant_id = p_tenant
                 and tu.role in ('admin', 'inventory', 'stockman'))
     and not public.tenant_is_locked(p_tenant);
$$;

-- Managing the catalog, kits and audits: admin and inventory only.
create or replace function public.inventory_can_manage(p_tenant uuid)
returns boolean language sql stable security definer set search_path to 'public' as $$
  select exists (select 1 from public.tenant_users tu where tu.user_id = auth.uid() and tu.tenant_id = p_tenant
                 and tu.role in ('admin', 'inventory'))
     and not public.tenant_is_locked(p_tenant);
$$;

-- Adjustments: only managers (the server and database jobs, with no signed-in user, are fine).
create or replace function public.inventory_adjustment_allowed(p_tenant uuid)
returns boolean language sql stable security definer set search_path to 'public' as $$
  select auth.uid() is null or public.inventory_can_manage(p_tenant);
$$;

create or replace function public.inventory_adjustment_guard()
returns trigger language plpgsql security definer set search_path to 'public' as $$
begin
  if new.movement_type = 'adjustment' and not public.inventory_adjustment_allowed(new.tenant_id) then
    raise exception 'Only admins and Inventory staff can record stock adjustments.';
  end if;
  return new;
end;
$$;

create or replace function public.permission_defaults(p_role text)
returns text[] language sql immutable set search_path to 'public' as $$
  select case lower(coalesce(p_role, ''))
    when 'admin' then public.permission_catalog()
    when 'accounting' then array['clients', 'accounting', 'ratings', 'analytics', 'tickets', 'audit', 'network']
    when 'inventory' then array['clients', 'inventory']
    when 'stockman' then array['inventory']
    when 'technician' then array['clients']
    else array[]::text[]
  end
$$;

do $$
declare
  fn record;
  src text;
  patched text;
begin
  if to_regclass('public.inventory_movements') is not null then
    drop trigger if exists inventory_adjustment_guard_trg on public.inventory_movements;
    create trigger inventory_adjustment_guard_trg before insert on public.inventory_movements
      for each row execute function public.inventory_adjustment_guard();
  end if;

  -- Catalog and kit writes, and audits, move to inventory_can_manage.
  if exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'inventory_items' and policyname = 'inventory_items_insert') then
    alter policy inventory_items_insert on public.inventory_items with check (public.inventory_can_manage(tenant_id));
  end if;
  if exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'inventory_items' and policyname = 'inventory_items_update') then
    alter policy inventory_items_update on public.inventory_items using (public.inventory_can_manage(tenant_id)) with check (public.inventory_can_manage(tenant_id));
  end if;
  if exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'inventory_kits' and policyname = 'inventory_kits_write') then
    alter policy inventory_kits_write on public.inventory_kits using (public.inventory_can_manage(tenant_id)) with check (public.inventory_can_manage(tenant_id));
  end if;
  if exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'inventory_kit_items' and policyname = 'inventory_kit_items_write') then
    alter policy inventory_kit_items_write on public.inventory_kit_items using (public.inventory_can_manage(tenant_id)) with check (public.inventory_can_manage(tenant_id));
  end if;
  if exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'inventory_audits' and policyname = 'inventory_audits_select') then
    alter policy inventory_audits_select on public.inventory_audits using (public.inventory_can_manage(tenant_id));
  end if;
  if exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'inventory_serials' and policyname = 'inventory_serials_select') then
    alter policy inventory_serials_select on public.inventory_serials using (exists (select 1 from public.tenant_users tu
      where tu.user_id = auth.uid() and tu.tenant_id = inventory_serials.tenant_id
        and tu.role = any (array['admin', 'inventory', 'stockman', 'accounting', 'technician'])));
  end if;
  if exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'backbone_jobs' and policyname = 'backbone_jobs_select') then
    alter policy backbone_jobs_select on public.backbone_jobs using (public.tenant_role_in(tenant_id, array['admin', 'technician', 'inventory', 'stockman']));
  end if;

  -- Small text patches to functions that list roles (each only if it exists here).
  for fn in
    select p.oid, p.proname from pg_proc p
     where p.pronamespace = 'public'::regnamespace
       and p.proname in ('audit_advance', 'audit_count', 'audit_detail', 'audit_set_reason',
                         'assign_employee_number', 'attendance_punch', 'list_role_permissions', 'set_role_permission')
  loop
    src := pg_get_functiondef(fn.oid);
    patched := src;
    if fn.proname like 'audit\_%' then
      patched := replace(patched, 'public.inventory_has_access(', 'public.inventory_can_manage(');
    elsif fn.proname = 'assign_employee_number' then
      patched := replace(patched, 'when ''inventory'' then ''INV''', 'when ''inventory'' then ''INV'' when ''stockman'' then ''STK''');
    elsif fn.proname = 'attendance_punch' then
      patched := replace(patched, '(''technician'', ''collector'', ''inventory'')', '(''technician'', ''collector'', ''inventory'', ''stockman'')');
    elsif fn.proname = 'list_role_permissions' then
      patched := replace(patched, 'array[''accounting'', ''inventory'', ''technician'']', 'array[''accounting'', ''inventory'', ''stockman'', ''technician'']');
    elsif fn.proname = 'set_role_permission' then
      patched := replace(patched, '(''accounting'', ''inventory'', ''technician'')', '(''accounting'', ''inventory'', ''stockman'', ''technician'')');
    end if;
    if patched <> src then
      execute patched;
    end if;
  end loop;
end;
$$;
