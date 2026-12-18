-- Router gateway: model the PPPoE uplink GROUP (G1/G2) per line, and auto-queue
-- a router command when a terminated line is reactivated.
--
-- Background (from PKC): "G" = GROUP = which upstream a line rides. There are two
-- main uplinks plus one backup: main #1 serves G1, main #2 serves G2, and the
-- backup covers both if a main fails. Every CCR core carries both G1-* and G2-*
-- PPP profiles. The group is a per-LINE network attribute, INDEPENDENT of the
-- speed a customer buys (G1-P500 and G2-P500 are the same speed/price, different
-- uplink). The RouterOS profile a line should use is <group>-<speed>, e.g. G2-P750.
--
-- Before this migration the DB had no way to express the group: internet_plans
-- only lists the five G1_* speed tiers and plan_profile_map mapped one profile per
-- (device, plan). That silently forced every line onto a G1-* profile, so a G2
-- customer looked like "drift" and a plan change would have moved them onto the
-- wrong uplink. This migration:
--   (1) adds group_code to the line (client_services) and to plan_profile_map,
--   (2) teaches router_drift and the device_commands insert rule to match on it,
--   (3) auto-queues a 'create' (terminated -> active) / 'reconnect' command when a
--       line is reactivated, per PKC's "drop the secret on terminate, re-create it
--       on reactivation (when they pay)" rule.
--
-- plan_profile_map now needs BOTH a G1 and a G2 row per (device, plan); those rows
-- are reference data tied to specific devices and are populated as a separate,
-- reviewed data step (not in this migration, which must run on every environment).
--
-- Idempotent and additive: no existing column or row is dropped or rewritten; the
-- new columns default to 'G1' so existing rows keep their current meaning.

begin;

-- 1) group_code on the line (the service record the gateway reads).
alter table public.client_services
  add column if not exists group_code text not null default 'G1';
alter table public.client_services
  drop constraint if exists client_services_group_code_check;
alter table public.client_services
  add constraint client_services_group_code_check check (group_code in ('G1', 'G2'));

-- 2) group_code on the plan -> profile map, as part of its key
--    (so one (device, plan) can map to a G1-* and a G2-* profile).
alter table public.plan_profile_map
  add column if not exists group_code text not null default 'G1';
alter table public.plan_profile_map
  drop constraint if exists plan_profile_map_group_code_check;
alter table public.plan_profile_map
  add constraint plan_profile_map_group_code_check check (group_code in ('G1', 'G2'));
alter table public.plan_profile_map
  drop constraint if exists plan_profile_map_pkey;
alter table public.plan_profile_map
  add constraint plan_profile_map_pkey primary key (device_id, plan_id, group_code);

-- 3) Drift view: resolve the expected profile by the line's group too.
--    (Only the plan_profile_map joins gain "and m.group_code = cs.group_code";
--     everything else is unchanged from 20261210180000_router_sync_readonly.sql.)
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
    left join public.plan_profile_map m
      on m.plan_id = cs.plan_id and m.device_id = cs.device_id and m.group_code = cs.group_code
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
  -- router profile differs from the plan+group's profile (Reminder counts as expected)
  select s.tenant_id, s.device_id, 'profile_mismatch', s.username, s.profile, m.profile_name, cs.id
    from public.router_secrets s
    join public.client_services cs
      on cs.tenant_id = s.tenant_id and cs.device_id = s.device_id and cs.pppoe_name = s.username
    join public.plan_profile_map m
      on m.plan_id = cs.plan_id and m.device_id = s.device_id and m.group_code = cs.group_code
   where coalesce(s.profile, '') <> m.profile_name and coalesce(s.profile, '') <> 'Reminder';

revoke all on public.router_drift from anon;
grant select on public.router_drift to authenticated;

-- 4) Command-insert rule: the mapped profile must match the line's group too.
--    (Unchanged from 20261217120000 except the plan_profile_map join adds group_code.)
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
       or exists (select 1 from public.client_services cs
                  join public.plan_profile_map m
                    on m.plan_id = cs.plan_id and m.group_code = cs.group_code
                  where cs.id = device_commands.client_service_id and m.device_id = device_commands.device_id
                    and m.profile_name = device_commands.desired_profile)));

-- 5) Reactivation -> auto-queue a router command.
--    PKC's rule: the PPPoE secret is DROPPED when a line is terminated and
--    RE-CREATED when the customer pays and the line is reactivated. Every
--    reactivation path does the same update:
--        set installation_status = 'Installed', account_status = 'Active'
--        (precondition: installation_status was 'Terminated').
--    So we fire on that transition and queue a 'create' (or 'reconnect', if a
--    secret still exists on the last router sync).
--
--    FAIL-SAFE: the whole body is wrapped so a problem here can NEVER block the
--    reactivation itself (billing must always succeed). It is also a no-op until
--    the line is linked (device_id + pppoe_name + a plan_profile_map row for its
--    group) and the gateway has synced, so it does nothing until go-live.
create or replace function public.router_autocmd_on_reactivation()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  cs public.client_services;
  v_profile text;
  v_secret_exists boolean;
  v_actor uuid;
begin
  -- only the terminated -> (re)installed transition
  if lower(coalesce(old.installation_status, '')) <> 'terminated'
     or lower(coalesce(new.installation_status, '')) = 'terminated'
     or lower(coalesce(new.account_status, '')) <> 'active' then
    return new;
  end if;

  begin
    -- the line's service record must be linked to a router
    select * into cs from public.client_services c
     where c.client_id = new.id
       and coalesce(c.pppoe_name, '') <> ''
       and c.device_id is not null
     order by c.created_at
     limit 1;
    if not found then return new; end if;

    -- resolve the RouterOS profile from the line's plan + group
    select m.profile_name into v_profile
      from public.plan_profile_map m
     where m.device_id = cs.device_id and m.plan_id = cs.plan_id and m.group_code = cs.group_code;
    if v_profile is null then return new; end if;

    -- never queue a duplicate while one is still outstanding
    if exists (select 1 from public.device_commands dc
                where dc.client_service_id = cs.id
                  and dc.status in ('pending', 'running')
                  and dc.action in ('create', 'reconnect', 'change_profile')) then
      return new;
    end if;

    -- decide create vs reconnect from the last known router state
    select exists (select 1 from public.router_secrets s
                    where s.device_id = cs.device_id and s.username = cs.pppoe_name)
      into v_secret_exists;

    -- a real auth.users id is required (created_by is NOT NULL); fall back to the
    -- site's gateway login as the "system" actor, else skip.
    v_actor := coalesce(auth.uid(),
                        (select ga.user_id from public.gateway_accounts ga
                          where ga.tenant_id = new.tenant_id limit 1));
    if v_actor is null then return new; end if;

    insert into public.device_commands
      (tenant_id, device_id, client_service_id, username, action, desired_profile,
       request_id, status, created_by)
    values
      (new.tenant_id, cs.device_id, cs.id, cs.pppoe_name,
       case when v_secret_exists then 'reconnect' else 'create' end,
       v_profile, gen_random_uuid(), 'pending', v_actor);
  exception when others then
    -- never break the reactivation; just skip the auto-command
    null;
  end;

  return new;
end $$;

drop trigger if exists clients_router_autocmd on public.clients;
create trigger clients_router_autocmd
  after update of installation_status, account_status on public.clients
  for each row execute function public.router_autocmd_on_reactivation();

commit;
