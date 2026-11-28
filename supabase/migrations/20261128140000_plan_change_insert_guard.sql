-- Security fix for plan changes by approval: customers may insert their own
-- service_requests (repair tickets), so without this a customer could insert a
-- plan_change row already marked 'Scheduled' / payment_mode 'Approval' and the
-- daily job would switch their plan with no staff review.
--   1. Customers cannot insert plan_change rows or review fields directly; plan
--      changes only come in through the security-definer functions.
--   2. Activation of an approval-based change also requires a staff reviewer.

create or replace function public.guard_service_request_insert()
returns trigger
language plpgsql
set search_path to 'public'
as $fn$
begin
  if current_user in ('authenticated', 'anon') and not public.user_is_global_admin() then
    if NEW.request_type = 'plan_change' then
      raise exception 'Plan changes are requested from the Plan & Bills screen.';
    end if;
    if NEW.reviewed_by is not null or NEW.reviewed_at is not null or NEW.review_note is not null
       or NEW.payment_mode = 'Approval' or NEW.effective_at is not null then
      raise exception 'These request details are set by staff.';
    end if;
  end if;
  return NEW;
end;
$fn$;

drop trigger if exists service_request_customer_insert_guard on public.service_requests;
create trigger service_request_customer_insert_guard
  before insert on public.service_requests
  for each row execute function public.guard_service_request_insert();

create or replace function public.activate_due_scheduled_plan_changes()
returns integer
language plpgsql
security definer
set search_path to 'public'
as $fn$
declare
  v_count integer := 0;
  v_request public.service_requests%rowtype;
  v_plan_id uuid;
  v_tenant uuid;
  v_service public.client_services%rowtype;
  v_total_paid numeric := 0;
  v_user uuid;
begin
  for v_request in
    select sr.*
    from public.service_requests sr
    where sr.request_type = 'plan_change'
      and lower(coalesce(sr.status, '')) = 'scheduled'
      and sr.effective_at is not null
      and sr.effective_at <= now()
    order by sr.effective_at asc
    for update skip locked
  loop
    if v_request.requested_plan is null then
      continue;
    end if;

    select c.tenant_id into v_tenant from public.clients c where c.id = v_request.client_id;

    if v_request.payment_mode = 'Approval' then
      -- Approved without payment: a staff member of that business must have reviewed it.
      if v_request.reviewed_by is null
         or not public.actor_is_payment_staff(v_request.reviewed_by, v_tenant) then
        continue;
      end if;
    else
      if v_request.requested_amount is null or v_request.requested_amount <= 0 then
        continue;
      end if;
      select coalesce(sum(case when p.amount_paid > 0 then p.amount_paid else 0 end), 0)
      into v_total_paid
      from public.payments p
      where p.service_request_id = v_request.id;
      if v_total_paid < v_request.requested_amount then
        continue;
      end if;
    end if;

    select ip.id into v_plan_id
    from public.internet_plans ip
    where ip.tenant_id = v_tenant
      and ip.plan_name = v_request.requested_plan
      and ip.active = true
    limit 1;
    if v_plan_id is null then
      continue;
    end if;

    select * into v_service
    from public.client_services cs
    where cs.client_id = v_request.client_id
    order by cs.created_at desc
    limit 1
    for update;
    if found then
      update public.client_services
      set plan_id = v_plan_id, status = 'active', started_at = coalesce(started_at, now()),
          ended_at = null, updated_at = now()
      where id = v_service.id;
    end if;

    update public.clients set plan_name = v_request.requested_plan where id = v_request.client_id;

    update public.service_requests set status = 'Completed', updated_at = now() where id = v_request.id;

    select user_id into v_user from public.clients where id = v_request.client_id;
    if v_user is not null then
      perform public.team_push(v_user, 'Your new plan is active',
        format('You are now on %s. Your next bill uses the new price. Thank you!', v_request.requested_plan));
    end if;

    v_count := v_count + 1;
  end loop;

  return v_count;
end;
$fn$;
