-- Security follow-up to 20261217140000_router_app_commands.
-- 1. A plan_id edit by someone without router rights no longer moves the router profile; it raises an
--    ops signal for network staff instead. System runs (cron: auth.uid() null), network staff and
--    payment staff (who approve plan changes) still queue change_profile directly.
-- 2. Technicians only see the PPPoE login / pick the router while the installation job is OPEN.
--    Network staff keep access any time. job_set_router never changes the router of an installed line.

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
    where m.device_id = NEW.device_id and m.plan_id = NEW.plan_id;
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
    where m.device_id = NEW.device_id and m.plan_id = NEW.plan_id;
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
                then format('Plan changed to %s but the router has no profile for it. Map it, then press Change profile.',
                            coalesce(v_plan, '?'))
                else format('Plan changed to %s by someone without router rights. Check it, then press Change profile.',
                            coalesce(v_plan, '?'))
              end,
              jsonb_build_object('device_id', NEW.device_id, 'plan_id', NEW.plan_id, 'changed_by', auth.uid()))
      on conflict (tenant_id, kind, entity_type, entity_id) do update
        set status = 'open', summary = excluded.summary, details = excluded.details,
            updated_at = now(), resolved_at = null;
    end if;
  end if;
  return NEW;
end $$;
revoke execute on function public.router_queue_from_service() from public, anon, authenticated;

-- Open installation job (not finished, not cancelled) and the caller works it; or network staff.
create or replace function public.can_work_job(p_job uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.repair_records r join public.clients c on c.id = r.client_id
    where r.id = p_job and auth.uid() is not null
      and (public.has_permission(c.tenant_id, 'network')
           or (r.job_type = 'installation'
               and lower(coalesce(r.status, '')) !~ '(complete|resolved|done|fixed|cancel)'
               and (r.technician_user_id = auth.uid()
                    or exists (select 1 from public.repair_job_crew jc where jc.repair_id = r.id
                               and jc.user_id = auth.uid() and jc.status = 'accepted')))));
$$;
revoke execute on function public.can_work_job(uuid) from public, anon, authenticated;

create or replace function public.job_set_router(p_job uuid, p_device uuid) returns void
language plpgsql security definer set search_path = public as $$
declare v_service uuid; v_tenant uuid;
begin
  if not public.can_work_job(p_job) then raise exception 'Not allowed.'; end if;
  v_service := public.job_service_id(p_job);
  if v_service is null then raise exception 'No line for this job yet.'; end if;
  select tenant_id into v_tenant from public.client_services where id = v_service;
  if not public.tenant_has_feature(v_tenant, 'router') then raise exception 'feature_not_in_plan' using hint = 'router'; end if;
  if not exists (select 1 from public.network_devices d where d.id = p_device and d.tenant_id = v_tenant
                 and d.device_type = 'mikrotik') then
    raise exception 'Router not found.';
  end if;
  if exists (select 1 from public.client_services where id = v_service
             and lower(coalesce(installation_status, '')) = 'installed'
             and device_id is distinct from p_device) then
    raise exception 'This line is already installed. Ask the admin to change its router.';
  end if;
  perform set_config('app.router_pick', 'on', true);
  update public.client_services set device_id = p_device, updated_at = now() where id = v_service;
  perform set_config('app.router_pick', 'off', true);
end $$;
revoke execute on function public.job_set_router(uuid, uuid) from public, anon;
grant execute on function public.job_set_router(uuid, uuid) to authenticated;
