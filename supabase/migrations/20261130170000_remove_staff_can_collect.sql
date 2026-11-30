-- PKC decided (2026-11-30) to keep separate accounts for technicians who also
-- collect (one role per account, simpler app screens). This undoes
-- 20261130160000_staff_can_collect: collectors are only the 'collector' role again.
-- Nobody had can_collect turned on.

create or replace function public.actor_is_collector(p_actor uuid, p_tenant uuid)
returns boolean
language sql
stable
security definer
set search_path to 'public'
as $function$
  select exists (
    select 1 from public.tenant_users tu
    where tu.user_id = p_actor and tu.tenant_id = p_tenant and tu.role = 'collector'
  );
$function$;
revoke execute on function public.actor_is_collector(uuid, uuid) from public, anon;

alter table public.tenant_users drop column if exists can_collect;
