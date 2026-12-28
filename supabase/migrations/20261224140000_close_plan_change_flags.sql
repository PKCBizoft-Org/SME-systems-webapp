-- When a plan change cannot reach the router by itself (no speed set for that plan, or changed by someone
-- without router rights), a "Plan changed, press Change profile" flag (router_profile_missing) opens on the
-- Fraud & ops signals page. Nothing ever closed it, so it would have stayed there for good.
-- It now closes when the router has the speed of the line's present plan. An older command that finishes
-- late carries another plan's speed and leaves the flag open.
--
-- This function and its trigger existed only in the live database. The part about commands is unchanged.
create or replace function public.resolve_command_signals()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $function$
begin
  update public.ops_signals s
     set status = 'resolved', resolved_at = now(), updated_at = now()
   where s.status = 'open' and s.tenant_id = new.tenant_id
     and ((s.entity_type = 'device_command'
           and s.entity_id in (select c.id from public.device_commands c
                               where c.client_service_id = new.client_service_id and c.id <> new.id))
       or (s.kind = 'router_profile_missing' and s.entity_type = 'client_service'
           and s.entity_id = new.client_service_id
           and exists (select 1 from public.client_services cs
                       join public.plan_profile_map m
                         on m.device_id = cs.device_id and m.plan_id = cs.plan_id and m.group_code = cs.group_code
                       where cs.id = new.client_service_id and m.profile_name = new.desired_profile)));
  return new;
exception when others then
  return new;
end $function$;

revoke all on function public.resolve_command_signals() from public, anon, authenticated;

drop trigger if exists device_commands_resolve on public.device_commands;
create trigger device_commands_resolve
  after update of status on public.device_commands
  for each row when (new.status = 'done' and old.status is distinct from new.status)
  execute function public.resolve_command_signals();
