-- Follow-up to 20261209130000 (security review): an application waiting as
-- "Installed - payment pending" may change status only by admin/accounting of that
-- business or the system (no signed-in user) - not the customer, an account holder of
-- the line, or a technician. Job status changes no longer overwrite that status.
drop trigger if exists service_request_installed_unpaid_guard on public.service_requests;
drop trigger if exists service_request_installed_unpaid_replace_guard on public.service_requests;
drop function if exists public.guard_installed_unpaid_replace();

create or replace function public.guard_installed_unpaid_request()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $function$
begin
  if lower(coalesce(OLD.status, '')) = 'installed - payment pending'
     and NEW.status is distinct from OLD.status
     and auth.uid() is not null
     and not exists (
       select 1 from public.tenant_users tu
       join public.clients c on c.tenant_id = tu.tenant_id
       where c.id = OLD.client_id and tu.user_id = auth.uid() and tu.role in ('admin', 'accounting')
     ) then
    raise exception 'This installation is already done and waits for its payment to be verified, so only Accounting can change this application.';
  end if;
  return NEW;
end;
$function$;

create trigger service_request_installed_unpaid_guard
before update of status on public.service_requests
for each row execute function public.guard_installed_unpaid_request();

create or replace function public.repair_record_status_to_request()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $function$
begin
  if NEW.service_request_id is not null and NEW.status is distinct from OLD.status then
    if lower(coalesce(NEW.status, '')) ~ '(complete|resolved|done|fixed)'
       and NEW.job_type = 'installation'
       and not exists (
         select 1 from public.payment_submissions s
         where s.service_request_id = NEW.service_request_id and s.status = 'Verified'
       ) then
      update public.service_requests set status = 'Installed - payment pending', updated_at = now()
      where id = NEW.service_request_id
        and lower(coalesce(status, '')) not in ('cancelled', 'canceled', 'completed');
    else
      -- An installed-but-unpaid application keeps that status; only Accounting moves it on.
      update public.service_requests set status = NEW.status
      where id = NEW.service_request_id
        and lower(coalesce(status, '')) <> 'installed - payment pending';
    end if;
  end if;
  return NEW;
end;
$function$;
