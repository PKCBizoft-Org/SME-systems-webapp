-- Staff "Add line" saved every new line twice (found 2026-12-24). Since 20261218130000 the trigger
-- clients_ensure_service creates the service line as soon as the customer record is saved, and
-- admin_add_line_as then inserted another one. So the router got the same command twice when the
-- installation was finished, and an application on such a line was refused ("Application needs
-- exactly one pending service line").
--
-- Only the statement that saves the service line changed.
create or replace function public.admin_add_line_as(
  p_actor uuid, p_client uuid, p_label text, p_area text, p_address text, p_plan text, p_billing_day int)
returns jsonb language plpgsql security definer set search_path to 'public' as $$
declare
  src public.clients%rowtype;
  v_new public.clients%rowtype;
  v_plan_id uuid;
  v_job_id uuid;
  v_today date := public.today_ph();
  v_email text;
begin
  select * into src from public.clients where id = p_client;
  if not found then raise exception 'Customer not found.'; end if;
  if not public.actor_is_tenant_role(p_actor, src.tenant_id, array['admin', 'accounting']) then
    raise exception 'Only admin or accounting staff can add a line.';
  end if;
  if p_plan is not null then
    select id into v_plan_id
    from public.internet_plans
    where tenant_id = src.tenant_id and plan_name = p_plan
    order by active desc, id
    limit 1;
    if v_plan_id is null then
      raise exception 'Choose a plan from the list.';
    end if;
  end if;
  if p_billing_day is not null and (p_billing_day < 1 or p_billing_day > 28) then
    raise exception 'Billing day must be between 1 and 28.';
  end if;

  insert into public.clients (tenant_id, customer_name, mobile_number, email, user_id,
    referred_by_client_id, referred_by_staff_id, account_holder_id, line_label, area, address,
    plan_name, billing_day, installation_status, account_status, login_from_link)
  values (src.tenant_id, src.customer_name, src.mobile_number, src.email, src.user_id,
    null, null, coalesce(src.account_holder_id, src.id),
    nullif(btrim(coalesce(p_label, '')), ''), nullif(btrim(coalesce(p_area, '')), ''),
    nullif(btrim(coalesce(p_address, '')), ''), p_plan, p_billing_day, 'For installation', 'Inactive',
    src.user_id is not null)
  returning * into v_new;

  -- clients_ensure_service already made the line when the record above was saved: fill that one in.
  update public.client_services
  set plan_id = v_plan_id, status = 'pending', installation_status = 'For installation'
  where client_id = v_new.id;
  if not found then
    insert into public.client_services (tenant_id, client_id, plan_id, status, installation_status)
    values (src.tenant_id, v_new.id, v_plan_id, 'pending', 'For installation');
  end if;

  insert into public.repair_records (
    client_id, repair_date, problem_description, status, job_type, latitude, longitude
  ) values (
    v_new.id, v_today,
    'New line installation: ' || coalesce(nullif(btrim(coalesce(p_plan, '')), ''), 'internet plan')
      || case when nullif(btrim(coalesce(p_label, '')), '') is not null
              then ' (' || btrim(p_label) || ')' else '' end
      || case when nullif(btrim(coalesce(p_area, '')), '') is not null
              then ' at ' || btrim(p_area) else '' end,
    'Pending', 'installation', src.latitude, src.longitude
  )
  returning id into v_job_id;

  -- No Installation Fee bill here: the customer pays the install fee through the app
  -- (plan application), and verify_payment_submission_as links that payment to this job.
  -- A bill here as well would charge the fee twice.

  select email into v_email from auth.users where id = p_actor;
  insert into public.audit_log (tenant_id, client_id, changed_by_email, field_name, old_value, new_value)
  values (src.tenant_id, v_new.id, coalesce(v_email, 'Unknown'), 'line_added', src.account_id,
          'New line ' || v_new.account_id || ' for ' || coalesce(src.customer_name, src.account_id));
  return jsonb_build_object('id', v_new.id, 'account_id', v_new.account_id, 'job_id', v_job_id);
end;
$$;
revoke execute on function public.admin_add_line_as(uuid, uuid, text, text, text, text, int) from public, anon, authenticated;
grant execute on function public.admin_add_line_as(uuid, uuid, text, text, text, text, int) to service_role;
