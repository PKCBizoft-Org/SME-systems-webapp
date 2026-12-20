-- Forward migration: select the profile for the service's assigned group.
-- Review and test in staging before applying to production.
CREATE OR REPLACE FUNCTION public.queue_router_command(p_service uuid, p_action text)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
declare
  cs public.client_services;
  v_profile text;
  v_id uuid;
begin
  select * into cs from public.client_services where id = p_service;
  if not found then raise exception 'Line not found.'; end if;
  if auth.uid() is null or not public.has_permission(cs.tenant_id, 'network') then
    raise exception 'Only network staff can send router commands.';
  end if;
  if not public.tenant_has_feature(cs.tenant_id, 'router') then
    raise exception 'feature_not_in_plan' using hint = 'router';
  end if;
  if p_action is null or p_action not in ('create', 'change_profile', 'suspend', 'reconnect', 'disconnect') then
    raise exception 'Unknown action.';
  end if;
  if cs.device_id is null then raise exception 'Pick the router for this line first.'; end if;
  if nullif(btrim(cs.pppoe_name), '') is null then raise exception 'This line has no PPPoE name.'; end if;
  if exists (select 1 from public.device_commands dc where dc.client_service_id = cs.id
             and dc.status in ('pending', 'running')) then
    raise exception 'A command for this line is still running. Wait for it to finish.';
  end if;

  if p_action = 'suspend' then
    v_profile := 'Reminder';
  elsif p_action <> 'disconnect' then
    select m.profile_name into v_profile from public.plan_profile_map m
    where m.device_id = cs.device_id and m.plan_id = cs.plan_id
      and m.group_code = cs.group_code;
    if v_profile is null then
      raise exception 'This router has no profile for the line''s plan. Map it in Network settings first.';
    end if;
  end if;

  insert into public.device_commands (tenant_id, device_id, client_service_id, username, action,
                                      desired_profile, password, request_id, created_by)
  values (cs.tenant_id, cs.device_id, cs.id, cs.pppoe_name, p_action, v_profile,
          case when p_action = 'create' then public.ensure_pppoe_password(cs.id) end,
          gen_random_uuid(), auth.uid())
  returning id into v_id;
  return v_id;
end $function$;
