-- New customers could not submit their plan application (2026-12-24): "You can only change your
-- contact and location details."
--
-- sync_pending_install_plan runs with the customer's own login. Since 20261222083000 it also wrote
-- the plan onto the customer record, which guard_technician_client_update refuses, so the whole
-- application failed. A pending line that staff already put on a router is refused the same way by
-- router_plan_change_guard.
--
-- The plan now goes on the pending service line only. clients.plan_name stays empty until the
-- installation is finished (installation_job_done fills it from the application), because the app
-- and submit_plan_purchase_v2 read it as "the plan you already have": filling it early hides "your
-- application is waiting for Accounting" and stops a customer whose application was rejected or
-- withdrawn from applying for the same plan again. Staff still see "Applied for <plan>" on the
-- customer page.
create or replace function public.sync_pending_install_plan()
returns trigger language plpgsql security definer set search_path to '' as $function$
declare
  req public.service_requests;
  plan uuid;
  matches integer;
  line_id uuid;
  client_tenant uuid;
  guard_setting text := coalesce(current_setting('app.bypass_client_guard', true), '');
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
  -- The plan was checked above, so the guards against hand edits step aside for this one update.
  perform set_config('app.bypass_client_guard', 'on', true);
  update public.client_services set plan_id=plan, updated_at=now()
  where id=line_id and plan_id is distinct from plan;
  perform set_config('app.bypass_client_guard', guard_setting, true);
  return new;
end $function$;
revoke all on function public.sync_pending_install_plan() from public, anon, authenticated;
