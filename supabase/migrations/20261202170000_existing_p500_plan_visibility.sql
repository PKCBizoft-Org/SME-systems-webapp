-- Keep G1_P500 available to legacy clients who already have that plan.
-- It remains off sale and stays unavailable to new customers and plan changes.

update public.internet_plans
set price = 500,
    speed = '20 Mbps',
    active = false
where plan_name = 'G1_P500';

create or replace function public.list_plans()
returns table (plan_name text, price numeric, speed text)
language sql
stable
security definer
set search_path to 'public'
as $fn$
  select distinct ip.plan_name, ip.price, ip.speed
  from public.internet_plans ip
  join public.clients c on c.tenant_id = ip.tenant_id
  where c.user_id = auth.uid()
    and (
      ip.active = true
      or (ip.plan_name = 'G1_P500' and c.plan_name = 'G1_P500')
    )
  order by ip.price, ip.plan_name;
$fn$;

revoke all on function public.list_plans() from public, anon;
grant execute on function public.list_plans() to authenticated, service_role;

create or replace function public.plan_catalog()
returns table (plan_name text, price numeric, speed text)
language sql
stable
security definer
set search_path to 'public'
as $fn$
  select distinct ip.plan_name, ip.price, ip.speed
  from public.internet_plans ip
  where ip.tenant_id in (
      select c.tenant_id from public.clients c where c.user_id = auth.uid()
      union
      select tu.tenant_id from public.tenant_users tu where tu.user_id = auth.uid()
    )
    and (
      ip.active
      or (
        ip.plan_name = 'G1_P500'
        and exists (
          select 1
          from public.clients c
          where c.user_id = auth.uid()
            and c.tenant_id = ip.tenant_id
            and c.plan_name = 'G1_P500'
        )
      )
    )
  order by ip.price, ip.plan_name;
$fn$;

revoke all on function public.plan_catalog() from public, anon;
grant execute on function public.plan_catalog() to authenticated;
