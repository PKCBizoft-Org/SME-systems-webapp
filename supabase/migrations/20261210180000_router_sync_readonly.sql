-- Task 67a: read-only router sync.
-- The gateway reads each router and stores what it sees. Nothing here changes a router.
-- Stored: username, profile, disabled flag; sessions: address + uptime.
-- Never stored: passwords, comments (customer names), MAC addresses.

alter table public.network_devices add column if not exists last_sync_at timestamptz;

create table if not exists public.router_secrets (
  device_id uuid not null references public.network_devices(id) on delete cascade,
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  username  text not null,
  profile   text,
  disabled  boolean not null default false,
  seen_at   timestamptz not null default now(),
  primary key (device_id, username)
);

create table if not exists public.router_sessions (
  device_id uuid not null references public.network_devices(id) on delete cascade,
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  username  text not null,
  address   text not null default '',
  uptime_seconds integer,
  seen_at   timestamptz not null default now(),
  primary key (device_id, username, address)
);

create index if not exists router_secrets_tenant_idx  on public.router_secrets (tenant_id);
create index if not exists router_sessions_tenant_idx on public.router_sessions (tenant_id);

alter table public.router_secrets  enable row level security;
alter table public.router_sessions enable row level security;

drop policy if exists router_secrets_select  on public.router_secrets;
drop policy if exists router_sessions_select on public.router_sessions;
create policy router_secrets_select  on public.router_secrets  for select to authenticated
  using (public.has_permission(tenant_id, 'network'));
create policy router_sessions_select on public.router_sessions for select to authenticated
  using (public.has_permission(tenant_id, 'network'));

-- Only the gateway function writes these tables.
revoke insert, update, delete, truncate on public.router_secrets  from anon, authenticated;
revoke insert, update, delete, truncate on public.router_sessions from anon, authenticated;

-- Drift report. security_invoker: each viewer sees only rows RLS allows.
create or replace view public.router_drift with (security_invoker = true) as
  -- on the router, but no service in the database points at it
  select s.tenant_id, s.device_id, 'unlinked_secret'::text as kind, s.username,
         s.profile as router_profile, null::text as expected_profile, null::uuid as client_service_id
    from public.router_secrets s
   where not exists (select 1 from public.client_services cs
                      where cs.tenant_id = s.tenant_id and cs.device_id = s.device_id
                        and cs.pppoe_name = s.username)
  union all
  -- active service in the database, but the router has no such account
  select cs.tenant_id, cs.device_id, 'missing_secret', cs.pppoe_name, null, m.profile_name, cs.id
    from public.client_services cs
    join public.network_devices d on d.id = cs.device_id and d.last_sync_at is not null
    left join public.plan_profile_map m on m.plan_id = cs.plan_id and m.device_id = cs.device_id
   where cs.status = 'active' and coalesce(cs.pppoe_name, '') <> ''
     and not exists (select 1 from public.router_secrets s
                      where s.device_id = cs.device_id and s.username = cs.pppoe_name)
  union all
  -- account is disabled on the router (we suspend by profile, never by disable)
  select s.tenant_id, s.device_id, 'disabled_secret', s.username, s.profile, null, cs.id
    from public.router_secrets s
    left join public.client_services cs
      on cs.tenant_id = s.tenant_id and cs.device_id = s.device_id and cs.pppoe_name = s.username
   where s.disabled
  union all
  -- router profile differs from the plan's profile (Reminder counts as expected)
  select s.tenant_id, s.device_id, 'profile_mismatch', s.username, s.profile, m.profile_name, cs.id
    from public.router_secrets s
    join public.client_services cs
      on cs.tenant_id = s.tenant_id and cs.device_id = s.device_id and cs.pppoe_name = s.username
    join public.plan_profile_map m on m.plan_id = cs.plan_id and m.device_id = s.device_id
   where coalesce(s.profile, '') <> m.profile_name and coalesce(s.profile, '') <> 'Reminder';

revoke all on public.router_drift from anon;
grant select on public.router_drift to authenticated;

-- Gateway-only. p_secrets null = sessions-only refresh (the 1-minute heartbeat).
create or replace function public.gateway_sync_device(p_device uuid, p_secrets jsonb, p_sessions jsonb)
returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  g public.gateway_accounts;
  d public.network_devices;
  v_count int; v_prev int; v_kinds jsonb; v_tenant text; v_msg text;
begin
  select * into g from public.gateway_accounts ga where ga.user_id = auth.uid();
  if not found then raise exception 'Not a gateway account.'; end if;

  select * into d from public.network_devices nd
   where nd.id = p_device and nd.tenant_id = g.tenant_id and nd.site_id = g.site_id;
  if not found then raise exception 'Device not found for this gateway.'; end if;

  if p_sessions is not null then
    if jsonb_typeof(p_sessions) <> 'array' or jsonb_array_length(p_sessions) > 10000 then
      raise exception 'Bad sessions list.';
    end if;
    delete from public.router_sessions where device_id = d.id;
    insert into public.router_sessions (device_id, tenant_id, username, address, uptime_seconds)
    select distinct on (x->>'username', coalesce(x->>'address', ''))
           d.id, d.tenant_id, left(x->>'username', 128), left(coalesce(x->>'address', ''), 64),
           case when (x->>'uptime_seconds') ~ '^\d{1,9}$' then (x->>'uptime_seconds')::int end
      from jsonb_array_elements(p_sessions) x
     where coalesce(x->>'username', '') <> '';
  end if;

  if p_secrets is null then
    return jsonb_build_object('sessions', true, 'secrets', false);
  end if;

  if jsonb_typeof(p_secrets) <> 'array' or jsonb_array_length(p_secrets) > 10000 then
    raise exception 'Bad secrets list.';
  end if;
  -- Only these three keys are read; anything else sent (a password) is ignored.
  delete from public.router_secrets where device_id = d.id;
  insert into public.router_secrets (device_id, tenant_id, username, profile, disabled)
  select distinct on (x->>'username')
         d.id, d.tenant_id, left(x->>'username', 128), left(x->>'profile', 64),
         coalesce((x->>'disabled')::boolean, false)
    from jsonb_array_elements(p_secrets) x
   where coalesce(x->>'username', '') <> '';

  update public.network_devices set last_sync_at = now() where id = d.id;

  -- Drift alert: counts only, never usernames.
  select coalesce(jsonb_object_agg(kind, n), '{}'::jsonb)
    into v_kinds
    from (select kind, count(*) n from public.router_drift
           where device_id = d.id group by kind) k;

  select (details->>'count')::int into v_prev from public.ops_signals
   where tenant_id = d.tenant_id and kind = 'router_drift'
     and entity_type = 'network_device' and entity_id = d.id and status = 'open';

  select coalesce(sum((value)::int), 0) into v_count from jsonb_each_text(v_kinds);

  if v_count = 0 then
    update public.ops_signals set status = 'resolved', resolved_at = now(), updated_at = now()
     where tenant_id = d.tenant_id and kind = 'router_drift'
       and entity_type = 'network_device' and entity_id = d.id and status = 'open';
  else
    v_msg := format('%s: %s difference(s) between router and database (%s)',
                    d.name, v_count,
                    (select string_agg(key || ' ' || value, ', ' order by key) from jsonb_each_text(v_kinds)));
    begin
      insert into public.ops_signals (tenant_id, kind, severity, entity_type, entity_id, summary, details)
      values (d.tenant_id, 'router_drift', 'warn', 'network_device', d.id, v_msg,
              jsonb_build_object('device_id', d.id, 'count', v_count, 'kinds', v_kinds))
      on conflict (tenant_id, kind, entity_type, entity_id) do update
        set summary = excluded.summary, details = excluded.details,
            status = 'open', resolved_at = null, updated_at = now();
    exception when others then null; end;

    -- Push + Telegram only when drift first appears or grows (not every 10 minutes).
    if v_prev is null or v_count > v_prev then
      select name into v_tenant from public.tenants where id = d.tenant_id;
      begin perform public.push_billing_staff(d.tenant_id, 'Router drift', v_msg);
      exception when others then null; end;
      begin perform public.send_telegram('PKC network | ' || coalesce(v_tenant, '?') || E'\n' || 'Router drift: ' || v_msg);
      exception when others then null; end;
    end if;
  end if;

  return jsonb_build_object('sessions', p_sessions is not null, 'secrets', true, 'drift', v_count);
end $function$;

revoke all on function public.gateway_sync_device(uuid, jsonb, jsonb) from public, anon;
grant execute on function public.gateway_sync_device(uuid, jsonb, jsonb) to authenticated;
