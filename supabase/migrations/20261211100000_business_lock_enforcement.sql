-- A locked business (tenant_is_locked) has its STAFF refused everywhere:
--   1. the shared RLS helper functions return false for a locked tenant's members,
--   2. a PostgREST pre-request hook refuses every API call of a locked staff user
--      (covers the SECURITY DEFINER RPCs that bypass RLS), except my_business_lock / my_business,
--   3. the web API routes check staff_locked_tenant() (see lib/serverSecurity.ts).
-- Platform admins are never locked. Customers (no tenant_users row) are never locked.
-- While a business is locked, and 3 days after it is unlocked, automatic disconnection flags and
-- terminations of its customers are held back (their payments wait for staff who cannot sign in).

create or replace function public.staff_locked_tenant() returns uuid
language sql stable security definer set search_path = public as $$
  select tu.tenant_id
  from public.tenant_users tu
  where auth.uid() is not null
    and tu.user_id = auth.uid()
    and not public.user_is_global_admin()
    and public.tenant_is_locked(tu.tenant_id)
  limit 1;
$$;

create or replace function public.tenant_automation_paused(p_tenant uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select public.tenant_is_locked(p_tenant)
      or coalesce((select t.automation_resume_at > now() from public.tenants t where t.id = p_tenant), false);
$$;

create or replace function public.my_business_lock()
returns table (locked boolean, warning boolean, lock_date date, amount_due numeric, business_name text,
               gcash_number text, gcash_qr_url text, bank_name text, bank_account_name text, bank_account_number text)
language plpgsql stable security definer set search_path = public as $$
declare
  v_tenant uuid;
begin
  if auth.uid() is null or public.user_is_global_admin() then
    return query select false, false, null::date, null::numeric, null::text, null::text, null::text, null::text, null::text, null::text;
    return;
  end if;
  select tu.tenant_id into v_tenant from public.tenant_users tu where tu.user_id = auth.uid()
  order by public.tenant_is_locked(tu.tenant_id) desc, tu.tenant_id limit 1;
  if v_tenant is null then
    return query select false, false, null::date, null::numeric, null::text, null::text, null::text, null::text, null::text, null::text;
    return;
  end if;
  return query
  select public.tenant_is_locked(v_tenant),
         exists (select 1 from public.business_bills b where b.tenant_id = v_tenant and b.status = 'unpaid'
                 and b.due_date < public.manila_today() and b.grace_until >= public.manila_today()),
         (select min(b.grace_until) + 1 from public.business_bills b where b.tenant_id = v_tenant and b.status = 'unpaid'),
         coalesce((select sum(b.amount - b.paid_amount) from public.business_bills b where b.tenant_id = v_tenant and b.status = 'unpaid'), 0),
         (select t.name from public.tenants t where t.id = v_tenant),
         s.gcash_number, s.gcash_qr_url, s.bank_name, s.bank_account_name, s.bank_account_number
  from (select 1) one
  left join public.platform_settings s on s.id = 1;
end;
$$;
revoke execute on function public.my_business_lock() from anon;

-- PostgREST runs this before every API request.
create or replace function public.business_lock_pre_request() returns void
language plpgsql stable security definer set search_path = public as $$
declare
  v_path text := coalesce(current_setting('request.path', true), '');
begin
  if v_path in ('/rpc/my_business_lock', '/rpc/my_business') then
    return;
  end if;
  if public.staff_locked_tenant() is not null then
    raise exception 'business_locked' using errcode = 'P0001', hint = 'pay_bizoft';
  end if;
end;
$$;
grant execute on function public.business_lock_pre_request() to anon, authenticated, service_role;

-- RLS helpers: same bodies as live (2026-12-10), plus "and not locked" on the member branch.
create or replace function public.user_has_tenant_access(target_tenant_id uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select public.user_is_global_admin()
      or (exists (select 1 from public.tenant_users tu where tu.user_id = auth.uid() and tu.tenant_id = target_tenant_id)
          and not public.tenant_is_locked(target_tenant_id));
$$;

create or replace function public.is_payment_staff(target_tenant_id uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select public.user_is_global_admin()
      or (exists (select 1 from public.tenant_users tu where tu.user_id = auth.uid() and tu.tenant_id = target_tenant_id
                  and tu.role in ('admin', 'accounting'))
          and not public.tenant_is_locked(target_tenant_id));
$$;

create or replace function public.is_tenant_admin(target_tenant_id uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select public.user_is_global_admin()
      or (exists (select 1 from public.tenant_users tu where tu.user_id = auth.uid() and tu.tenant_id = target_tenant_id
                  and lower(coalesce(tu.role, '')) = 'admin')
          and not public.tenant_is_locked(target_tenant_id));
$$;

create or replace function public.tenant_role_in(p_tenant uuid, p_roles text[]) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.tenant_users tu where tu.user_id = auth.uid() and tu.tenant_id = p_tenant
                 and lower(tu.role) = any (p_roles))
     and not public.tenant_is_locked(p_tenant);
$$;

create or replace function public.inventory_has_access(p_tenant uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.tenant_users tu where tu.user_id = auth.uid() and tu.tenant_id = p_tenant
                 and tu.role in ('admin', 'inventory'))
     and not public.tenant_is_locked(p_tenant);
$$;

create or replace function public.has_permission(p_tenant uuid, p_permission text) returns boolean
language plpgsql stable security definer set search_path = public as $$
declare
  v_uid uuid := auth.uid();
  v_role text;
  v_override boolean;
begin
  if v_uid is null or p_tenant is null then
    return false;
  end if;
  if not (p_permission = any (public.permission_catalog())) then
    return false;
  end if;
  if public.user_is_global_admin() then
    return true;
  end if;
  if public.tenant_is_locked(p_tenant) then
    return false;
  end if;

  for v_role in
    select lower(tu.role) from public.tenant_users tu where tu.user_id = v_uid and tu.tenant_id = p_tenant
  loop
    if v_role = 'admin' then
      return true;
    end if;
    select allowed into v_override from public.role_permissions rp
    where rp.tenant_id = p_tenant and rp.role = v_role and rp.permission = p_permission;
    if coalesce(v_override, p_permission = any (public.permission_defaults(v_role))) then
      return true;
    end if;
  end loop;

  return false;
end;
$$;

-- Hold back automatic disconnection flags and terminations (no signed-in user = the nightly job).
create or replace function public.business_hold_customer_automation() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null and new.tenant_id is not null and public.tenant_automation_paused(new.tenant_id) then
    if coalesce(new.disconnection_flag, false) and not coalesce(old.disconnection_flag, false) then
      new.disconnection_flag := old.disconnection_flag;
      new.disconnection_flagged_at := old.disconnection_flagged_at;
    end if;
    if lower(coalesce(new.installation_status, '')) = 'terminated'
       and lower(coalesce(old.installation_status, '')) <> 'terminated' then
      new.installation_status := old.installation_status;
    end if;
  end if;
  return new;
end;
$$;
drop trigger if exists aa_business_hold_customer_automation on public.clients;
create trigger aa_business_hold_customer_automation
  before update of disconnection_flag, installation_status on public.clients
  for each row execute function public.business_hold_customer_automation();

-- Turn the hook on (Supabase). In the test sandbox there is no authenticator role.
do $$
begin
  execute 'alter role authenticator set pgrst.db_pre_request = ''public.business_lock_pre_request''';
  notify pgrst, 'reload config';
exception when others then
  raise notice 'pre-request hook not set: %', sqlerrm;
end;
$$;

revoke execute on function public.tenant_automation_paused(uuid), public.business_hold_customer_automation() from public, anon, authenticated;
