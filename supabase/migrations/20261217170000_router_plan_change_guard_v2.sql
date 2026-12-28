-- Follow-up to 20261217160000_router_plan_change_guard:
--  * fires on EVERY update (not only "update of plan_id"), so a plan filled in by
--    router_activation_check (runs first: BEFORE triggers go in name order) is checked too;
--  * checks the line's ORIGINAL business (OLD.tenant_id), and a line on a router cannot be moved to
--    another business by a normal user.

create or replace function public.router_plan_change_guard() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if NEW.plan_id is not distinct from OLD.plan_id and NEW.tenant_id is not distinct from OLD.tenant_id then
    return NEW;
  end if;
  if coalesce(NEW.device_id, OLD.device_id) is null then return NEW; end if;
  if auth.uid() is null or coalesce(current_setting('app.bypass_client_guard', true), '') = 'on' then return NEW; end if;
  if not public.tenant_uses_routers(OLD.tenant_id) then return NEW; end if;
  if NEW.tenant_id is distinct from OLD.tenant_id then
    raise exception 'A line on a router cannot be moved to another business.';
  end if;
  if public.has_permission(OLD.tenant_id, 'network') or public.actor_is_payment_staff(auth.uid(), OLD.tenant_id) then
    return NEW;
  end if;
  raise exception 'Only network or accounting staff can change the plan of a line on a router.';
end $$;
revoke execute on function public.router_plan_change_guard() from public, anon, authenticated;

drop trigger if exists client_services_router_plan_guard on public.client_services;
create trigger client_services_router_plan_guard before update on public.client_services
  for each row execute function public.router_plan_change_guard();
