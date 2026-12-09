-- PKC 2026-12-09:
-- 1. A new customer's application (plan + installation fee) opens the installation job
--    as soon as it is submitted, so the technician can install (and collect cash) before
--    accounting verifies the payment. Verifying later just records the payment.
-- 2. A new sign-up's Service Area is "Barangay, Town" (purok goes in the address), not the purok.

-- ------------------------------------------------------------------
-- 1a. Submitted application -> installation job (and the service row the job finish updates)
-- ------------------------------------------------------------------
create or replace function public.open_install_job_on_application()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  req public.service_requests%rowtype;
  cl public.clients%rowtype;
  v_job uuid;
begin
  if NEW.service_request_id is null or lower(coalesce(NEW.status, '')) <> 'pending' then
    return NEW;
  end if;

  select * into req from public.service_requests where id = NEW.service_request_id;
  if not found or coalesce(req.request_type, '') <> 'plan_change'
     or lower(coalesce(req.status, '')) in ('cancelled', 'canceled', 'completed') then
    return NEW;
  end if;

  select * into cl from public.clients where id = NEW.client_id;
  if not found
     or lower(coalesce(cl.account_status, '')) = 'active'
     or lower(coalesce(cl.installation_status, 'pending')) in ('installed', 'completed', 'done') then
    return NEW;  -- installed customer changing plan: no installation
  end if;

  -- Already has a job for this application (a re-sent payment): nothing to do.
  if exists (select 1 from public.repair_records where service_request_id = req.id) then
    return NEW;
  end if;

  if not exists (select 1 from public.client_services where client_id = cl.id) then
    insert into public.client_services (tenant_id, client_id, status, installation_status)
    values (cl.tenant_id, cl.id, 'pending', 'For installation');
  end if;

  -- A line added by admin already has an open installation job: link it.
  select r.id into v_job
  from public.repair_records r
  where r.client_id = cl.id
    and r.job_type = 'installation'
    and r.service_request_id is null
    and lower(coalesce(r.status, '')) !~ '(complete|resolved|done|fixed|cancel)'
  order by r.created_at desc
  limit 1;

  if v_job is not null then
    update public.repair_records set service_request_id = req.id where id = v_job;
  else
    insert into public.repair_records (
      client_id, repair_date, problem_description, status, service_request_id,
      job_type, latitude, longitude
    ) values (
      cl.id, current_date,
      'New installation: ' || coalesce(req.requested_plan, 'internet plan')
        || case when req.installation_location_type = 'other' and coalesce(req.installation_area, '') <> ''
                then ' at ' || req.installation_area else '' end,
      'Pending', req.id, 'installation',
      case when req.installation_location_type = 'other' then req.latitude else coalesce(req.latitude, cl.latitude) end,
      case when req.installation_location_type = 'other' then req.longitude else coalesce(req.longitude, cl.longitude) end
    )
    on conflict (service_request_id) where service_request_id is not null do nothing;
  end if;

  return NEW;
exception when others then
  -- Never block the customer's application; admin can still open the job by verifying.
  raise warning 'open_install_job_on_application: %', sqlerrm;
  return NEW;
end;
$function$;

drop trigger if exists payment_submission_open_install_job on public.payment_submissions;
create trigger payment_submission_open_install_job
after insert on public.payment_submissions
for each row execute function public.open_install_job_on_application();

-- ------------------------------------------------------------------
-- 1b. Finishing the job before the payment is verified must not mark the application
--     "Completed" (verification would then refuse it). It waits as "Installed - payment pending".
-- ------------------------------------------------------------------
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
      update public.service_requests set status = NEW.status where id = NEW.service_request_id;
    end if;
  end if;
  return NEW;
end;
$function$;

-- 1c. The plan the customer applied for counts as their plan when the job is finished early.
create or replace function public.installation_needs_plan()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  v_done constant text := '(complete|resolved|done|fixed)';
begin
  if NEW.job_type = 'installation'
     and lower(coalesce(NEW.status, '')) ~ v_done
     and lower(coalesce(OLD.status, '')) !~ v_done
     and not exists (
       select 1 from public.clients c
       where c.id = NEW.client_id and nullif(btrim(c.plan_name), '') is not null
     )
     and not exists (
       select 1 from public.service_requests sr
       where sr.id = NEW.service_request_id and nullif(btrim(sr.requested_plan), '') is not null
     ) then
    raise exception 'This customer has no plan yet, so the account could never be billed. Have the customer choose a plan and pay in the app (Plan & Bills), or ask an admin to set the plan, then finish the installation.';
  end if;
  return NEW;
end;
$function$;

create or replace function public.installation_job_done()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  v_done constant text := '(complete|resolved|done|fixed)';
  v_tenant uuid;
  v_email text;
  v_plan text;
begin
  if NEW.job_type = 'installation'
     and lower(coalesce(NEW.status, '')) ~ v_done
     and lower(coalesce(OLD.status, '')) !~ v_done then

    select nullif(btrim(requested_plan), '') into v_plan
    from public.service_requests where id = NEW.service_request_id;

    perform set_config('app.bypass_client_guard', 'on', true);

    update public.clients
    set installation_status = 'Installed',
        account_status = 'Active',
        plan_name = coalesce(nullif(btrim(plan_name), ''), v_plan),
        install_date = coalesce(install_date, current_date),
        account_id = coalesce(nullif(account_id, ''), 'PKC-' || lpad(nextval('public.client_account_seq')::text, 5, '0')),
        technicians = coalesce(nullif(technicians, ''), NEW.technician)
    where id = NEW.client_id
    returning tenant_id into v_tenant;

    update public.client_services
    set installation_status = 'Installed',
        install_date = coalesce(install_date, current_date),
        technician_user_id = coalesce(technician_user_id, NEW.technician_user_id),
        status = 'active',
        started_at = coalesce(started_at, now()),
        updated_at = now()
    where client_id = NEW.client_id;

    perform set_config('app.bypass_client_guard', 'off', true);

    perform public.award_referral(NEW.client_id);

    select email into v_email from auth.users where id = NEW.technician_user_id;
    insert into public.audit_log (tenant_id, client_id, changed_by_email, field_name, old_value, new_value)
    values (v_tenant, NEW.client_id, coalesce(v_email, 'Unknown'), 'installation_completed', '', coalesce(NEW.problem_description, ''));
  end if;
  return NEW;
end;
$function$;

-- 1d. Customer withdraws the application: its unfinished installation job is cancelled too.
create or replace function public.plan_application_cancelled()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $function$
begin
  if lower(coalesce(NEW.status, '')) in ('cancelled', 'canceled')
     and lower(coalesce(OLD.status, '')) not in ('cancelled', 'canceled') then
    update public.payment_submissions
    set status = 'Rejected', reviewed_at = now(), reject_reason = 'Withdrawn by customer'
    where service_request_id = NEW.id and status = 'Pending';

    update public.repair_records
    set status = 'Cancelled'
    where service_request_id = NEW.id
      and job_type = 'installation'
      and lower(coalesce(status, '')) !~ '(complete|resolved|done|fixed|cancel)';
  end if;
  return NEW;
end;
$function$;

-- 1e. Push wording: "payment confirmed" only when it really is.
create or replace function public.notify_installation_open()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  v_customer uuid;
  v_name text;
  v_area text;
  v_tech uuid;
  v_paid boolean := NEW.service_request_id is not null and exists (
    select 1 from public.payment_submissions s
    where s.service_request_id = NEW.service_request_id and s.status = 'Verified');
  v_applied boolean := NEW.service_request_id is not null;
begin
  if NEW.job_type = 'installation' then
    select user_id, customer_name, coalesce(nullif(btrim(area), ''), 'the customer''s address')
      into v_customer, v_name, v_area
    from public.clients where id = NEW.client_id;

    begin
      if v_customer is not null then
        perform public.team_push(
          v_customer,
          case when v_paid then 'Request sent to the technicians' else 'Installation scheduled' end,
          case when v_paid
            then 'Your payment is confirmed and your installation request is now with our technicians. Please wait a short while for one to accept it.'
            when v_applied
            then 'Your application is now with our technicians. One will contact you before visiting.'
            else 'Your new line is now with our technicians. One will contact you before visiting.'
          end
        );
      end if;
    exception when others then
      null;
    end;

    begin
      for v_tech in
        select tu.user_id
        from public.tenant_users tu
        join public.clients c on c.tenant_id = tu.tenant_id
        where c.id = NEW.client_id and tu.role = 'technician'
      loop
        perform public.team_push(
          v_tech,
          'New installation job',
          case when v_paid then 'Payment confirmed for '
               when v_applied then 'New application (payment not verified yet) for '
               else 'New line for ' end
            || coalesce(v_name, 'a customer') || ' (' || v_area || '). Open Jobs to accept it.'
        );
      end loop;
    exception when others then
      null;
    end;
  end if;
  return NEW;
exception when others then
  return NEW;
end;
$function$;

-- ------------------------------------------------------------------
-- 2. Sign-up Service Area = "Barangay, Town"; address = "Purok, Barangay, Town, Province"
-- ------------------------------------------------------------------
create or replace function public.signup_area_text(p_uid uuid, p_full boolean)
returns text
language sql
stable
security definer
set search_path to 'public'
as $function$
  select nullif(array_to_string(array_remove(array[
           case when p_full then nullif(btrim(up.purok), '') end,
           (select btrim(name) from public.ph_locations where code = up.barangay_code),
           (select btrim(name) from public.ph_locations where code = up.city_municipality_code),
           case when p_full then (select btrim(name) from public.ph_locations where code = up.province_code) end
         ], null), ', '), '')
  from public.user_profiles up
  where up.user_id = p_uid;
$function$;

revoke all on function public.signup_area_text(uuid, boolean) from public, anon, authenticated;

-- create_customer_client: same as live (20261130210000) except area/address.
create or replace function public.create_customer_client(p_uid uuid)
returns uuid
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  v_id uuid;
  v_role text;
  v_email text;
  v_meta jsonb;
  v_mobile text;
  v_referrer uuid;
  v_ref_tenant uuid;
  v_staff uuid;
  v_chosen uuid;
  v_tenant uuid;
  v_pick text;
  up public.user_profiles%rowtype;
begin
  select id into v_id from public.clients where user_id = p_uid limit 1;
  if v_id is not null then
    return v_id;
  end if;

  select role into v_role from public.profiles where id = p_uid;
  if coalesce(v_role, 'customer') <> 'customer' then
    return null;
  end if;

  select email, raw_user_meta_data into v_email, v_meta from auth.users where id = p_uid;
  select * into up from public.user_profiles where user_id = p_uid;

  v_mobile := coalesce(nullif(btrim(up.mobile_number), ''), nullif(btrim(v_meta ->> 'mobile_number'), ''));

  if up.user_id is not null and up.mobile_number is null and v_mobile is not null then
    update public.user_profiles set mobile_number = v_mobile where user_id = p_uid;
  end if;

  v_pick := nullif(btrim(coalesce(v_meta ->> 'business', '')), '');
  if v_pick is not null then
    select t.id into v_chosen
    from public.tenants t
    where t.listed and (lower(t.slug) = lower(v_pick) or t.id::text = v_pick)
    limit 1;
  end if;

  select c.id, c.tenant_id into v_referrer, v_ref_tenant
  from public.clients c
  where nullif(btrim(v_meta ->> 'referral_code'), '') is not null
    and upper(c.referral_code) = upper(btrim(v_meta ->> 'referral_code'))
  limit 1;

  if v_referrer is null and nullif(btrim(v_meta ->> 'referral_code'), '') is not null then
    select o.user_id, o.tenant_id into v_staff, v_ref_tenant from public.staff_code_owner(v_meta ->> 'referral_code') o;
  end if;

  if (v_referrer is not null or v_staff is not null) and v_chosen is not null and v_ref_tenant <> v_chosen then
    v_referrer := null;
    v_staff := null;
    v_ref_tenant := null;
  end if;

  v_tenant := coalesce(
    v_ref_tenant,
    v_chosen,
    (select t.id from public.tenants t where t.listed order by t.name limit 1)
  );

  if v_tenant is null then
    raise exception 'No business is open for sign-ups right now.';
  end if;

  insert into public.clients (
    tenant_id, user_id, customer_name, email, mobile_number,
    area, address, account_status, installation_status, referred_by_client_id, referred_by_staff_id
  ) values (
    v_tenant, p_uid,
    coalesce(nullif(btrim(up.full_name), ''), split_part(v_email, '@', 1)),
    v_email, v_mobile,
    coalesce(public.signup_area_text(p_uid, false), up.purok),
    coalesce(public.signup_area_text(p_uid, true), up.purok),
    'Inactive', 'Pending', v_referrer, v_staff
  )
  returning id into v_id;

  return v_id;
end;
$function$;

-- Fix the sign-ups that already got the purok as their Service Area.
do $$
begin
  perform set_config('app.bypass_client_guard', 'on', true);
  update public.clients c
  set area = coalesce(public.signup_area_text(c.user_id, false), c.area),
      address = case when btrim(coalesce(c.address, '')) = btrim(up.purok)
                     then coalesce(public.signup_area_text(c.user_id, true), c.address)
                     else c.address end
  from public.user_profiles up
  where up.user_id = c.user_id
    and nullif(btrim(up.purok), '') is not null
    and btrim(coalesce(c.area, '')) = btrim(up.purok)
    and up.barangay_code is not null and up.city_municipality_code is not null;
  perform set_config('app.bypass_client_guard', 'off', true);
end $$;
