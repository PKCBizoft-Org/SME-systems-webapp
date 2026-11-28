-- Plan changes (upgrade or downgrade) no longer take money upfront.
--   1. The customer REQUESTS a plan in the app (request_plan_change): status 'Awaiting Approval'.
--   2. Accounting/admin approves or declines on the web (review_plan_change_as).
--   3. Approved: it takes effect at the NEXT billing, i.e. the day after the last
--      billed period ends (or right away when that day has passed, so the next bill
--      that comes out already uses the new price). A bill that is already out keeps
--      the old plan's price, paid or not. The daily job switches the plan on that day.
-- New customers keep the install-fee application (submit_plan_purchase_v2).

alter table public.service_requests
  add column if not exists reviewed_by uuid,
  add column if not exists reviewed_at timestamptz,
  add column if not exists review_note text;

-- ------------------------------------------------------------ 1. customer asks
create or replace function public.request_plan_change(p_client_id uuid, p_requested_plan text)
returns uuid
language plpgsql
security definer
set search_path to 'public'
as $fn$
declare
  v_user uuid := auth.uid();
  cl public.clients%rowtype;
  v_plan text := btrim(coalesce(p_requested_plan, ''));
  v_price numeric;
  v_count integer;
  v_id uuid;
begin
  if v_user is null then
    raise exception 'You must be signed in.';
  end if;

  select * into cl from public.clients where id = p_client_id and user_id = v_user;
  if not found then
    raise exception 'Customer account not found.';
  end if;

  if lower(coalesce(cl.account_status, '')) <> 'active'
     or lower(coalesce(cl.installation_status, '')) not in ('installed', 'completed', 'done') then
    raise exception 'Plan changes are for installed customers. New customers apply with the installation fee.';
  end if;

  select count(*), min(ip.price) into v_count, v_price
  from public.internet_plans ip
  where ip.tenant_id = cl.tenant_id and ip.plan_name = v_plan and ip.active = true;
  if v_count = 0 or v_price is null then
    raise exception 'Selected plan is not available.';
  end if;
  if v_count > 1 then
    raise exception 'Multiple active plans with the same name exist for this business.';
  end if;

  if btrim(coalesce(cl.plan_name, '')) = v_plan then
    raise exception 'This is already your current plan.';
  end if;

  if exists (
    select 1 from public.service_requests sr
    where sr.client_id = cl.id and sr.request_type = 'plan_change'
      and lower(coalesce(sr.status, '')) in ('awaiting approval', 'payment pending', 'pending', 'processing', 'scheduled')
  ) then
    raise exception 'You already have a plan change waiting. Withdraw it first if you want a different plan.';
  end if;

  -- payment_method stays null, so no payment submission is created.
  insert into public.service_requests (
    user_id, client_id, request_type, requested_plan, requested_amount, description, status
  ) values (
    v_user, cl.id, 'plan_change', v_plan, v_price,
    format('Customer asked to change from %s to %s. Takes effect at the next billing once approved.',
           coalesce(cl.plan_name, 'no plan'), v_plan),
    'Awaiting Approval'
  )
  returning id into v_id;

  perform public.push_billing_staff(
    cl.tenant_id, 'Plan change request',
    format('%s wants to switch from %s to %s. Review it in Accounting > Plan changes.',
           coalesce(cl.customer_name, 'A customer'), coalesce(cl.plan_name, 'no plan'), v_plan)
  );

  return v_id;
end;
$fn$;

revoke execute on function public.request_plan_change(uuid, text) from public, anon;
grant execute on function public.request_plan_change(uuid, text) to authenticated;

-- Old app versions paid the new plan upfront here; that flow is closed.
create or replace function public.submit_plan_purchase(
  p_client_id uuid, p_requested_plan text, p_amount numeric, p_payment_mode text, p_payment_method text,
  p_reference_number text default null, p_bank_name text default null, p_bank_account_name text default null,
  p_bank_account_number text default null, p_gcash_mobile text default null, p_payment_date date default null,
  p_payment_proof_path text default null, p_replace_service_request_id uuid default null
)
returns uuid
language plpgsql
security definer
set search_path to 'public'
as $fn$
begin
  raise exception 'Please update the PKC NetLink app. Plan changes are now a request that Accounting approves, with nothing to pay upfront.';
end;
$fn$;

-- ------------------------------------------------------------ 2. staff review
create or replace function public.list_plan_change_requests()
returns table (
  id uuid, client_id uuid, customer_name text, account_id text, mobile_number text,
  current_plan text, current_price numeric, requested_plan text, requested_amount numeric,
  status text, created_at timestamptz, effective_at timestamptz, reviewed_at timestamptz,
  review_note text, paid_upfront boolean
)
language sql
stable
security definer
set search_path to 'public'
as $fn$
  select sr.id, sr.client_id, c.customer_name, c.account_id, c.mobile_number,
         c.plan_name,
         (select ip.price from public.internet_plans ip
           where ip.tenant_id = c.tenant_id and ip.plan_name = c.plan_name
           order by ip.active desc, ip.id limit 1),
         sr.requested_plan, sr.requested_amount, sr.status, sr.created_at, sr.effective_at,
         sr.reviewed_at, sr.review_note,
         sr.payment_method is not null
  from public.service_requests sr
  join public.clients c on c.id = sr.client_id
  where sr.request_type = 'plan_change'
    and lower(coalesce(c.installation_status, '')) in ('installed', 'completed', 'done', 'terminated')
    and public.actor_is_payment_staff(auth.uid(), c.tenant_id)
  order by sr.created_at desc
  limit 300;
$fn$;

revoke execute on function public.list_plan_change_requests() from public, anon;
grant execute on function public.list_plan_change_requests() to authenticated;

create or replace function public.review_plan_change_as(
  p_request_id uuid, p_actor uuid, p_approve boolean, p_note text default null
)
returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $fn$
declare
  req public.service_requests%rowtype;
  cl public.clients%rowtype;
  v_effective timestamptz;
  v_note text := nullif(btrim(coalesce(p_note, '')), '');
  v_email text;
  v_activated integer := 0;
begin
  select * into req from public.service_requests
  where id = p_request_id and request_type = 'plan_change'
  for update;
  if not found then
    raise exception 'Plan change request not found.';
  end if;

  select * into cl from public.clients where id = req.client_id;

  if not public.actor_is_payment_staff(p_actor, cl.tenant_id) then
    raise exception 'Only accounting or admin staff can review plan changes.';
  end if;
  if cl.user_id = p_actor then
    raise exception 'You cannot review a plan change for your own account.';
  end if;
  if lower(coalesce(req.status, '')) <> 'awaiting approval' then
    raise exception 'This request is no longer waiting for review (%).', req.status;
  end if;

  select email into v_email from auth.users where id = p_actor;

  if not coalesce(p_approve, false) then
    if v_note is null then
      raise exception 'Tell the customer why the plan change is declined.';
    end if;
    -- 'Declined' (not 'Rejected') so the generic "was cancelled" push does not fire too.
    update public.service_requests
    set status = 'Declined', reviewed_by = p_actor, reviewed_at = now(), review_note = v_note
    where id = req.id;
    insert into public.audit_log (tenant_id, client_id, changed_by_email, field_name, old_value, new_value)
    values (cl.tenant_id, cl.id, coalesce(v_email, 'Unknown'), 'plan_change_declined', coalesce(cl.plan_name, ''), req.requested_plan || ': ' || v_note);
    if cl.user_id is not null then
      perform public.team_push(cl.user_id, 'Plan change not approved',
        format('Your request to switch to %s was not approved: %s', req.requested_plan, v_note));
    end if;
    return jsonb_build_object('approved', false, 'customer_name', cl.customer_name, 'plan', req.requested_plan);
  end if;

  if not exists (
    select 1 from public.internet_plans ip
    where ip.tenant_id = cl.tenant_id and ip.plan_name = req.requested_plan and ip.active = true
  ) then
    raise exception 'Plan % is no longer offered. Decline this request instead.', req.requested_plan;
  end if;

  -- The next billing: the day after the last billed period. A bill already out keeps its price.
  select (max(b.billing_period_end) + 1)::timestamptz into v_effective
  from public.billing b
  where b.client_id = cl.id
    and coalesce(b.bill_type, 'Monthly') = 'Monthly'
    and lower(coalesce(b.status, '')) not in ('cancelled', 'canceled', 'void')
    and b.billing_period_end is not null;
  if v_effective is null or v_effective < now() then
    v_effective := now();
  end if;

  update public.service_requests
  set status = 'Scheduled', effective_at = v_effective, payment_mode = 'Approval',
      reviewed_by = p_actor, reviewed_at = now(), review_note = v_note
  where id = req.id;

  insert into public.audit_log (tenant_id, client_id, changed_by_email, field_name, old_value, new_value)
  values (cl.tenant_id, cl.id, coalesce(v_email, 'Unknown'), 'plan_change_approved', coalesce(cl.plan_name, ''),
          req.requested_plan || ' from ' || to_char(v_effective at time zone 'Asia/Manila', 'YYYY-MM-DD'));

  if v_effective <= now() then
    v_activated := public.activate_due_scheduled_plan_changes();
  elsif cl.user_id is not null then
    perform public.team_push(cl.user_id, 'Plan change approved',
      format('You move to %s from %s. Your next bill uses the new price.',
             req.requested_plan, to_char(v_effective at time zone 'Asia/Manila', 'Mon FMDD')));
  end if;

  return jsonb_build_object(
    'approved', true, 'customer_name', cl.customer_name, 'plan', req.requested_plan,
    'effective_at', v_effective, 'active_now', v_effective <= now()
  );
end;
$fn$;

revoke execute on function public.review_plan_change_as(uuid, uuid, boolean, text) from public, anon, authenticated;
grant execute on function public.review_plan_change_as(uuid, uuid, boolean, text) to service_role;

-- ------------------------------------------------- 3. switching on the day
-- Same as before, except approved requests (payment_mode 'Approval') need no payment.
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

    if v_request.payment_mode is distinct from 'Approval' then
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
    where ip.tenant_id = (select c.tenant_id from public.clients c where c.id = v_request.client_id)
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
    -- Billing reads clients.plan_name; the service record is updated when there is one.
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
