-- Billing text messages (Semaphore SMS), sent by the daily cron and on payment approval.
--   bill_new    the monthly bill is out (bill date within the last 2 days)
--   grace_last  last day of the grace period (disconnection is tomorrow)
--   disconnect  the account was flagged for disconnection (within the last 3 days)
--   paid        an online payment was approved (sent from /api/accounting/verify-payment)
-- Each (ref_id, kind) is sent at most once. Only businesses with sms_enabled get texts,
-- because the Semaphore credits belong to the business that pays for them.

alter table public.tenants add column if not exists sms_enabled boolean not null default false;
update public.tenants set sms_enabled = true where slug = 'pkc-netlink';

create table if not exists public.sms_sent (
  ref_id uuid not null,            -- billing.id, or payment_submissions.id for 'paid'
  kind text not null,
  tenant_id uuid,
  client_id uuid,
  mobile text,
  status text not null default 'sending',  -- sending | sent | failed
  error text,
  created_at timestamptz not null default now(),
  sent_at timestamptz,
  primary key (ref_id, kind)
);
alter table public.sms_sent enable row level security;
-- No policies: only the server (service role) reads or writes it.
revoke all on table public.sms_sent from anon, authenticated;
create index if not exists sms_sent_created_at_idx on public.sms_sent (created_at);

create or replace function public.pending_billing_sms()
returns table (
  billing_id uuid, kind text, tenant_id uuid, client_id uuid, business text,
  customer_name text, mobile text, amount numeric, bill_ref text, due_date date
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
    select b.*, 'bill_new'::text as kind from base b
      where coalesce(b.bill_type, 'Monthly') = 'Monthly'
        and b.bill_date between public.today_ph() - 2 and public.today_ph()
    union all
    select b.*, 'grace_last' from base b
      where b.grace_until = public.today_ph()
    union all
    select b.*, 'disconnect' from base b
      where b.disconnection_flag
        and coalesce(b.disconnect_date, b.due_date + 5) between public.today_ph() - 3 and public.today_ph()
  )
  select p.id, p.kind, p.tenant_id, p.client_id, p.business, p.customer_name, trim(p.mobile_number),
         p.balance, p.bill_id, p.due_date
  from picked p
  where not exists (select 1 from public.sms_sent s where s.ref_id = p.id and s.kind = p.kind)
  order by p.kind, p.due_date;
$fn$;

revoke execute on function public.pending_billing_sms() from public, anon, authenticated;
grant execute on function public.pending_billing_sms() to service_role;
