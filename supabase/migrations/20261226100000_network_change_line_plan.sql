-- PKC 2026-12-26: "Change plan" on the Network tab failed on an existing line (G1-P750 -> G1-P1000) with
-- "This line has no plan set yet...". The plan and router link were fine: the panel only queued a
-- router command, and the database (rightly) refuses a profile that is not the one mapped to the
-- line's SAVED plan. So the router could never be moved to a different plan from there.
--
-- Now network staff change the line's plan itself. Same effect as an approved plan change when its day
-- arrives (activate_due_scheduled_plan_changes): clients.plan_name changes, the line follows
-- (sync_client_service_from_client), and the router follows (router_queue_from_service queues the
-- change_profile for the new plan on the line's own uplink group). Billing: a bill that is already out
-- keeps the old price; the next bill uses the new price. Picking the line's current plan just re-sends
-- its profile to the router, as before.

create or replace function public.network_change_line_plan(p_service uuid, p_plan uuid)
returns text
language plpgsql
security definer
set search_path to 'public'
as $fn$
declare
  cs public.client_services%rowtype;
  v_plan public.internet_plans%rowtype;
  v_device text;
  v_now uuid;
  v_user uuid;
begin
  select * into cs from public.client_services where id = p_service for update;
  if not found then raise exception 'Line not found.'; end if;
  if auth.uid() is null or not public.has_permission(cs.tenant_id, 'network') then
    raise exception 'Only network staff can change a line''s plan here.';
  end if;
  if not public.tenant_has_feature(cs.tenant_id, 'router') then
    raise exception 'feature_not_in_plan' using hint = 'router';
  end if;

  select * into v_plan from public.internet_plans where id = p_plan and tenant_id = cs.tenant_id and active;
  if not found then raise exception 'That plan is not one of this business''s active plans.'; end if;

  -- Same plan: only re-send its profile to the router.
  if cs.plan_id is not distinct from p_plan then
    perform public.queue_router_command(p_service, 'change_profile');
    return 'reapplied';
  end if;

  if cs.device_id is null then raise exception 'Pick the router for this line first.'; end if;
  if nullif(btrim(cs.pppoe_name), '') is null then raise exception 'This line has no PPPoE name.'; end if;
  if cs.status <> 'active' or lower(coalesce(cs.installation_status, '')) <> 'installed' then
    raise exception 'The line must be installed and active to change its plan here.';
  end if;
  if exists (select 1 from public.device_commands dc where dc.client_service_id = cs.id and dc.status in ('pending', 'running')) then
    raise exception 'A command for this line is still running. Wait for it to finish.';
  end if;
  if not exists (select 1 from public.plan_profile_map m
                 where m.device_id = cs.device_id and m.plan_id = p_plan and m.group_code = cs.group_code) then
    select name into v_device from public.network_devices where id = cs.device_id;
    raise exception '% has no profile for plan % on %. Map it in Network settings first.',
      coalesce(v_device, 'This router'), v_plan.plan_name, cs.group_code;
  end if;

  perform set_config('app.bypass_client_guard', 'on', true);
  update public.clients set plan_name = v_plan.plan_name where id = cs.client_id;
  perform set_config('app.bypass_client_guard', 'off', true);

  -- The line sync swallows its own errors, so make sure it really moved (else roll everything back).
  select plan_id into v_now from public.client_services where id = p_service;
  if v_now is distinct from p_plan then
    raise exception 'The line did not take the new plan. Nothing was changed.';
  end if;
  if not exists (select 1 from public.device_commands dc where dc.client_service_id = cs.id
                 and dc.action = 'change_profile' and dc.status = 'pending') then
    raise exception 'The router command was not queued. Nothing was changed.';
  end if;

  -- A request the customer made for this same plan is now done.
  update public.service_requests set status = 'Completed', updated_at = now()
  where client_id = cs.client_id and request_type = 'plan_change' and requested_plan = v_plan.plan_name
    and lower(coalesce(status, '')) in ('awaiting approval', 'scheduled');

  select user_id into v_user from public.clients where id = cs.client_id;
  if v_user is not null then
    perform public.team_push(v_user, 'Your new plan is active',
      format('You are now on %s. Your next bill uses the new price. Thank you!', v_plan.plan_name));
  end if;
  return 'changed';
end;
$fn$;
revoke execute on function public.network_change_line_plan(uuid, uuid) from public, anon;
grant execute on function public.network_change_line_plan(uuid, uuid) to authenticated;
