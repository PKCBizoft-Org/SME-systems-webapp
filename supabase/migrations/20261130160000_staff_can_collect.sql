-- Double access: a technician (or inventory staff) can also collect cash with the
-- same account, instead of a second "collector" login. Only admins change it
-- (through /api/admin/user-action; tenant_users has no write policies).
-- Every collector check in the database goes through actor_is_collector, so this
-- one function is enough. The rule "nobody verifies cash they collected" is keyed
-- on collected_by, not the role, so it still holds.

alter table public.tenant_users add column if not exists can_collect boolean not null default false;

create or replace function public.actor_is_collector(p_actor uuid, p_tenant uuid)
returns boolean
language sql
stable
security definer
set search_path to 'public'
as $function$
  select exists (
    select 1 from public.tenant_users tu
    where tu.user_id = p_actor
      and tu.tenant_id = p_tenant
      and (tu.role = 'collector' or (tu.can_collect and tu.role in ('technician', 'inventory')))
  );
$function$;
revoke execute on function public.actor_is_collector(uuid, uuid) from public, anon;
