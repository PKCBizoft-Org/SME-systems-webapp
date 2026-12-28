-- Keep the selected installation plan visible to staff and on the pending line.
create or replace function public.sync_client_service_from_client()
returns trigger language plpgsql security definer set search_path to 'public' as $function$
begin
  begin
    update public.client_services cs set
      pppoe_name = nullif(btrim(new.pppoe_name), ''),
      plan_id = case
        when new.plan_name is distinct from old.plan_name then
          (select ip.id from public.internet_plans ip
           where ip.tenant_id = new.tenant_id and ip.plan_name = new.plan_name
           limit 1)
        else cs.plan_id
      end,
      status = case
        when lower(coalesce(new.installation_status, '')) = 'terminated' then 'terminated'
        when lower(coalesce(new.account_status, '')) = 'active' then 'active'
        when lower(coalesce(new.installation_status, '')) = 'installed' then 'suspended'
        else 'pending'
      end,
      installation_status = new.installation_status,
      updated_at = now()
    where cs.client_id = new.id;
  exception when others then
    null;
  end;
  return new;
end $function$;

create or replace function public.sync_pending_install_plan()
returns trigger language plpgsql security definer set search_path to '' as $function$
declare
  req public.service_requests;
  plan uuid;
  matches integer;
  line_id uuid;
  client_tenant uuid;
  total_lines integer;
begin
  if lower(coalesce(new.status,'')) <> 'pending' or new.service_request_id is null then return new; end if;
  select * into req from public.service_requests where id=new.service_request_id;
  if not found or req.request_type <> 'plan_change' or req.client_id is distinct from new.client_id then return new; end if;
  select tenant_id into client_tenant from public.clients
  where id=new.client_id and lower(coalesce(account_status,'')) <> 'active'
    and lower(coalesce(installation_status,'')) not in ('installed','completed','done');
  if not found then return new; end if;
  select count(*), (array_agg(id))[1] into matches,plan from public.internet_plans
  where tenant_id=client_tenant and active and plan_name=btrim(req.requested_plan);
  if matches <> 1 then raise exception 'Selected plan is unavailable or ambiguous.'; end if;
  if (select count(*) from public.client_services where client_id=new.client_id
      and tenant_id=client_tenant and lower(coalesce(installation_status,'pending')) in ('pending','for installation')) <> 1
  then raise exception 'Application needs exactly one pending service line.'; end if;
  select id into line_id from public.client_services where client_id=new.client_id
    and tenant_id=client_tenant and lower(coalesce(installation_status,'pending')) in ('pending','for installation');
  select count(*) into total_lines from public.client_services where client_id=new.client_id;
  -- The legacy customer detail field represents a single line. Keep it aligned
  -- for first installations without changing other lines on multi-line accounts.
  if total_lines = 1 then
    update public.clients set plan_name=btrim(req.requested_plan)
    where id=new.client_id and plan_name is distinct from btrim(req.requested_plan);
  end if;
  update public.client_services set plan_id=plan, updated_at=now()
  where id=line_id and plan_id is distinct from plan;
  return new;
end $function$;

create policy internet_plans_staff_select on public.internet_plans
for select to authenticated
using (public.has_permission(tenant_id,'clients') or public.has_permission(tenant_id,'network'));

create policy service_requests_staff_select on public.service_requests
for select to authenticated
using (exists (
  select 1 from public.clients c where c.id=service_requests.client_id
    and (public.has_permission(c.tenant_id,'clients') or public.has_permission(c.tenant_id,'accounting'))
));

