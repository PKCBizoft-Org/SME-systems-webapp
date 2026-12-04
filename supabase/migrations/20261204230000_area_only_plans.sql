-- PKC 2026-12-04: a plan can be limited to one barangay (and some puroks).
-- First use: P500 / 20 Mbps only for Tagnanan, Mabini, Davao de Oro, Purok 11-15.
alter table public.internet_plans add column if not exists only_barangay_code text;
alter table public.internet_plans add column if not exists only_puroks integer[];

-- Purok number from free text: "Purok 11 - Caimito" -> 11, "P-12" -> 12, "Purok Sunflower" -> null.
create or replace function public.purok_number(p text)
returns integer language sql immutable as $$
  select nullif(substring(coalesce(p, '') from '(\d+)'), '')::integer
$$;

-- Can this user see / ask for this plan? Plans without a limit are for everyone.
create or replace function public.plan_open_to_user(p_plan public.internet_plans, p_user uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select p_plan.only_barangay_code is null
      or exists (
        select 1 from public.user_profiles up
        where up.user_id = p_user
          and up.barangay_code = p_plan.only_barangay_code
          and (p_plan.only_puroks is null or public.purok_number(up.purok) = any (p_plan.only_puroks))
      )
$$;
revoke execute on function public.plan_open_to_user(public.internet_plans, uuid) from public, anon, authenticated;

create or replace function public.list_plans()
returns table(plan_name text, price numeric, speed text)
language sql stable security definer set search_path to 'public' as $function$
  select distinct ip.plan_name, ip.price, ip.speed
  from public.internet_plans ip
  join public.clients c on c.tenant_id = ip.tenant_id
  where c.user_id = auth.uid() and ip.active = true
    and public.plan_open_to_user(ip, auth.uid())
  order by ip.price, ip.plan_name;
$function$;

-- Customers' plan requests (change or new application) must be for a plan open to them.
create or replace function public.service_requests_plan_area_check()
returns trigger language plpgsql security definer set search_path = public as $$
declare v_tenant uuid; v_customer uuid; v_plan public.internet_plans%rowtype;
begin
  if NEW.requested_plan is null then return NEW; end if;
  -- The customer's own address decides, whoever files the request.
  select tenant_id, user_id into v_tenant, v_customer from public.clients where id = NEW.client_id;
  if v_customer is null then return NEW; end if;
  select * into v_plan from public.internet_plans
  where tenant_id = v_tenant and plan_name = btrim(NEW.requested_plan) and only_barangay_code is not null
  limit 1;
  if found and not public.plan_open_to_user(v_plan, v_customer) then
    raise exception 'That plan is only available in some areas. Choose another plan.';
  end if;
  return NEW;
end;
$$;
revoke execute on function public.service_requests_plan_area_check() from public, anon, authenticated;
drop trigger if exists service_requests_plan_area_check_trg on public.service_requests;
create trigger service_requests_plan_area_check_trg before insert on public.service_requests
  for each row execute function public.service_requests_plan_area_check();

insert into public.internet_plans (tenant_id, plan_name, price, speed, active, only_barangay_code, only_puroks)
select t.id, 'G1_P500', 500, '20 Mbps', true, '1108203011', array[11,12,13,14,15]
from public.tenants t
where t.name = 'PKC NetLink'
  and not exists (select 1 from public.internet_plans ip where ip.tenant_id = t.id and ip.plan_name = 'G1_P500');
