-- The billing texts also go by email (PKC 2026-12-06: "if Semaphore credits run out, email
-- catches it"). Same events and dates as pending_billing_sms (new bill, last grace day,
-- disconnection notice), for customers with an email, whether or not SMS is on.
-- Once per bill and kind, recorded in billing_reminders_sent like the other reminder emails.
-- ("due soon" is already covered by the due-in-5-days and due-today reminder emails.)
create or replace function public.pending_billing_event_emails()
returns table(billing_id uuid, kind text, customer_name text, customer_email text, amount numeric, due_date date, bill_ref text, bill_type text)
language sql stable security definer set search_path to 'public' as $$
  with base as (
    select bb.id, bb.bill_id, bb.bill_type, bb.bill_date, bb.due_date, bb.grace_until, bb.disconnect_date,
           bb.balance, c.customer_name, btrim(c.email) as email, c.disconnection_flag
    from public.billing_balances bb
    join public.clients c on c.id = bb.client_id
    where not bb.closed
      and bb.balance > 0
      and coalesce(bb.pending_review, 0) < bb.balance
      and btrim(coalesce(c.email, '')) like '%_@_%'
      and lower(coalesce(c.installation_status, '')) <> 'terminated'
  ), picked as (
    select b.*, 'bill_new'::text as kind from base b
      where b.bill_date between public.today_ph() - 2 and public.today_ph()
    union all
    select b.*, 'grace_last' from base b
      where b.grace_until = public.today_ph()
    union all
    select b.*, 'disconnect' from base b
      where b.disconnection_flag
        and coalesce(b.disconnect_date, b.due_date + 5) between public.today_ph() - 3 and public.today_ph()
  )
  select p.id, p.kind, p.customer_name, p.email, p.balance, p.due_date, p.bill_id, p.bill_type
  from picked p
  where not exists (select 1 from public.billing_reminders_sent s where s.billing_id = p.id and s.kind = p.kind)
  order by p.kind, p.due_date;
$$;
revoke execute on function public.pending_billing_event_emails() from public, anon, authenticated;
grant execute on function public.pending_billing_event_emails() to service_role;
