-- PKC 2026-12-24: the prorated first bill appears as soon as the installation is done.
-- Before, the nightly job made it only once the client's billing day arrived (up to ~10 days later),
-- so staff typed it in by hand as an Adjustment. An Adjustment has no billing period, so the nightly
-- job then billed the same days again (double billing).
--
-- Now, when a client becomes Installed, the same Monthly bill the nightly job would make is made at
-- once: same plan price, same prorating (real days in the cycle), same due date, grace, disconnect and
-- terminate dates, same billing period. Only the bill date is today. The nightly job reads the
-- billing period (max(billing_period_end) + 1), so it does not bill those days again.
-- Only the first bill: a client that already has a Monthly bill with a period is left to the nightly job.

create or replace function public.bill_first_cycle_now(p_client uuid)
returns text
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  v_today date := public.today_ph();
  c_grace_days constant integer := 4;
  c_disconnect_days constant integer := 5;
  c_terminate_days constant integer := 10;
  c record;
  v_cycle_start date;
  v_cycle_end date;
  v_period_start date;
  v_due date;
  v_amount numeric;
  v_bill_id text;
begin
  select
    cl.id, cl.tenant_id, cl.install_date, cl.billing_schedule, cl.user_id,
    least(coalesce(cl.billing_day, public.billing_day_for(cl.install_date)), 28) as bday,
    least(coalesce(cl.due_day, cl.billing_day, public.billing_day_for(cl.install_date)), 28) as dday,
    ip.price
  into c
  from public.clients cl
  join lateral (
    select p.price from public.internet_plans p
    where p.tenant_id = cl.tenant_id and p.plan_name = cl.plan_name
    order by p.active desc, p.id
    limit 1
  ) ip on true
  where cl.id = p_client
    and lower(coalesce(cl.account_status, '')) = 'active'
    and lower(coalesce(cl.installation_status, '')) in ('installed', 'completed', 'done')
    and cl.install_date is not null;

  if not found or c.price is null then
    return null;
  end if;

  -- First bill only.
  if exists (
    select 1 from public.billing b
    where b.client_id = p_client
      and coalesce(b.bill_type, 'Monthly') = 'Monthly'
      and b.billing_period_end is not null
  ) then
    return null;
  end if;

  -- The cycle that contains today, exactly as run_billing_automation works it out.
  if c.billing_schedule = 'mid_month' then
    if extract(day from v_today)::int >= c.bday then
      v_cycle_start := make_date(extract(year from v_today)::int, extract(month from v_today)::int, c.bday);
    else
      v_cycle_start := (make_date(extract(year from v_today)::int, extract(month from v_today)::int, c.bday) - interval '1 month')::date;
    end if;
  else
    v_cycle_start := date_trunc('month', v_today)::date;
  end if;
  v_cycle_end := (v_cycle_start + interval '1 month' - interval '1 day')::date;

  v_period_start := greatest(v_cycle_start, c.install_date);
  if v_period_start > v_cycle_end then
    return null;
  end if;

  if c.billing_schedule = 'mid_month' then
    v_due := greatest(
      case
        when c.dday > c.bday
          then make_date(extract(year from v_cycle_start)::int, extract(month from v_cycle_start)::int, c.dday)
        else (make_date(extract(year from v_cycle_start)::int, extract(month from v_cycle_start)::int, c.dday) + interval '1 month')::date
      end,
      v_period_start
    );
  else
    v_due := v_cycle_end;
  end if;

  if v_period_start = v_cycle_start then
    v_amount := c.price;
  else
    v_amount := round(
      c.price * (v_cycle_end - v_period_start + 1)::numeric
      / greatest((v_cycle_end - v_cycle_start + 1)::numeric, 1),
      2
    );
  end if;

  -- Same bill numbers as the nightly job, under the same lock.
  perform pg_advisory_xact_lock(hashtextextended('billing-number:' || c.tenant_id::text, 0));
  v_bill_id := 'SAM-' || lpad((
    coalesce((
      select max(substring(b.bill_id from 5)::bigint)
      from public.billing b
      where b.tenant_id = c.tenant_id and b.bill_id ~ '^SAM-[0-9]+$'
    ), 0) + 1
  )::text, 5, '0');

  insert into public.billing (
    tenant_id, client_id, bill_id, status, bill_type, bill_date, due_date,
    grace_until, disconnect_date, terminate_date,
    amount_due, original_amount, final_amount, billing_cycle,
    billing_period_start, billing_period_end
  ) values (
    c.tenant_id, c.id, v_bill_id, 'Unpaid', 'Monthly', v_today, v_due,
    v_due + c_grace_days, v_due + c_disconnect_days, v_due + c_disconnect_days + c_terminate_days,
    v_amount, v_amount, v_amount, 'Monthly',
    v_period_start, v_cycle_end
  );

  if c.user_id is not null then
    perform public.team_push(
      c.user_id,
      'Your new bill is ready',
      format('Bill %s%s: PHP %s, due %s. Pay in the app under Plan & Bills.',
             v_bill_id, public.line_push_suffix(c.id), to_char(v_amount, 'FM999,999,990.00'), to_char(v_due, 'Mon FMDD'))
    );
  end if;

  return v_bill_id;
end;
$function$;

revoke all on function public.bill_first_cycle_now(uuid) from public, anon, authenticated;

create or replace function public.first_bill_when_installed()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $function$
begin
  if lower(coalesce(NEW.installation_status, '')) in ('installed', 'completed', 'done')
     and lower(coalesce(OLD.installation_status, '')) not in ('installed', 'completed', 'done') then
    perform public.bill_first_cycle_now(NEW.id);
  end if;
  return NEW;
end;
$function$;

revoke all on function public.first_bill_when_installed() from public, anon, authenticated;

drop trigger if exists clients_first_bill_when_installed on public.clients;
create trigger clients_first_bill_when_installed
  after update of installation_status on public.clients
  for each row execute function public.first_bill_when_installed();
