-- More customer texts (PKC's list, 2026-11-28):
--   * every bill, not only Monthly (installation fee, reconnection fee, adjustments)
--   * a reminder 3 days before the due date
--   * every payment step: proof received (customer's own app payment), approved,
--     rejected, recorded by Accounting, cash taken by a collector
--   * service advisories: an outage posted for an area, and when it is fixed
-- Texts are still sent by the web app (it holds the Semaphore key), once each, only
-- for businesses with sms_enabled. The database just tells the web app when.

-- 1. Bills and reminders picked by the morning job ------------------------
drop function if exists public.pending_billing_sms();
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
           bb.grace_until, bb.disconnect_date, bb.balance,
           c.customer_name, c.mobile_number, c.disconnection_flag, t.name as business
    from public.billing_balances bb
    join public.clients c on c.id = bb.client_id
    join public.tenants t on t.id = bb.tenant_id
    where t.sms_enabled
      and not bb.closed
      and bb.balance > 0
      and coalesce(bb.pending_review, 0) < bb.balance          -- payment waiting for review: don't nag
      and nullif(trim(c.mobile_number), '') is not null
      and lower(coalesce(c.installation_status, '')) <> 'terminated'
  ), picked as (
    -- Any new bill (monthly, installation fee, reconnection fee, adjustment).
    select b.*, 'bill_new'::text as kind from base b
      where b.bill_date between public.today_ph() - 2 and public.today_ph()
    union all
    -- 3 days before it is due (skipped if the bill only came out in the last 2 days).
    select b.*, 'due_soon' from base b
      where b.due_date = public.today_ph() + 3
        and b.bill_date < public.today_ph() - 2
    union all
    select b.*, 'grace_last' from base b
      where b.grace_until = public.today_ph()
    union all
    select b.*, 'disconnect' from base b
      where b.disconnection_flag
        and coalesce(b.disconnect_date, b.due_date + 5) between public.today_ph() - 3 and public.today_ph()
  )
  select p.id, p.kind, p.tenant_id, p.client_id, p.business, p.customer_name, trim(p.mobile_number),
         p.balance, p.bill_id, p.due_date, p.bill_type
  from picked p
  where not exists (select 1 from public.sms_sent s where s.ref_id = p.id and s.kind = p.kind)
  order by p.kind, p.due_date;
$fn$;
revoke execute on function public.pending_billing_sms() from public, anon, authenticated;
grant execute on function public.pending_billing_sms() to service_role;

-- 2. Telling the web app something happened ------------------------------
-- Same shared secret as the job-accepted and cash-collected texts. A failed call
-- never blocks what triggered it.
create or replace function public.sms_ping(p_path text, p_body jsonb)
returns void
language plpgsql
security definer
set search_path to 'public'
as $fn$
begin
  perform net.http_post(
    url := 'https://bizoftph.com' || p_path,
    headers := jsonb_build_object('Content-Type', 'application/json',
      'x-push-secret', (select secret from public.push_config limit 1)),
    body := p_body
  );
exception when others then
  raise warning 'sms ping % not queued: %', p_path, sqlerrm;
end;
$fn$;
revoke execute on function public.sms_ping(text, jsonb) from public, anon, authenticated;

-- A customer sent a payment proof from the app (collectors' cash has its own text).
create or replace function public.sms_on_payment_submitted()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $fn$
begin
  if NEW.collected_by is null and NEW.status = 'Pending' then
    perform public.sms_ping('/api/sms/payment-submitted', jsonb_build_object('submission_id', NEW.id));
  end if;
  return NEW;
end;
$fn$;
drop trigger if exists payment_submission_sms on public.payment_submissions;
create trigger payment_submission_sms
  after insert on public.payment_submissions
  for each row execute function public.sms_on_payment_submitted();

-- An outage is posted, or marked fixed.
create or replace function public.sms_on_outage()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $fn$
begin
  if tg_op = 'INSERT' then
    perform public.sms_ping('/api/sms/outage', jsonb_build_object('outage_id', NEW.id, 'event', 'new'));
  elsif OLD.resolved_at is null and NEW.resolved_at is not null then
    perform public.sms_ping('/api/sms/outage', jsonb_build_object('outage_id', NEW.id, 'event', 'resolved'));
  end if;
  return NEW;
end;
$fn$;
drop trigger if exists outage_sms on public.outages;
create trigger outage_sms
  after insert or update of resolved_at on public.outages
  for each row execute function public.sms_on_outage();

-- Who gets an outage text: active customers of that business in the listed areas
-- (same area match as the app alert), with a mobile number, app or no app.
create or replace function public.outage_sms_audience(p_outage uuid)
returns table (client_id uuid, mobile text)
language sql
stable
security definer
set search_path to 'public'
as $fn$
  select c.id, trim(c.mobile_number)
  from public.outages o
  join public.clients c on c.tenant_id = o.tenant_id
  where o.id = p_outage
    and nullif(trim(c.mobile_number), '') is not null
    and lower(coalesce(c.account_status, '')) = 'active'
    and (
      coalesce(array_length(o.areas, 1), 0) = 0
      or exists (
        select 1 from unnest(o.areas) k
        where position(lower(k) in lower(coalesce(c.area, '') || ' ' || coalesce(c.address, ''))) > 0
      )
    );
$fn$;
revoke execute on function public.outage_sms_audience(uuid) from public, anon, authenticated;
grant execute on function public.outage_sms_audience(uuid) to service_role;
