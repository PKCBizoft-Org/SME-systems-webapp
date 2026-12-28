-- Security follow-up: a plan_id change on a line that is on a router is refused unless the caller is
-- trusted (system/cron with no user, network staff, payment staff, or a SECURITY DEFINER flow that set
-- app.bypass_client_guard). Closes the "suspend, change plan, re-activate" path around the
-- change_profile trust check. Businesses without routers are not affected.

create or replace function public.router_plan_change_guard() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if NEW.plan_id is not distinct from OLD.plan_id then return NEW; end if;
  if coalesce(NEW.device_id, OLD.device_id) is null then return NEW; end if;
  if auth.uid() is null or coalesce(current_setting('app.bypass_client_guard', true), '') = 'on' then return NEW; end if;
  if not public.tenant_uses_routers(NEW.tenant_id) then return NEW; end if;
  if public.has_permission(NEW.tenant_id, 'network') or public.actor_is_payment_staff(auth.uid(), NEW.tenant_id) then
    return NEW;
  end if;
  raise exception 'Only network or accounting staff can change the plan of a line on a router.';
end $$;
revoke execute on function public.router_plan_change_guard() from public, anon, authenticated;

drop trigger if exists client_services_router_plan_guard on public.client_services;
create trigger client_services_router_plan_guard before update of plan_id on public.client_services
  for each row execute function public.router_plan_change_guard();
