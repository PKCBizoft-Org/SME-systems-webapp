-- Billing reminder flow as PKC asked (Paul, 2026-12-27).
--
-- SMS (to save credits): only three texts per bill.
--   due day       -> due_today
--   suspension    -> disconnect
--   termination   -> terminated
-- (The new-bill, 3-days-before and last-grace-day texts stop; those still go by email.)
--
-- Email: a full flow.
--   new bill, 3 days before due, due day,
--   every day after the due date until the last grace day (overdue_daily_<date>),
--   last grace day (grace_last, instead of that day's daily email),
--   suspension day (disconnect),
--   every day while suspended until termination (suspended_daily_<date>),
--   termination (terminated).
-- pending_billing_reminders() (the older due5 / late1 / late7 emails) is retired: the flow above covers those days,
-- and late1 used to arrive on the same day as the first daily overdue email.

create or replace function public.pending_billing_sms()
returns table(billing_id uuid, kind text, tenant_id uuid, client_id uuid, business text, customer_name text, mobile text,
              amount numeric, bill_ref text, due_date date, bill_type text)
language sql stable security definer set search_path to 'public'
as $function$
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
    select b.*, 'due_today'::text as kind from active_base b
      where b.due_date = public.today_ph()
        and b.bill_date < public.today_ph()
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
$function$;

create or replace function public.pending_billing_event_emails()
returns table(billing_id uuid, kind text, customer_name text, customer_email text, amount numeric, due_date date,
              bill_ref text, bill_type text)
language sql stable security definer set search_path to 'public'
as $function$
  with base as (
    select bb.id, bb.bill_id, bb.bill_type, bb.bill_date, bb.due_date, bb.grace_until,
           bb.disconnect_date, bb.terminate_date, bb.balance,
           coalesce(bb.disconnect_date, bb.due_date + 5) as suspend_on,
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
    -- every day after the due date, up to the day before the last grace day (that day gets grace_last)
    select b.*, 'overdue_daily_' || to_char(public.today_ph(), 'YYYY-MM-DD') from active_base b
      where public.today_ph() > b.due_date
        and public.today_ph() < b.suspend_on
        and public.today_ph() is distinct from b.grace_until
    union all
    select b.*, 'grace_last' from active_base b
      where b.grace_until = public.today_ph()
    union all
    select b.*, 'disconnect' from active_base b
      where b.disconnection_flag
        and b.suspend_on between public.today_ph() - 3 and public.today_ph()
    union all
    -- every day while suspended, from the day after suspension until the day before termination
    select b.*, 'suspended_daily_' || to_char(public.today_ph(), 'YYYY-MM-DD') from active_base b
      where b.disconnection_flag
        and public.today_ph() > b.suspend_on
        and b.terminate_date is not null
        and public.today_ph() < b.terminate_date
    union all
    select b.*, 'terminated' from base b
      where lower(coalesce(b.installation_status, '')) = 'terminated'
        and b.terminate_date between public.today_ph() - 3 and public.today_ph()
  )
  select p.id, p.kind, p.customer_name, p.email, p.balance, p.due_date, p.bill_id, p.bill_type
  from picked p
  where not exists (select 1 from public.billing_reminders_sent s where s.billing_id = p.id and s.kind = p.kind)
  order by p.kind, p.due_date;
$function$;

-- Retired (kept so older callers get no rows instead of an error).
create or replace function public.pending_billing_reminders()
returns table(billing_id uuid, kind text, customer_name text, customer_email text, amount numeric, due_date date, bill_ref text)
language sql stable security definer set search_path to 'public'
as $function$
  select null::uuid, null::text, null::text, null::text, null::numeric, null::date, null::text where false;
$function$;
