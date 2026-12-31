-- Technicians and stockmen no longer read the business's bills, payments and history log (PKC's decision,
-- 2026-12-30: of the field staff, only collectors keep it). Admin, accounting, collector and inventory
-- read exactly what they read before. Someone with two roles keeps the wider one.
-- Customers still read their own bills and payments through their own policies.

create or replace function public.tenants_with_bill_access()
returns setof uuid
language sql stable security definer set search_path = public as $$
  select t.id from public.tenants t
  where auth.uid() is not null
    and public.user_has_tenant_access(t.id)
    and (public.user_is_global_admin() or exists (
      select 1 from public.tenant_users tu
      where tu.user_id = auth.uid() and tu.tenant_id = t.id
        and lower(tu.role) not in ('technician', 'stockman')));
$$;
revoke all on function public.tenants_with_bill_access() from public, anon;
grant execute on function public.tenants_with_bill_access() to authenticated, service_role;

drop policy if exists tenant_isolation_select on public.billing;
create policy tenant_isolation_select on public.billing for select to authenticated
  using (tenant_id in (select public.tenants_with_bill_access()));

drop policy if exists tenant_isolation_select on public.payments;
create policy tenant_isolation_select on public.payments for select to authenticated
  using (tenant_id in (select public.tenants_with_bill_access()));

drop policy if exists tenant_isolation_select on public.audit_log;
create policy tenant_isolation_select on public.audit_log for select to authenticated
  using (tenant_id in (select public.tenants_with_bill_access()));
