-- Mid-month (billed on the 15th) customers: one full bill per CALENDAR month, due the 15th of that month.
-- The 2026-12-08 version counted their month as 15th -> 14th, but their bills (AppSheet import) cover
-- the 1st -> last day, so on 2026-12-15 the nightly run billed only the gap Jan 1-14 (P225.81 on a P500 plan)
-- for 27 customers. This keeps their calendar-month bills and corrects those 27 bills to the full month.
-- End-of-month customers: unchanged.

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
    -- End-of-month: the current calendar month.
    select a.client_id, a.tenant_id, a.install_date, a.price, a.billing_schedule, a.bday, a.dday,
           date_trunc('month', v_today)::date as cycle_start
    from active_clients a
    where a.billing_schedule <> 'mid_month'
    union all
    -- Mid-month: every bill covers one calendar month and is due on the due day of that month.
    -- The current month (only bills days not billed yet: a new installation), and from the
    -- billing day on, next month too (bill made on the 15th, due the 15th of next month).
    select a.client_id, a.tenant_id, a.install_date, a.price, a.billing_schedule, a.bday, a.dday,
           m.cycle_start
    from active_clients a
    cross join lateral (
      select date_trunc('month', v_today)::date as cycle_start
      union all
      select (date_trunc('month', v_today) + interval '1 month')::date
      where extract(day from v_today)::int >= a.bday
    ) m
    where a.billing_schedule = 'mid_month'
  ), due_cycles as (
    select
      c.client_id,
      c.tenant_id,
      c.install_date,
      c.price,
      c.cycle_start,
      (c.cycle_start + interval '1 month' - interval '1 day')::date as cycle_end,
      case
        when c.billing_schedule = 'mid_month' then
          greatest(
            (make_date(extract(year from c.cycle_start)::int, extract(month from c.cycle_start)::int, c.bday)
              - interval '1 month')::date,
            c.install_date
          )
        else greatest(
          make_date(extract(year from v_today)::int, extract(month from v_today)::int, c.bday),
          c.install_date
        )
      end as bill_date,
      case
        when c.billing_schedule = 'mid_month' then
          case
            -- Installed after this month's due day: the first (part-month) bill is due next month.
            when make_date(extract(year from c.cycle_start)::int, extract(month from c.cycle_start)::int, c.dday) < c.install_date
              then (make_date(extract(year from c.cycle_start)::int, extract(month from c.cycle_start)::int, c.dday) + interval '1 month')::date
            else make_date(extract(year from c.cycle_start)::int, extract(month from c.cycle_start)::int, c.dday)
          end
        else (c.cycle_start + interval '1 month' - interval '1 day')::date
      end as due_date
    from cycles c
  ), todo as (
    select
      d.tenant_id,
      d.client_id,
      d.bill_date,
      d.due_date,
      s.period_start,
      d.cycle_end as period_end,
      -- Full price for a whole cycle; otherwise only the days not yet billed (first bill after
      -- installation, or the first cycle after switching between end-of-month and mid-month).
      case
        when s.period_start = d.cycle_start then d.price
        else round(
          d.price
          * (d.cycle_end - s.period_start + 1)::numeric
          / greatest((d.cycle_end - d.cycle_start + 1)::numeric, 1),
          2
        )
      end as amount,
      row_number() over (partition by d.tenant_id order by d.client_id) as rn
    from due_cycles d
    cross join lateral (
      -- Every Monthly bill counts as billed, whatever its status: a Waived bill must not be re-billed.
      select greatest(
        d.cycle_start,
        d.install_date,
        (select max(b.billing_period_end) + 1
         from public.billing b
         where b.client_id = d.client_id
           and coalesce(b.bill_type, 'Monthly') = 'Monthly'
           and b.billing_period_end is not null)
      ) as period_start
    ) s
    where v_today >= d.bill_date
      and s.period_start <= d.cycle_end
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


-- The 27 part-month bills made on 2026-12-15 (Jan 1-14, all unpaid, no payment sent): full January.
update public.billing b
set amount_due = ip.price, original_amount = ip.price, final_amount = ip.price,
    billing_period_end = date '2027-01-31'
from public.clients c
join lateral (
  select p.price from public.internet_plans p
  where p.tenant_id = c.tenant_id and p.plan_name = c.plan_name
  order by p.active desc, p.id
  limit 1
) ip on true
where c.id = b.client_id
  and c.billing_schedule = 'mid_month'
  and b.bill_date = date '2026-12-15'
  and coalesce(b.bill_type, 'Monthly') = 'Monthly'
  and b.billing_period_start = date '2027-01-01'
  and b.billing_period_end = date '2027-01-14'
  and b.status = 'Unpaid'
  and coalesce(b.discount_amount, 0) = 0
  and not exists (select 1 from public.payment_submissions s where s.billing_id = b.id);
