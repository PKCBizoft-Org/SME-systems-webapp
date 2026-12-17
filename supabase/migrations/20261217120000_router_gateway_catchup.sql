-- Router gateway: catch-up of what is already LIVE (made by hand during the lab work, never committed).
-- Every statement is idempotent, so running this on the live database changes nothing.
-- Includes the co-founder's 2026-12 change: device_commands now allows action 'create'.
--
-- Command status lifecycle (set by the gateway through gateway_claim_commands / gateway_finish_command):
--   pending  -> running          gateway_claim_commands picks due rows (next_try_at <= now()), attempts + 1
--   running  -> pending          gateway_finish_command(id, 'retry', error, seconds)  (next_try_at = now() + seconds, min 10)
--   running  -> done             applied and verified on the router
--   running  -> applied_waiting  applied, waiting for the session to confirm (e.g. kick + re-dial)
--   running  -> failed           gave up
--   running  -> needs_review     router state was not what we expected; a person must look
--   running (stuck > 10 min) -> pending, automatically on the next claim.

create table if not exists public.network_sites (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id),
  name text not null,
  created_at timestamptz not null default now(),
  unique (tenant_id, name)
);

create table if not exists public.network_devices (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id),
  site_id uuid not null references public.network_sites(id),
  name text not null,
  device_type text not null check (device_type = any (array['mikrotik', 'olt'])),
  host text,                       -- address the gateway uses (VPS hub: the WireGuard overlay IP)
  parent_device_id uuid references public.network_devices(id),
  credentials_ref text,            -- label only; the real login lives on the gateway, never in the DB
  status text not null default 'unknown',
  last_seen_at timestamptz,
  created_at timestamptz not null default now(),
  monitored boolean not null default false,
  last_sync_at timestamptz,
  unique (tenant_id, name)
);

-- One row per gateway login. The login is scoped to ONE site of ONE business.
create table if not exists public.gateway_accounts (
  user_id uuid primary key references auth.users(id) on delete cascade,
  tenant_id uuid not null references public.tenants(id),
  site_id uuid not null references public.network_sites(id),
  created_at timestamptz not null default now()
);

create table if not exists public.plan_profile_map (
  device_id uuid not null references public.network_devices(id) on delete cascade,
  plan_id uuid not null references public.internet_plans(id),
  profile_name text not null,
  primary key (device_id, plan_id)
);

create table if not exists public.device_commands (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id),
  device_id uuid not null references public.network_devices(id),
  client_service_id uuid not null references public.client_services(id),
  username text not null,
  action text not null,
  desired_profile text,
  request_id uuid not null unique,
  status text not null default 'pending',
  attempts integer not null default 0,
  next_try_at timestamptz not null default now(),
  last_error text,
  created_by uuid not null default auth.uid(),
  created_at timestamptz not null default now(),
  started_at timestamptz,
  finished_at timestamptz
);

alter table public.client_services add column if not exists device_id uuid;

-- Profiles a router may be told to use.
alter table public.plan_profile_map drop constraint if exists plan_profile_map_profile_name_check;
alter table public.plan_profile_map add constraint plan_profile_map_profile_name_check check (profile_name = any (array[
  'G1-P500', 'G1-P750', 'G1-P1000', 'G1-P1500', 'G1-P2000',
  'G2-P500', 'G2-P750', 'G2-P1000', 'G2-P1500', 'G2-P2000']));

alter table public.device_commands drop constraint if exists device_commands_status_check;
alter table public.device_commands add constraint device_commands_status_check check (status = any (array[
  'pending', 'running', 'done', 'applied_waiting', 'failed', 'needs_review']));

alter table public.device_commands drop constraint if exists device_commands_action_check;
alter table public.device_commands add constraint device_commands_action_check check (action = any (array[
  'change_profile', 'suspend', 'reconnect', 'disconnect', 'create']));

alter table public.device_commands drop constraint if exists device_commands_check;
alter table public.device_commands add constraint device_commands_check check (
  (action = 'disconnect' and desired_profile is null)
  or (action = 'suspend' and desired_profile = 'Reminder')
  or (action = any (array['change_profile', 'reconnect', 'create']) and desired_profile = any (array[
    'G1-P500', 'G1-P750', 'G1-P1000', 'G1-P1500', 'G1-P2000',
    'G2-P500', 'G2-P750', 'G2-P1000', 'G2-P1500', 'G2-P2000'])));

-- RLS. gateway_accounts has no policies on purpose: only service role and the gateway_* functions read it.
alter table public.network_sites enable row level security;
alter table public.network_devices enable row level security;
alter table public.gateway_accounts enable row level security;
alter table public.plan_profile_map enable row level security;
alter table public.device_commands enable row level security;

drop policy if exists sites_select on public.network_sites;
create policy sites_select on public.network_sites for select using (public.has_permission(tenant_id, 'network'));
drop policy if exists devices_select on public.network_devices;
create policy devices_select on public.network_devices for select using (public.has_permission(tenant_id, 'network'));

drop policy if exists plan_map_select on public.plan_profile_map;
create policy plan_map_select on public.plan_profile_map for select using (exists (
  select 1 from public.network_devices d where d.id = plan_profile_map.device_id and public.has_permission(d.tenant_id, 'network')));
drop policy if exists plan_map_write on public.plan_profile_map;
create policy plan_map_write on public.plan_profile_map for all
  using (exists (select 1 from public.network_devices d where d.id = plan_profile_map.device_id and public.is_tenant_admin(d.tenant_id)))
  with check (exists (select 1 from public.network_devices d where d.id = plan_profile_map.device_id and public.is_tenant_admin(d.tenant_id)));

drop policy if exists commands_select on public.device_commands;
create policy commands_select on public.device_commands for select using (public.has_permission(tenant_id, 'network'));
-- Staff may only queue a command for a line on that router, using that line's PPPoE name, and
-- (except suspend/disconnect) the profile mapped to the line's plan on that router.
drop policy if exists commands_insert on public.device_commands;
create policy commands_insert on public.device_commands for insert with check (
  public.has_permission(tenant_id, 'network')
  and status = 'pending'
  and created_by = auth.uid()
  and exists (select 1 from public.network_devices d where d.id = device_commands.device_id and d.tenant_id = device_commands.tenant_id)
  and exists (select 1 from public.client_services cs
              where cs.id = device_commands.client_service_id and cs.tenant_id = device_commands.tenant_id
                and cs.device_id = device_commands.device_id and cs.pppoe_name = device_commands.username)
  and (action = any (array['disconnect', 'suspend'])
       or exists (select 1 from public.client_services cs join public.plan_profile_map m on m.plan_id = cs.plan_id
                  where cs.id = device_commands.client_service_id and m.device_id = device_commands.device_id
                    and m.profile_name = device_commands.desired_profile)));

-- Only network staff may point a line at a router.
create or replace function public.guard_service_device_change() returns trigger
language plpgsql set search_path = public as $$
begin
  if auth.uid() is null then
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
drop trigger if exists client_services_device_guard on public.client_services;
create trigger client_services_device_guard before insert or update of device_id on public.client_services
  for each row execute function public.guard_service_device_change();

-- Gateway RPCs. Each one finds the caller's gateway_accounts row and only touches its own site.
-- The 'router' plan feature gates them in business_lock_pre_request (feature_routes).
create or replace function public.gateway_my_devices()
returns table(id uuid, name text, device_type text, host text, credentials_ref text, parent_device_id uuid)
language plpgsql security definer set search_path = public as $$
#variable_conflict use_column
declare g public.gateway_accounts;
begin
  select * into g from public.gateway_accounts ga where ga.user_id = auth.uid();
  if not found then raise exception 'Not a gateway account.'; end if;
  return query
    select d.id, d.name, d.device_type, d.host, d.credentials_ref, d.parent_device_id
    from public.network_devices d
    where d.tenant_id = g.tenant_id and d.site_id = g.site_id
    order by d.name;
end $$;

create or replace function public.gateway_report_device(p_device uuid, p_status text)
returns void language plpgsql security definer set search_path = public as $$
declare g public.gateway_accounts;
begin
  select * into g from public.gateway_accounts ga where ga.user_id = auth.uid();
  if not found then raise exception 'Not a gateway account.'; end if;
  if p_status not in ('online', 'offline', 'error') then raise exception 'Unknown status.'; end if;
  update public.network_devices d set status = p_status, last_seen_at = now()
  where d.id = p_device and d.tenant_id = g.tenant_id and d.site_id = g.site_id;
  if not found then raise exception 'Device not found for this gateway.'; end if;
end $$;

create or replace function public.gateway_claim_commands(p_limit integer default 10)
returns table(id uuid, device_id uuid, device_name text, host text, credentials_ref text,
              username text, action text, desired_profile text, attempts integer)
language plpgsql security definer set search_path = public as $$
#variable_conflict use_column
declare g public.gateway_accounts;
begin
  select * into g from public.gateway_accounts ga where ga.user_id = auth.uid();
  if not found then raise exception 'Not a gateway account.'; end if;

  -- A command stuck in running for 10 minutes (gateway crashed) goes back to pending.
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
         u.username, u.action, u.desired_profile, u.attempts
  from upd u join public.network_devices d on d.id = u.device_id
  order by u.created_at;
end $$;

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
    update public.device_commands dc
    set status = p_status, finished_at = now(), last_error = left(p_error, 300)
    where dc.id = v_id;
  end if;
end $$;

revoke execute on function public.gateway_my_devices() from public, anon;
revoke execute on function public.gateway_report_device(uuid, text) from public, anon;
revoke execute on function public.gateway_claim_commands(integer) from public, anon;
revoke execute on function public.gateway_finish_command(uuid, text, text, integer) from public, anon;
grant execute on function public.gateway_my_devices() to authenticated;
grant execute on function public.gateway_report_device(uuid, text) to authenticated;
grant execute on function public.gateway_claim_commands(integer) to authenticated;
grant execute on function public.gateway_finish_command(uuid, text, text, integer) to authenticated;
