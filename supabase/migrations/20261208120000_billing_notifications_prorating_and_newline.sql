-- 1. Mid-month vs End-of-month separation + Prorated first bill
-- 2. New line activation flow (client_services + repair_records installation job + Installation Fee bill)
-- 3. Billing SMS & Email alerts (3 days before due, due day, daily overdue until suspension,
--    suspension/disconnection day, termination day, reconnection day)

-- ------------------------------------------------------------------
-- 1. Separate billing schedule: end_of_month vs mid_month
-- ------------------------------------------------------------------
alter table public.clients
  add column if not exists billing_schedule text not null default 'end_of_month';

do $$ begin
  alter table public.clients
    add constraint clients_billing_schedule_check
    check (billing_schedule in ('end_of_month', 'mid_month'));
exception when duplicate_object then null; end $$;

do $$
begin
  perform set_config('app.bypass_client_guard', 'on', true);
  update public.clients
  set billing_schedule = 'mid_month'
  where due_day is not null
    and due_day between 1 and 27
    and billing_schedule = 'end_of_month';
  perform set_config('app.bypass_client_guard', 'off', true);
end $$;

create or replace function public.set_billing_schedule(
  p_client uuid,
  p_schedule text,
  p_billing_day integer default null,
  p_due_day integer default null
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  cl public.clients%rowtype;
begin
  select * into cl from public.clients where id = p_client;
  if not found or not public.actor_is_payment_staff(auth.uid(), cl.tenant_id) then
    raise exception 'Only accounting or admin staff can change the billing schedule.';
  end if;
  if p_schedule not in ('end_of_month', 'mid_month') then
    raise exception 'Billing schedule must be end_of_month or mid_month.';
  end if;
  if p_billing_day is not null and (p_billing_day < 1 or p_billing_day > 28) then
    raise exception 'Billing day must be between 1 and 28.';
  end if;
  if p_due_day is not null and (p_due_day < 1 or p_due_day > 28) then
    raise exception 'Due day must be between 1 and 28.';
  end if;

  perform set_config('app.bypass_client_guard', 'on', true);
  update public.clients
  set billing_schedule = p_schedule,
      billing_day = coalesce(p_billing_day, billing_day),
      due_day = case
        when p_schedule = 'end_of_month' then null
        else coalesce(p_due_day, due_day, p_billing_day, billing_day, 15)
      end
  where id = p_client;
  perform set_config('app.bypass_client_guard', 'off', true);
end;
$$;
revoke execute on function public.set_billing_schedule(uuid, text, integer, integer) from public, anon;
grant execute on function public.set_billing_schedule(uuid, text, integer, integer) to authenticated, service_role;

-- ------------------------------------------------------------------
-- 2. Complete New Line activation flow (admin_add_line_as)
-- ------------------------------------------------------------------
create or replace function public.admin_add_line_as(
  p_actor uuid, p_client uuid, p_label text, p_area text, p_address text, p_plan text, p_billing_day int)
returns jsonb language plpgsql security definer set search_path to 'public' as $$
declare
  src public.clients%rowtype;
  v_new public.clients%rowtype;
  v_plan_id uuid;
  v_job_id uuid;
  v_install_fee numeric := 0;
  v_bill_id text;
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

  insert into public.client_services (tenant_id, client_id, plan_id, status, installation_status)
  values (src.tenant_id, v_new.id, v_plan_id, 'pending', 'For installation');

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

  v_install_fee := coalesce(public.install_fee(src.tenant_id), 0);
  if v_install_fee > 0 then
    perform pg_advisory_xact_lock(hashtextextended('billing-number:' || src.tenant_id::text, 0));
    v_bill_id := 'SAM-' || lpad((
      coalesce((
        select max(substring(b.bill_id from 5)::bigint)
        from public.billing b
        where b.tenant_id = src.tenant_id and b.bill_id ~ '^SAM-[0-9]+$'
      ), 0) + 1
    )::text, 5, '0');

    insert into public.billing (
      tenant_id, client_id, bill_id, status, bill_type, bill_date, due_date,
      grace_until, disconnect_date, terminate_date,
      amount_due, original_amount, final_amount, billing_cycle
    ) values (
      src.tenant_id, v_new.id, v_bill_id, 'Unpaid', 'Installation Fee', v_today, v_today + 7,
      v_today + 11, v_today + 12, v_today + 22,
      v_install_fee, v_install_fee, v_install_fee, 'One-time'
    );
  end if;

  select email into v_email from auth.users where id = p_actor;
  insert into public.audit_log (tenant_id, client_id, changed_by_email, field_name, old_value, new_value)
  values (src.tenant_id, v_new.id, coalesce(v_email, 'Unknown'), 'line_added', src.account_id,
          'New line ' || v_new.account_id || ' for ' || coalesce(src.customer_name, src.account_id));
  return jsonb_build_object('id', v_new.id, 'account_id', v_new.account_id, 'job_id', v_job_id, 'bill_id', v_bill_id);
end;
$$;

-- ------------------------------------------------------------------
-- 3. run_billing_automation: mid-month vs end-of-month + prorated 1st bill
-- ------------------------------------------------------------------
create or replace function public.run_billing_automation(p_flag_after_days integer default 7)
returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  v_flag_j jsonb;
  v_term_j jsonb;
  v_push record;
  v_today date := public.today_ph();
  c_grace_days constant integer := 4;
  c_disconnect_days constant integer := 5;
  c_terminate_days constant integer := 10;
  v_activated integer := 0;
  v_generated integer := 0;
  v_overdue integer := 0;
  v_flagged integer := 0;
  v_unflagged integer := 0;
  v_released integer := 0;
  v_terminated integer := 0;
  v_new jsonb;
  r record;
begin
  for r in select id from public.tenants loop
    perform pg_advisory_xact_lock(hashtextextended('billing-number:' || r.id::text, 0));
  end loop;

  v_activated := public.activate_due_scheduled_plan_changes();

  with active_clients as (
    select
      c.id as client_id,
      c.tenant_id,
      c.install_date,
      c.billing_schedule,
      least(coalesce(c.billing_day, public.billing_day_for(c.install_date)), 28) as bday,
      least(coalesce(c.due_day, c.billing_day, 15), 28) as dday,
      ip.price
    from public.clients c
    join lateral (
      select p.price from public.internet_plans p
      where p.tenant_id = c.tenant_id and p.plan_name = c.plan_name
      order by p.active desc, p.id
      limit 1
    ) ip on true
    where lower(coalesce(c.account_status, '')) = 'active'
      and lower(coalesce(c.installation_status, '')) in ('installed', 'completed', 'done')
      and c.install_date is not null
  ), cycles as (
    select
      a.client_id,
      a.tenant_id,
      a.install_date,
      a.price,
      case
        when a.billing_schedule = 'mid_month' then
          case
            when extract(day from v_today)::int >= a.bday
              then make_date(extract(year from v_today)::int, extract(month from v_today)::int, a.bday)
            else (make_date(extract(year from v_today)::int, extract(month from v_today)::int, a.bday) - interval '1 month')::date
          end
        else date_trunc('month', v_today)::date
      end as cycle_start,
      a.billing_schedule,
      a.bday,
      a.dday
    from active_clients a
  ), due_cycles as (
    select
      c.client_id,
      c.tenant_id,
      c.install_date,
      c.price,
      c.cycle_start,
      (c.cycle_start + interval '1 month' - interval '1 day')::date as cycle_end,
      case
        when c.billing_schedule = 'mid_month' then greatest(c.cycle_start, c.install_date)
        else greatest(
          make_date(extract(year from v_today)::int, extract(month from v_today)::int, c.bday),
          c.install_date
        )
      end as bill_date,
      case
        when c.billing_schedule = 'mid_month' then
          greatest(
            case
              when c.dday > c.bday
                then make_date(extract(year from c.cycle_start)::int, extract(month from c.cycle_start)::int, c.dday)
              else (make_date(extract(year from c.cycle_start)::int, extract(month from c.cycle_start)::int, c.dday) + interval '1 month')::date
            end,
            greatest(c.cycle_start, c.install_date)
          )
        else (c.cycle_start + interval '1 month' - interval '1 day')::date
      end as due_date
    from cycles c
  ), todo as (
    select
      d.tenant_id,
      d.client_id,
      d.bill_date,
      d.due_date,
      greatest(d.cycle_start, d.install_date) as period_start,
      d.cycle_end as period_end,
      case
        when d.install_date > d.cycle_start
         and d.install_date <= d.cycle_end
         and not exists (
           select 1 from public.billing b
           where b.client_id = d.client_id
             and coalesce(b.bill_type, 'Monthly') = 'Monthly'
             and lower(coalesce(b.status, '')) not in ('cancelled', 'canceled', 'void', 'waived')
         )
        then round(
          d.price
          * (d.cycle_end - d.install_date + 1)::numeric
          / greatest((d.cycle_end - d.cycle_start + 1)::numeric, 1),
          2
        )
        else d.price
      end as amount,
      row_number() over (partition by d.tenant_id order by d.client_id) as rn
    from due_cycles d
    where v_today >= d.bill_date
      and d.cycle_end >= d.install_date
      and not exists (
        select 1 from public.billing b
        where b.client_id = d.client_id
          and coalesce(b.bill_type, 'Monthly') = 'Monthly'
          and lower(coalesce(b.status, '')) not in ('cancelled', 'canceled', 'void', 'waived')
          and b.billing_period_end = d.cycle_end
      )
  ), ins as (
    insert into public.billing (
      tenant_id, client_id, bill_id, status, bill_type, bill_date, due_date,
      grace_until, disconnect_date, terminate_date,
      amount_due, original_amount, final_amount, billing_cycle,
      billing_period_start, billing_period_end
    )
    select
      t.tenant_id, t.client_id,
      'SAM-' || lpad((
        coalesce((
          select max(substring(b.bill_id from 5)::bigint)
          from public.billing b
          where b.tenant_id = t.tenant_id and b.bill_id ~ '^SAM-[0-9]+$'
        ), 0) + t.rn
      )::text, 5, '0'),
      'Unpaid', 'Monthly', t.bill_date, t.due_date,
      (t.due_date + c_grace_days),
      (t.due_date + c_disconnect_days),
      (t.due_date + c_disconnect_days + c_terminate_days),
      t.amount, t.amount, t.amount, 'Monthly',
      t.period_start, t.period_end
    from todo t
    returning client_id, bill_id, due_date, amount_due
  )
  select coalesce(jsonb_agg(to_jsonb(ins)), '[]'::jsonb) into v_new from ins;

  v_generated := jsonb_array_length(v_new);

  for r in
    select x.bill_id, x.due_date, x.amount_due, c.user_id, public.line_push_suffix(c.id) as line
    from jsonb_to_recordset(v_new) as x(client_id uuid, bill_id text, due_date date, amount_due numeric)
    join public.clients c on c.id = x.client_id
  loop
    if r.user_id is not null then
      perform public.team_push(
        r.user_id,
        'Your new bill is ready',
        format('Bill %s%s: PHP %s, due %s. Pay in the app under Plan & Bills.',
               r.bill_id, r.line, to_char(r.amount_due, 'FM999,999,990.00'), to_char(r.due_date, 'Mon FMDD'))
      );
    end if;
  end loop;

  update public.billing
  set status = 'Overdue'
  where lower(coalesce(status, '')) in ('unpaid', 'partially paid', 'pending')
    and due_date is not null
    and due_date < v_today;
  get diagnostics v_overdue = row_count;

  for r in
    select x.* from (
      select bb.id, bb.bill_id || public.line_push_suffix(c.id) as bill_id, bb.balance, bb.due_date, bb.bill_date, c.user_id,
        case
          when bb.due_date = v_today + 5 and bb.bill_date < v_today then 'due5'
          when bb.due_date = v_today then 'due0'
          when bb.due_date = v_today - 1 then 'late1'
          when bb.grace_until = v_today then 'grace'
        end as kind
      from public.billing_balances bb
      join public.clients c on c.id = bb.client_id
      where not bb.closed
        and bb.balance > 0
        and coalesce(bb.pending_review, 0) < bb.balance
        and c.user_id is not null
    ) x
    where x.kind is not null
  loop
    insert into public.bill_pushes_sent (billing_id, kind) values (r.id, r.kind) on conflict do nothing;
    if found then
      perform public.team_push(
        r.user_id,
        case r.kind
          when 'due5' then 'Bill due in 5 days'
          when 'due0' then 'Bill due today'
          when 'late1' then 'Bill overdue'
          else 'Last day to pay'
        end,
        case r.kind
          when 'grace' then format('PHP %s for bill %s is still unpaid. Pay today in Plan & Bills to avoid disconnection tomorrow.',
                                   to_char(r.balance, 'FM999,999,990.00'), r.bill_id)
          when 'late1' then format('PHP %s for bill %s was due %s. Pay in the app under Plan & Bills.',
                                   to_char(r.balance, 'FM999,999,990.00'), r.bill_id, to_char(r.due_date, 'Mon FMDD'))
          else format('PHP %s for bill %s is due %s. Pay in the app under Plan & Bills.',
                      to_char(r.balance, 'FM999,999,990.00'), r.bill_id, to_char(r.due_date, 'Mon FMDD'))
        end
      );
    end if;
  end loop;

  with flagged as (
    update public.clients c
    set disconnection_flag = true, disconnection_flagged_at = now()
    where c.disconnection_flag = false
      and exists (
        select 1 from public.billing_balances b
        where b.client_id = c.id
          and not b.closed
          and b.balance > 0
          and (coalesce(b.disconnect_date, b.due_date + 5) <= v_today - 3
             or coalesce((
                  select sum(s.amount_claimed) from public.payment_submissions s
                  where s.billing_id = b.id and s.status = 'Pending'
                ), 0) < b.balance)
          and coalesce(b.disconnect_date, b.due_date + c_disconnect_days) <= v_today
      )
    returning c.id, c.user_id
  )
  select count(*), coalesce(jsonb_agg(jsonb_build_object('u', f.user_id, 'c', f.id)) filter (where f.user_id is not null), '[]'::jsonb)
  into v_flagged, v_flag_j
  from flagged f;

  for v_push in
    select (e->>'u')::uuid u, array_agg((e->>'c')::uuid) ids from jsonb_array_elements(v_flag_j) e group by 1
  loop
    perform public.team_push(v_push.u, 'Your service is due for disconnection',
      public.push_lines_prefix(v_push.ids) || 'Your bill is still unpaid after the grace period. Pay in the app under Plan & Bills to keep your service.');
  end loop;

  update public.clients c
  set disconnection_flag = false, disconnection_flagged_at = null
  where c.disconnection_flag = true
    and not exists (
      select 1 from public.billing_balances b
      where b.client_id = c.id
        and not b.closed
        and b.balance > 0
        and (coalesce(b.disconnect_date, b.due_date + 5) <= v_today - 3
             or coalesce((
                  select sum(s.amount_claimed) from public.payment_submissions s
                  where s.billing_id = b.id and s.status = 'Pending'
                ), 0) < b.balance)
        and coalesce(b.disconnect_date, b.due_date + c_disconnect_days) <= v_today
    );
  get diagnostics v_unflagged = row_count;

  with gone as (
    update public.clients c
    set installation_status = 'Terminated'
    where lower(coalesce(c.installation_status, '')) <> 'terminated'
      and exists (
        select 1 from public.billing_balances bb
        where bb.client_id = c.id
          and not bb.closed
          and bb.balance > 0
          and (bb.terminate_date <= v_today - 3 or bb.pending_review < bb.balance)
          and bb.terminate_date is not null
          and bb.terminate_date <= v_today
      )
    returning c.id, c.tenant_id, c.user_id
  ), logged as (
    insert into public.audit_log (tenant_id, client_id, changed_by_email, field_name, old_value, new_value)
    select tenant_id, id, 'system (billing)', 'auto_terminated', 'Installed', 'Terminated: still unpaid 10 days after disconnection'
    from gone
    returning client_id
  )
  select count(*), coalesce(jsonb_agg(jsonb_build_object('u', g.user_id, 'c', g.id)) filter (where g.user_id is not null), '[]'::jsonb)
  into v_terminated, v_term_j
  from gone g;

  for v_push in
    select (e->>'u')::uuid u, array_agg((e->>'c')::uuid) ids from jsonb_array_elements(v_term_j) e group by 1
  loop
    perform public.team_push(v_push.u, 'Your service was terminated',
      public.push_lines_prefix(v_push.ids) || 'Your bill is still unpaid after disconnection. Please contact PKC BIZOFT to restore your service.');
  end loop;

  v_released := public.release_stale_jobs();

  return jsonb_build_object(
    'plans_activated', v_activated, 'generated', v_generated, 'overdue', v_overdue,
    'flagged', v_flagged, 'unflagged', v_unflagged, 'terminated', v_terminated, 'released_jobs', v_released
  );
end;
$function$;

-- ------------------------------------------------------------------
-- 4. Billing SMS & Email notifications
-- ------------------------------------------------------------------
create or replace function public.pending_billing_sms()
returns table (
  billing_id uuid, kind text, tenant_id uuid, client_id uuid, business text,
  customer_name text, mobile text, amount numeric, bill_ref text, due_date date, bill_type text
)
language sql
stable
security definer
set search_path to 'public'
as $fn$
  with base as (
    select bb.id, bb.tenant_id, bb.client_id, bb.bill_id, bb.bill_type, bb.bill_date, bb.due_date,
           bb.grace_until, bb.disconnect_date, bb.terminate_date, bb.balance,
           c.customer_name, c.mobile_number, c.disconnection_flag, c.installation_status,
           t.name as business
    from public.billing_balances bb
    join public.clients c on c.id = bb.client_id
    join public.tenants t on t.id = bb.tenant_id
    where t.sms_enabled
      and not bb.closed
      and bb.balance > 0
      and coalesce(bb.pending_review, 0) < bb.balance
      and nullif(trim(c.mobile_number), '') is not null
  ), active_base as (
    select * from base where lower(coalesce(installation_status, '')) <> 'terminated'
  ), picked as (
    select b.*, 'bill_new'::text as kind from active_base b
      where b.bill_date between public.today_ph() - 2 and public.today_ph()
    union all
    select b.*, 'due_soon' from active_base b
      where b.due_date = public.today_ph() + 3
        and b.bill_date < public.today_ph() - 2
    union all
    select b.*, 'due_today' from active_base b
      where b.due_date = public.today_ph()
        and b.bill_date < public.today_ph()
    union all
    select b.*, 'grace_last' from active_base b
      where b.grace_until = public.today_ph()
    union all
    select b.*, 'disconnect' from active_base b
      where b.disconnection_flag
        and coalesce(b.disconnect_date, b.due_date + 5) between public.today_ph() - 3 and public.today_ph()
    union all
    select b.*, 'terminated' from base b
      where lower(coalesce(b.installation_status, '')) = 'terminated'
        and b.terminate_date between public.today_ph() - 3 and public.today_ph()
  )
  select p.id, p.kind, p.tenant_id, p.client_id, p.business, p.customer_name, trim(p.mobile_number),
         p.balance, p.bill_id, p.due_date, p.bill_type
  from picked p
  where not exists (select 1 from public.sms_sent s where s.ref_id = p.id and s.kind = p.kind)
  order by p.kind, p.due_date;
$fn$;
revoke execute on function public.pending_billing_sms() from public, anon, authenticated;
grant execute on function public.pending_billing_sms() to service_role;

create or replace function public.pending_billing_event_emails()
returns table(billing_id uuid, kind text, customer_name text, customer_email text, amount numeric, due_date date, bill_ref text, bill_type text)
language sql stable security definer set search_path to 'public' as $$
  with base as (
    select bb.id, bb.bill_id, bb.bill_type, bb.bill_date, bb.due_date, bb.grace_until,
           bb.disconnect_date, bb.terminate_date, bb.balance,
           c.customer_name, btrim(c.email) as email, c.disconnection_flag, c.installation_status
    from public.billing_balances bb
    join public.clients c on c.id = bb.client_id
    where not bb.closed
      and bb.balance > 0
      and coalesce(bb.pending_review, 0) < bb.balance
      and btrim(coalesce(c.email, '')) like '%_@_%'
  ), active_base as (
    select * from base where lower(coalesce(installation_status, '')) <> 'terminated'
  ), picked as (
    select b.*, 'bill_new'::text as kind from active_base b
      where b.bill_date between public.today_ph() - 2 and public.today_ph()
    union all
    select b.*, 'due_soon' from active_base b
      where b.due_date = public.today_ph() + 3
        and b.bill_date < public.today_ph() - 2
    union all
    select b.*, 'due0' from active_base b
      where b.due_date = public.today_ph()
    union all
    select b.*, 'overdue_daily_' || to_char(public.today_ph(), 'YYYY-MM-DD') from active_base b
      where public.today_ph() > b.due_date
        and public.today_ph() < coalesce(b.disconnect_date, b.due_date + 5)
    union all
    select b.*, 'grace_last' from active_base b
      where b.grace_until = public.today_ph()
    union all
    select b.*, 'disconnect' from active_base b
      where b.disconnection_flag
        and coalesce(b.disconnect_date, b.due_date + 5) between public.today_ph() - 3 and public.today_ph()
    union all
    select b.*, 'terminated' from base b
      where lower(coalesce(b.installation_status, '')) = 'terminated'
        and b.terminate_date between public.today_ph() - 3 and public.today_ph()
  )
  select p.id, p.kind, p.customer_name, p.email, p.balance, p.due_date, p.bill_id, p.bill_type
  from picked p
  where not exists (select 1 from public.billing_reminders_sent s where s.billing_id = p.id and s.kind = p.kind)
  order by p.kind, p.due_date;
$$;
revoke execute on function public.pending_billing_event_emails() from public, anon, authenticated;
grant execute on function public.pending_billing_event_emails() to service_role;

-- Reconnection day trigger (SMS + Email via /api/sms/reconnected)
create or replace function public.notify_on_reconnected()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $fn$
declare
  v_restored_from_suspend boolean :=
    OLD.disconnection_flag = true
    and NEW.disconnection_flag = false
    and lower(coalesce(NEW.installation_status, '')) <> 'terminated';
  v_restored_from_terminated boolean :=
    lower(coalesce(OLD.installation_status, '')) = 'terminated'
    and lower(coalesce(NEW.installation_status, '')) in ('installed', 'completed', 'done');
begin
  if v_restored_from_suspend or v_restored_from_terminated then
    perform public.sms_ping('/api/sms/reconnected', jsonb_build_object('client_id', NEW.id));
  end if;
  return NEW;
end;
$fn$;

drop trigger if exists client_reconnected_notify on public.clients;
create trigger client_reconnected_notify
  after update of disconnection_flag, installation_status on public.clients
  for each row execute function public.notify_on_reconnected();
