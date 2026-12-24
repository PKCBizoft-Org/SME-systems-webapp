-- Router commands must use the profile of the line's own uplink group (G1/G2).
--
-- 20261218120000_router_group_code_model gave plan_profile_map one row per (device, plan, GROUP), but the
-- functions from 20261217140000 / 20261217150000 still looked the profile up by (device, plan) only. With a
-- G1 and a G2 row present that returned either one (in practice G1), so finishing an install or changing the
-- plan of a G2 line sent it to the G1 uplink. Seen live on 2026-12-23, corrected by hand.
--
--  * router_activation_check:   the line's own group must be mapped before it can go active.
--  * router_queue_from_service: 'create' (install finish) and 'change_profile' (plan change) use the group.
--  * queue_router_command:      same for the staff function; a null action is refused (as proposed on the
--                               fix/router-command-group branch).
-- When the group has no profile, nothing is sent to the other group: the install is refused with a clear
-- message, and a plan change raises the router_profile_missing signal.
--
-- Only these three function bodies change. No table, row, trigger, policy or grant is touched.
-- Safe to run more than once. Needs 20261217140000-170000 (live since 2026-12-17) and 20261218120000.

create or replace function public.router_activation_check() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  v_count int;
  v_device uuid;
  v_name text;
  v_plan_name text;
  v_dev_name text;
begin
  if not (NEW.status = 'active' and lower(coalesce(NEW.installation_status, '')) = 'installed') then return NEW; end if;
  if OLD.status = 'active' and lower(coalesce(OLD.installation_status, '')) = 'installed' then return NEW; end if;
  if not public.tenant_uses_routers(NEW.tenant_id) then return NEW; end if;

  select nullif(btrim(c.pppoe_name), ''), nullif(btrim(c.plan_name), '') into v_name, v_plan_name
  from public.clients c where c.id = NEW.client_id;

  if nullif(btrim(NEW.pppoe_name), '') is null then NEW.pppoe_name := v_name; end if;
  if NEW.pppoe_name is null then
    raise exception 'This line has no PPPoE name yet. Ask the admin to set it before finishing the install.';
  end if;

  if NEW.plan_id is null and v_plan_name is not null then
    select ip.id into NEW.plan_id from public.internet_plans ip
    where ip.tenant_id = NEW.tenant_id and ip.plan_name = v_plan_name
    order by ip.active desc limit 1;
  end if;
  if NEW.plan_id is null then
    raise exception 'This line has no plan yet. Set the plan before finishing the install.';
  end if;

  if NEW.device_id is null then
    select count(*), min(d.id::text)::uuid into v_count, v_device
    from public.network_devices d where d.tenant_id = NEW.tenant_id and d.device_type = 'mikrotik';
    if v_count = 1 then
      NEW.device_id := v_device;
    else
      raise exception 'Pick which router (CCR) this line is on before finishing the install.';
    end if;
  end if;

  if not exists (select 1 from public.plan_profile_map m
                 where m.device_id = NEW.device_id and m.plan_id = NEW.plan_id and m.group_code = NEW.group_code) then
    select d.name into v_dev_name from public.network_devices d where d.id = NEW.device_id;
    select ip.plan_name into v_plan_name from public.internet_plans ip where ip.id = NEW.plan_id;
    raise exception 'Router % has no profile for plan % on %. Ask the admin to map it in Network settings.',
      coalesce(v_dev_name, '?'), coalesce(v_plan_name, '?'), NEW.group_code;
  end if;
  return NEW;
end $$;
revoke execute on function public.router_activation_check() from public, anon, authenticated;

create or replace function public.router_queue_from_service() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  v_profile text;
  v_actor uuid := coalesce(auth.uid(), NEW.technician_user_id, '00000000-0000-0000-0000-000000000000'::uuid);
  v_plan text;
  v_trusted boolean;
begin
  if NEW.device_id is null or not public.tenant_uses_routers(NEW.tenant_id) then return NEW; end if;

  -- Install finished: create the PPPoE account (once per line).
  if NEW.status = 'active' and lower(coalesce(NEW.installation_status, '')) = 'installed'
     and not (coalesce(OLD.status, '') = 'active' and lower(coalesce(OLD.installation_status, '')) = 'installed') then
    select m.profile_name into v_profile from public.plan_profile_map m
    where m.device_id = NEW.device_id and m.plan_id = NEW.plan_id and m.group_code = NEW.group_code;
    if v_profile is not null then
      insert into public.device_commands (tenant_id, device_id, client_service_id, username, action,
                                          desired_profile, password, request_id, created_by)
      values (NEW.tenant_id, NEW.device_id, NEW.id, NEW.pppoe_name, 'create', v_profile,
              (select s.password from public.service_pppoe_secrets s where s.client_service_id = NEW.id),
              md5('create:' || NEW.id::text)::uuid, v_actor)
      on conflict (request_id) do nothing;
    end if;
    return NEW;
  end if;

  -- Plan changed on an installed, active line: move it to the new plan's profile.
  if NEW.plan_id is distinct from OLD.plan_id and NEW.plan_id is not null
     and NEW.status = 'active' and lower(coalesce(NEW.installation_status, '')) = 'installed'
     and NEW.pppoe_name is not null then
    v_trusted := auth.uid() is null
      or public.has_permission(NEW.tenant_id, 'network')
      or public.actor_is_payment_staff(auth.uid(), NEW.tenant_id);
    select m.profile_name into v_profile from public.plan_profile_map m
    where m.device_id = NEW.device_id and m.plan_id = NEW.plan_id and m.group_code = NEW.group_code;
    if v_profile is not null and v_trusted then
      insert into public.device_commands (tenant_id, device_id, client_service_id, username, action,
                                          desired_profile, request_id, created_by)
      values (NEW.tenant_id, NEW.device_id, NEW.id, NEW.pppoe_name, 'change_profile', v_profile,
              gen_random_uuid(), v_actor);
    else
      select ip.plan_name into v_plan from public.internet_plans ip where ip.id = NEW.plan_id;
      insert into public.ops_signals (tenant_id, kind, severity, entity_type, entity_id, summary, details)
      values (NEW.tenant_id, 'router_profile_missing', 'warn', 'client_service', NEW.id,
              case when v_profile is null
                then format('Plan changed to %s but the router has no profile for it on %s. Map it, then press Change profile.',
                            coalesce(v_plan, '?'), NEW.group_code)
                else format('Plan changed to %s by someone without router rights. Check it, then press Change profile.',
                            coalesce(v_plan, '?'))
              end,
              jsonb_build_object('device_id', NEW.device_id, 'plan_id', NEW.plan_id, 'group_code', NEW.group_code,
                                 'changed_by', auth.uid()))
      on conflict (tenant_id, kind, entity_type, entity_id) do update
        set status = 'open', summary = excluded.summary, details = excluded.details,
            updated_at = now(), resolved_at = null;
    end if;
  end if;
  return NEW;
end $$;
revoke execute on function public.router_queue_from_service() from public, anon, authenticated;

create or replace function public.queue_router_command(p_service uuid, p_action text) returns uuid
language plpgsql security definer set search_path = public as $$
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
    where m.device_id = cs.device_id and m.plan_id = cs.plan_id and m.group_code = cs.group_code;
    if v_profile is null then
      raise exception 'This router has no profile for the line''s plan on %. Map it in Network settings first.', cs.group_code;
    end if;
  end if;

  insert into public.device_commands (tenant_id, device_id, client_service_id, username, action,
                                      desired_profile, password, request_id, created_by)
  values (cs.tenant_id, cs.device_id, cs.id, cs.pppoe_name, p_action, v_profile,
          case when p_action = 'create' then public.ensure_pppoe_password(cs.id) end,
          gen_random_uuid(), auth.uid())
  returning id into v_id;
  return v_id;
end $$;
revoke execute on function public.queue_router_command(uuid, text) from public, anon;
grant execute on function public.queue_router_command(uuid, text) to authenticated;
