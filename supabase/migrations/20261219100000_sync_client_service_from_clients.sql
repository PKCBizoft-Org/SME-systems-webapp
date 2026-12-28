-- Keep the gateway's per-line service record (client_services) in step with the
-- customer record (clients) when staff edit it.
--
-- Each line is a `clients` row; `client_services` is the gateway's projection of it
-- (what router_drift / device_commands / the gateway_* RPCs match on). The
-- 20261218130000 migration created one client_services row per line and keeps new
-- lines in sync on INSERT, but editing an existing line's PPPoE name or plan in the
-- customer page only wrote to `clients` -- so the Network tab and the gateway never
-- saw it. This mirrors pppoe_name, plan_id and status onto the line's
-- client_services row whenever they change.
--
-- It deliberately does NOT touch device_id or group_code: those are gateway-side
-- assignments (which core / which uplink) set from the Network tab or at install,
-- and must survive a customer-record edit.
--
-- Fail-safe: the body is wrapped so a problem here can never block the clients edit.

create or replace function public.sync_client_service_from_client()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  begin
    update public.client_services cs set
      pppoe_name = nullif(btrim(NEW.pppoe_name), ''),
      plan_id = (select ip.id from public.internet_plans ip
                  where ip.tenant_id = NEW.tenant_id and ip.plan_name = NEW.plan_name
                  limit 1),
      status = case
        when lower(coalesce(NEW.installation_status, '')) = 'terminated' then 'terminated'
        when lower(coalesce(NEW.account_status, '')) = 'active' then 'active'
        when lower(coalesce(NEW.installation_status, '')) = 'installed' then 'suspended'
        else 'pending'
      end,
      installation_status = NEW.installation_status,
      updated_at = now()
    where cs.client_id = NEW.id;
  exception when others then
    null;
  end;
  return NEW;
end $$;

drop trigger if exists clients_sync_service on public.clients;
create trigger clients_sync_service
  after update of pppoe_name, plan_name, account_status, installation_status on public.clients
  for each row
  execute function public.sync_client_service_from_client();
