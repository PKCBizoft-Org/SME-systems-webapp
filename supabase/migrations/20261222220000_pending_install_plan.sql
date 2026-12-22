-- Populate only the service row belonging to a newly submitted installation.
create function public.sync_pending_install_plan() returns trigger
language plpgsql security definer set search_path='' as $$
declare req public.service_requests; plan uuid; matches integer; line_id uuid; client_tenant uuid;
begin
 if lower(coalesce(new.status,'')) <> 'pending' or new.service_request_id is null then return new; end if;
 select * into req from public.service_requests where id=new.service_request_id;
 if not found or req.request_type <> 'plan_change' or req.client_id is distinct from new.client_id then return new; end if;
 select tenant_id into client_tenant from public.clients
 where id=new.client_id and lower(coalesce(account_status,'')) <> 'active'
   and lower(coalesce(installation_status,'')) not in ('installed','completed','done');
 if not found then return new; end if;
 select count(*), (array_agg(id))[1] into matches,plan from public.internet_plans
 where tenant_id=client_tenant and active and plan_name=btrim(req.requested_plan);
 if matches <> 1 then raise exception 'Selected plan is unavailable or ambiguous.'; end if;
 if (select count(*) from public.client_services where client_id=new.client_id
     and tenant_id=client_tenant and lower(coalesce(installation_status,'pending')) in ('pending','for installation')) <> 1
 then raise exception 'Application needs exactly one pending service line.'; end if;
 select id into line_id from public.client_services where client_id=new.client_id
   and tenant_id=client_tenant and lower(coalesce(installation_status,'pending')) in ('pending','for installation');
 update public.client_services set plan_id=plan, updated_at=now() where id=line_id;
 return new;
end $$;
revoke all on function public.sync_pending_install_plan() from public,anon,authenticated;
create trigger zz_sync_pending_install_plan after insert on public.payment_submissions
 for each row execute function public.sync_pending_install_plan();


