-- Backfill client_services from clients, and keep new lines in sync.
--
-- Why
--   Each customer line is a `clients` row (the multi-line-accounts design keeps
--   lines in `clients`, no separate account table). `client_services` is the
--   per-line SERVICE record the router gateway relies on: router_drift,
--   device_commands and the gateway_* RPCs all match customers on
--   client_services.pppoe_name + device_id + plan_id (+ group_code). Historically a
--   client_services row was only lazily created in a couple of accounting flows, so
--   most live lines have no service record and the gateway has nothing to manage.
--   This creates one service record per line that lacks one, and a trigger so every
--   new line gets one going forward.
--
-- Safe / additive
--   * Nothing references client_services except the router's device_commands FK;
--     bills and billing do NOT depend on it.
--   * No side-effect triggers run on a client_services insert except
--     client_services_device_guard, which only fires when device_id is set. We
--     insert device_id = NULL, so it does not block.
--   * Only rows are INSERTED, and only for clients that have no client_services row
--     yet (matched by client_id), so the pre-existing rows are untouched and no
--     duplicates are created.
--
-- NOT done here (separate, reviewed data step, because it needs the live routers):
--   * device_id  — which CCR hosts each line (from the PPPoE-name cross-reference).
--   * group_code — G1 vs G2 per line (defaults to 'G1' here; the ~31 lines actually
--                  on a G2-* profile are flipped to 'G2' in that data step).
--   * plan_profile_map rows per device (G1 and G2), which are device-specific data.
--
-- status maps clients -> client_services' allowed vocabulary
-- (pending/active/suspended/terminated/cancelled): terminated install -> 'terminated';
-- else account Active -> 'active'; else installed-but-inactive -> 'suspended';
-- else -> 'pending'. Only 'active' rows are checked by router_drift's "missing
-- secret" rule, so suspended/terminated/pending lines never raise false drift.

begin;

-- 1) One-time backfill: one service record per line that has none.
insert into public.client_services
  (tenant_id, client_id, pppoe_name, plan_id, status, installation_status, install_date)
select
  c.tenant_id,
  c.id,
  nullif(btrim(c.pppoe_name), ''),
  (select ip.id from public.internet_plans ip
    where ip.tenant_id = c.tenant_id and ip.plan_name = c.plan_name
    limit 1),
  case
    when lower(coalesce(c.installation_status, '')) = 'terminated' then 'terminated'
    when lower(coalesce(c.account_status, '')) = 'active' then 'active'
    when lower(coalesce(c.installation_status, '')) = 'installed' then 'suspended'
    else 'pending'
  end,
  c.installation_status,
  c.install_date
from public.clients c
where c.tenant_id is not null
  and not exists (
    select 1 from public.client_services cs where cs.client_id = c.id
  );

-- 2) Keep it in sync: create the service record when a new line is added.
create or replace function public.ensure_client_service()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if not exists (select 1 from public.client_services cs where cs.client_id = NEW.id) then
    insert into public.client_services
      (tenant_id, client_id, pppoe_name, plan_id, status, installation_status, install_date)
    values (
      NEW.tenant_id,
      NEW.id,
      nullif(btrim(NEW.pppoe_name), ''),
      (select ip.id from public.internet_plans ip
        where ip.tenant_id = NEW.tenant_id and ip.plan_name = NEW.plan_name
        limit 1),
      case
        when lower(coalesce(NEW.installation_status, '')) = 'terminated' then 'terminated'
        when lower(coalesce(NEW.account_status, '')) = 'active' then 'active'
        when lower(coalesce(NEW.installation_status, '')) = 'installed' then 'suspended'
        else 'pending'
      end,
      NEW.installation_status,
      NEW.install_date
    );
  end if;
  return NEW;
end;
$$;

drop trigger if exists clients_ensure_service on public.clients;
create trigger clients_ensure_service
  after insert on public.clients
  for each row
  execute function public.ensure_client_service();

commit;
