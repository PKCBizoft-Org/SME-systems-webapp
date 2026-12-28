-- Router commands from the app (co-founder requests 4a/4b/4c, 2026-12-17).
--  * Random PPPoE password per NEW line on a business that has routers (old lines keep name = password).
--  * Install finish (line becomes installed + active): the line must name its router (auto when the business
--    has only one), have a plan and a plan->profile mapping on that router; then a 'create' is queued.
--  * Plan change on an installed line with a router: 'change_profile' is queued (or an ops signal if unmapped).
--  * Staff buttons: queue_router_command(service, action). Technicians: job_pppoe_login / job_set_router.
-- Businesses without a router device (or without the 'router' feature) are not affected at all.

-- ---------- password store (no table access; only through the functions below) ----------
create table if not exists public.service_pppoe_secrets (
  client_service_id uuid primary key references public.client_services(id) on delete cascade,
  tenant_id uuid not null references public.tenants(id),
  password text not null,
  created_at timestamptz not null default now()
);
alter table public.service_pppoe_secrets enable row level security;
revoke all on public.service_pppoe_secrets from anon, authenticated;

-- 8 characters, no look-alikes (0/O, 1/l/I). Randomness from gen_random_uuid (strong RNG).
create or replace function public.gen_pppoe_password() returns text
language plpgsql volatile set search_path = public as $$
declare
  v_chars constant text := 'abcdefghjkmnpqrstuvwxyz23456789';
  v_bytes bytea := uuid_send(gen_random_uuid()) || uuid_send(gen_random_uuid());
  v_out text := '';
  i int;
begin
  for i in 0..7 loop
    v_out := v_out || substr(v_chars, (get_byte(v_bytes, i) % length(v_chars)) + 1, 1);
  end loop;
  return v_out;
end $$;
revoke execute on function public.gen_pppoe_password() from public, anon, authenticated;

-- Does this business drive routers from the app?
create or replace function public.tenant_uses_routers(p_tenant uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select p_tenant is not null
     and public.tenant_has_feature(p_tenant, 'router')
     and exists (select 1 from public.network_devices d where d.tenant_id = p_tenant and d.device_type = 'mikrotik');
$$;
revoke execute on function public.tenant_uses_routers(uuid) from public, anon;
grant execute on function public.tenant_uses_routers(uuid) to authenticated;

-- The line's password. Made on first look, and only for a pending line (not installed yet) (old lines keep
-- password = PPPoE name). Null = old convention. The install-finish 'create' only uses a password
-- that already exists, so the router never gets one nobody was shown.
create or replace function public.ensure_pppoe_password(p_service uuid) returns text
language plpgsql security definer set search_path = public as $$
declare
  v_pw text;
  v_tenant uuid;
  v_installed boolean;
begin
  select password into v_pw from public.service_pppoe_secrets where client_service_id = p_service;
  if v_pw is not null then return v_pw; end if;
  select cs.tenant_id, (cs.status <> 'pending' or lower(coalesce(cs.installation_status, '')) = 'installed')
  into v_tenant, v_installed
  from public.client_services cs where cs.id = p_service;
  if v_installed or not public.tenant_uses_routers(v_tenant) then return null; end if;
  insert into public.service_pppoe_secrets (client_service_id, tenant_id, password)
  values (p_service, v_tenant, public.gen_pppoe_password())
  on conflict (client_service_id) do nothing;
  select password into v_pw from public.service_pppoe_secrets where client_service_id = p_service;
  return v_pw;
end $$;
revoke execute on function public.ensure_pppoe_password(uuid) from public, anon, authenticated;

-- ---------- commands carry the password for 'create' ----------
alter table public.device_commands add column if not exists password text;
comment on column public.device_commands.password is
  'Only for action create. Null = password is the PPPoE name (old convention). Cleared when the command ends.';

-- Return type changes (password added at the end), so drop + create.
drop function if exists public.gateway_claim_commands(integer);
create function public.gateway_claim_commands(p_limit integer default 10)
returns table(id uuid, device_id uuid, device_name text, host text, credentials_ref text,
              username text, action text, desired_profile text, attempts integer, password text)
language plpgsql security definer set search_path = public as $$
#variable_conflict use_column
declare g public.gateway_accounts;
begin
  select * into g from public.gateway_accounts ga where ga.user_id = auth.uid();
  if not found then raise exception 'Not a gateway account.'; end if;

  update public.device_commands c set status = 'pending', next_try_at = now()
  from public.network_devices d
  where d.id = c.device_id and d.site_id = g.site_id and c.tenant_id = g.tenant_id
    and c.status = 'running' and c.started_at < now() - interval '10 minutes';

  return query
  with picked as (
    select c.id from public.device_commands c
    join public.network_devices d on d.id = c.device_id
    where d.site_id = g.site_id and c.tenant_id = g.tenant_id
      and c.status = 'pending' and c.next_try_at <= now()
    order by c.created_at
    limit least(greatest(coalesce(p_limit, 10), 1), 50)
    for update of c skip locked
  ), upd as (
    update public.device_commands c
    set status = 'running', started_at = now(), attempts = c.attempts + 1
    from picked where c.id = picked.id
    returning c.*
  )
  select u.id, u.device_id, d.name, d.host, d.credentials_ref,
         u.username, u.action, u.desired_profile, u.attempts, u.password
  from upd u join public.network_devices d on d.id = u.device_id
  order by u.created_at;
end $$;
revoke execute on function public.gateway_claim_commands(integer) from public, anon;
grant execute on function public.gateway_claim_commands(integer) to authenticated;

create or replace function public.gateway_finish_command(p_id uuid, p_status text, p_error text default null,
                                                         p_retry_seconds integer default null)
returns void language plpgsql security definer set search_path = public as $$
declare g public.gateway_accounts; v_id uuid;
begin
  select * into g from public.gateway_accounts ga where ga.user_id = auth.uid();
  if not found then raise exception 'Not a gateway account.'; end if;
  if p_status not in ('done', 'applied_waiting', 'failed', 'needs_review', 'retry') then
    raise exception 'Unknown status.';
  end if;

  select dc.id into v_id from public.device_commands dc
  join public.network_devices d on d.id = dc.device_id
  where dc.id = p_id and dc.tenant_id = g.tenant_id and d.site_id = g.site_id
    and dc.status = 'running'
  for update of dc;
  if v_id is null then raise exception 'Command not found or not running.'; end if;

  if p_status = 'retry' then
    update public.device_commands dc
    set status = 'pending',
        next_try_at = now() + make_interval(secs => greatest(coalesce(p_retry_seconds, 60), 10)),
        last_error = left(p_error, 300)
    where dc.id = v_id;
  else
    -- The password stays only while the command can still run.
    update public.device_commands dc
    set status = p_status, finished_at = now(), last_error = left(p_error, 300),
        password = case when p_status = 'applied_waiting' then dc.password else null end
    where dc.id = v_id;
  end if;
end $$;

-- ---------- who may set a line's router ----------
-- Network staff, or a function that already checked the caller (job_set_router) and set app.router_pick.
create or replace function public.guard_service_device_change() returns trigger
language plpgsql set search_path = public as $$
begin
  if auth.uid() is null or coalesce(current_setting('app.router_pick', true), '') = 'on' then
    return new;
  end if;
  if tg_op = 'INSERT' then
    if new.device_id is not null and not public.has_permission(new.tenant_id, 'network') then
      raise exception 'Only network staff can change a service router.';
    end if;
  elsif new.device_id is distinct from old.device_id and not public.has_permission(new.tenant_id, 'network') then
    raise exception 'Only network staff can change a service router.';
  end if;
  return new;
end;
$$;

-- ---------- install finish: check the line is ready for its router ----------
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

  if not exists (select 1 from public.plan_profile_map m where m.device_id = NEW.device_id and m.plan_id = NEW.plan_id) then
    select d.name into v_dev_name from public.network_devices d where d.id = NEW.device_id;
    select ip.plan_name into v_plan_name from public.internet_plans ip where ip.id = NEW.plan_id;
    raise exception 'Router % has no profile for plan %. Ask the admin to map it in Network settings.',
      coalesce(v_dev_name, '?'), coalesce(v_plan_name, '?');
  end if;
  return NEW;
end $$;
revoke execute on function public.router_activation_check() from public, anon, authenticated;

drop trigger if exists client_services_router_check on public.client_services;
create trigger client_services_router_check before update on public.client_services
  for each row execute function public.router_activation_check();

-- ---------- queue router commands from line changes ----------
create or replace function public.router_queue_from_service() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  v_profile text;
  v_actor uuid := coalesce(auth.uid(), NEW.technician_user_id, '00000000-0000-0000-0000-000000000000'::uuid);
  v_plan text;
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
    select m.profile_name into v_profile from public.plan_profile_map m
    where m.device_id = NEW.device_id and m.plan_id = NEW.plan_id;
    if v_profile is not null then
      insert into public.device_commands (tenant_id, device_id, client_service_id, username, action,
                                          desired_profile, request_id, created_by)
      values (NEW.tenant_id, NEW.device_id, NEW.id, NEW.pppoe_name, 'change_profile', v_profile,
              gen_random_uuid(), v_actor);
    else
      select ip.plan_name into v_plan from public.internet_plans ip where ip.id = NEW.plan_id;
      insert into public.ops_signals (tenant_id, kind, severity, entity_type, entity_id, summary, details)
      values (NEW.tenant_id, 'router_profile_missing', 'warn', 'client_service', NEW.id,
              format('Plan changed to %s but the router has no profile for it. Map it, then press Change profile.',
                     coalesce(v_plan, '?')),
              jsonb_build_object('device_id', NEW.device_id, 'plan_id', NEW.plan_id))
      on conflict (tenant_id, kind, entity_type, entity_id) do update
        set status = 'open', summary = excluded.summary, details = excluded.details,
            updated_at = now(), resolved_at = null;
    end if;
  end if;
  return NEW;
end $$;
revoke execute on function public.router_queue_from_service() from public, anon, authenticated;

drop trigger if exists client_services_router_queue on public.client_services;
create trigger client_services_router_queue after update on public.client_services
  for each row execute function public.router_queue_from_service();

-- ---------- staff buttons ----------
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
  if p_action not in ('create', 'change_profile', 'suspend', 'reconnect', 'disconnect') then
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
    where m.device_id = cs.device_id and m.plan_id = cs.plan_id;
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
end $$;
revoke execute on function public.queue_router_command(uuid, text) from public, anon;
grant execute on function public.queue_router_command(uuid, text) to authenticated;

-- ---------- PPPoE login for screens ----------
-- Staff (network) by line. Password null = same as the PPPoE name.
create or replace function public.service_pppoe_login(p_service uuid)
returns table(username text, password text, same_as_username boolean)
language plpgsql security definer set search_path = public as $$
declare cs public.client_services; v_pw text;
begin
  select * into cs from public.client_services where id = p_service;
  if not found or auth.uid() is null or not public.has_permission(cs.tenant_id, 'network') then
    raise exception 'Not allowed.';
  end if;
  v_pw := public.ensure_pppoe_password(cs.id);
  return query select cs.pppoe_name, v_pw, v_pw is null;
end $$;
revoke execute on function public.service_pppoe_login(uuid) from public, anon;
grant execute on function public.service_pppoe_login(uuid) to authenticated;

-- The line an installation job is for: the pending one, else the newest.
create or replace function public.job_service_id(p_job uuid) returns uuid
language sql stable security definer set search_path = public as $$
  select cs.id from public.repair_records r
  join public.client_services cs on cs.client_id = r.client_id
  where r.id = p_job
  order by (cs.status = 'pending') desc, cs.created_at desc
  limit 1;
$$;
revoke execute on function public.job_service_id(uuid) from public, anon, authenticated;

-- Technician on the job (or a crew member, or network staff).
create or replace function public.can_work_job(p_job uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.repair_records r join public.clients c on c.id = r.client_id
    where r.id = p_job and auth.uid() is not null
      and (r.technician_user_id = auth.uid()
           or exists (select 1 from public.repair_job_crew jc where jc.repair_id = r.id and jc.user_id = auth.uid()
                      and jc.status = 'accepted')
           or public.has_permission(c.tenant_id, 'network')));
$$;
revoke execute on function public.can_work_job(uuid) from public, anon, authenticated;

-- Install job screen: PPPoE login + router choice.
create or replace function public.job_pppoe_login(p_job uuid)
returns table(client_service_id uuid, username text, password text, same_as_username boolean,
              device_id uuid, routers jsonb, uses_routers boolean)
language plpgsql security definer set search_path = public as $$
declare cs public.client_services; v_pw text; v_uses boolean;
begin
  if not public.can_work_job(p_job) then raise exception 'Not allowed.'; end if;
  select * into cs from public.client_services where id = public.job_service_id(p_job);
  if not found then raise exception 'No line for this job yet.'; end if;
  v_uses := public.tenant_uses_routers(cs.tenant_id);
  v_pw := public.ensure_pppoe_password(cs.id);
  return query select cs.id,
    coalesce(nullif(btrim(cs.pppoe_name), ''), (select nullif(btrim(c.pppoe_name), '') from public.clients c where c.id = cs.client_id)),
    v_pw, v_pw is null, cs.device_id,
    coalesce((select jsonb_agg(jsonb_build_object('id', d.id, 'name', d.name) order by d.name)
              from public.network_devices d where d.tenant_id = cs.tenant_id and d.device_type = 'mikrotik'), '[]'::jsonb),
    v_uses;
end $$;
revoke execute on function public.job_pppoe_login(uuid) from public, anon;
grant execute on function public.job_pppoe_login(uuid) to authenticated;

create or replace function public.job_set_router(p_job uuid, p_device uuid) returns void
language plpgsql security definer set search_path = public as $$
declare v_service uuid; v_tenant uuid;
begin
  if not public.can_work_job(p_job) then raise exception 'Not allowed.'; end if;
  v_service := public.job_service_id(p_job);
  select tenant_id into v_tenant from public.client_services where id = v_service;
  if v_service is null then raise exception 'No line for this job yet.'; end if;
  if not public.tenant_has_feature(v_tenant, 'router') then raise exception 'feature_not_in_plan' using hint = 'router'; end if;
  if not exists (select 1 from public.network_devices d where d.id = p_device and d.tenant_id = v_tenant
                 and d.device_type = 'mikrotik') then
    raise exception 'Router not found.';
  end if;
  if exists (select 1 from public.client_services where id = v_service and status = 'active'
             and lower(coalesce(installation_status, '')) = 'installed' and device_id is not null
             and device_id <> p_device) then
    raise exception 'This line is already live on another router. Ask the admin to move it.';
  end if;
  perform set_config('app.router_pick', 'on', true);
  update public.client_services set device_id = p_device, updated_at = now() where id = v_service;
  perform set_config('app.router_pick', 'off', true);
end $$;
revoke execute on function public.job_set_router(uuid, uuid) from public, anon;
grant execute on function public.job_set_router(uuid, uuid) to authenticated;

-- Plan gate: these belong to the router feature. job_pppoe_login stays open (it answers
-- uses_routers = false on a business without routers, so the app can hide the card).
insert into public.feature_routes (route, feature) values
  ('/service_pppoe_secrets', 'router'),
  ('/rpc/queue_router_command', 'router'),
  ('/rpc/service_pppoe_login', 'router'),
  ('/rpc/job_set_router', 'router')
on conflict (route) do update set feature = excluded.feature;
