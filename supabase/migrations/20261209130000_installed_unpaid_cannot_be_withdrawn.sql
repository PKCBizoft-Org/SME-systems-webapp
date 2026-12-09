-- Follow-up to 20261209120000 (security review): once the technician has finished the
-- installation, the customer can no longer cancel or replace that application, so the
-- pending installation-fee payment stays in Accounting's queue. Staff can still reject it.
create or replace function public.guard_installed_unpaid_request()
returns trigger
language plpgsql
set search_path to 'public'
as $function$
begin
  if lower(coalesce(OLD.status, '')) = 'installed - payment pending'
     and NEW.status is distinct from OLD.status
     and lower(coalesce(NEW.status, '')) in ('cancelled', 'canceled')
     and current_user in ('authenticated', 'anon')
     and not exists (
       select 1 from public.tenant_users tu
       join public.clients c on c.tenant_id = tu.tenant_id
       where c.id = OLD.client_id and tu.user_id = auth.uid() and tu.role in ('admin', 'accounting')
     ) then
    raise exception 'Your installation is already done, so this application can no longer be cancelled. Please settle the installation fee or contact us.';
  end if;
  return NEW;
end;
$function$;

drop trigger if exists service_request_installed_unpaid_guard on public.service_requests;
create trigger service_request_installed_unpaid_guard
before update of status on public.service_requests
for each row execute function public.guard_installed_unpaid_request();

-- submit_plan_purchase_v2 replaces an earlier application by cancelling it as the definer
-- (current_user is not 'authenticated'), so guard that path too.
create or replace function public.guard_installed_unpaid_replace()
returns trigger
language plpgsql
set search_path to 'public'
as $function$
begin
  if lower(coalesce(OLD.status, '')) = 'installed - payment pending'
     and lower(coalesce(NEW.status, '')) in ('cancelled', 'canceled')
     and auth.uid() is not null
     and exists (select 1 from public.clients c where c.id = OLD.client_id and c.user_id = auth.uid()) then
    raise exception 'Your installation is already done, so this application can no longer be cancelled. Please settle the installation fee or contact us.';
  end if;
  return NEW;
end;
$function$;

drop trigger if exists service_request_installed_unpaid_replace_guard on public.service_requests;
create trigger service_request_installed_unpaid_replace_guard
before update of status on public.service_requests
for each row execute function public.guard_installed_unpaid_replace();
