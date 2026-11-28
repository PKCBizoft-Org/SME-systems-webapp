-- Collectors: staff who go house to house and take cash for the bills.
--   * New role 'collector' (staff ID COL-0001). They use the mobile app.
--   * The collector searches a customer (or works down the unpaid list by area),
--     takes the cash, photographs the signed receipt, and sends it. GPS and the
--     photo time are attached.
--   * It goes into Payment verification like a customer's own payment, marked as
--     collected by that collector; Accounting double-checks each one when the
--     cash is handed in (same day). Only then is the bill paid.
--   * While it waits, the pending payment holds reminders and disconnection the
--     same way a customer's pending payment does.
--   * The customer gets a text right away (sent by the web app), with the
--     business hotline to call if they did not pay.
--   * Collectors cannot edit, cancel or verify anything.

-- 1. Role ------------------------------------------------------------------
alter table public.profiles drop constraint if exists profiles_role_check;
alter table public.profiles add constraint profiles_role_check
  check (role = any (array['customer','technician','admin','accounting','inventory','collector']));

create or replace function public.assign_employee_number(p_user uuid, p_role text)
returns text
language plpgsql
security definer
set search_path to 'public'
as $fn$
declare
  v_number text;
  v_prefix text;
  v_next integer;
begin
  select employee_number into v_number from public.user_profiles where user_id = p_user;
  if v_number is not null and v_number !~ '^EMP-' then
    return v_number;
  end if;

  v_prefix := case lower(coalesce(p_role, ''))
    when 'admin' then 'ADM'
    when 'technician' then 'TEC'
    when 'accounting' then 'ACC'
    when 'inventory' then 'INV'
    when 'collector' then 'COL'
    else null
  end;
  if v_prefix is null then
    return v_number;
  end if;

  insert into public.employee_counters (prefix, last_number) values (v_prefix, 1)
  on conflict (prefix) do update set last_number = public.employee_counters.last_number + 1
  returning last_number into v_next;

  v_number := v_prefix || '-' || lpad(v_next::text, 4, '0');

  insert into public.user_profiles (user_id, employee_number, date_hired, approval_status)
  values (p_user, v_number, current_date, 'approved')
  on conflict (user_id) do update
    set employee_number = excluded.employee_number,
        date_hired = coalesce(public.user_profiles.date_hired, excluded.date_hired),
        updated_at = now();

  return v_number;
end;
$fn$;
revoke execute on function public.assign_employee_number(uuid, text) from public, anon, authenticated;
grant execute on function public.assign_employee_number(uuid, text) to service_role;

-- The number customers call when a text says cash was collected and they did not pay.
alter table public.tenants add column if not exists hotline text;

-- 2. Collected payments ----------------------------------------------------
alter table public.payment_submissions
  add column if not exists collected_by uuid references auth.users(id),
  -- The collector's name as it was when they sent it, for Accounting's screen.
  add column if not exists collector_name text,
  add column if not exists paid_by text,
  add column if not exists latitude double precision,
  add column if not exists longitude double precision,
  add column if not exists captured_at timestamptz,
  -- Made on the phone, so a retry after lost signal never makes a second one.
  add column if not exists client_ref uuid;

create unique index if not exists payment_submissions_client_ref_key
  on public.payment_submissions (client_ref) where client_ref is not null;
create index if not exists payment_submissions_collected_by_idx
  on public.payment_submissions (collected_by, created_at desc) where collected_by is not null;

create or replace function public.actor_is_collector(p_actor uuid, p_tenant uuid)
returns boolean
language sql
stable
security definer
set search_path to 'public'
as $fn$
  select exists (
    select 1 from public.tenant_users tu
    where tu.user_id = p_actor and tu.tenant_id = p_tenant and tu.role = 'collector'
  );
$fn$;
revoke execute on function public.actor_is_collector(uuid, uuid) from public, anon;

-- Unpaid bills a collector can take cash for, in the businesses they collect for.
create or replace function public.collector_open_bills(p_search text default null, p_limit integer default 300)
returns table (
  billing_id uuid,
  bill_id text,
  client_id uuid,
  customer_name text,
  account_id text,
  area text,
  address text,
  mobile_number text,
  balance numeric,
  pending numeric,
  due_date date,
  days_overdue integer,
  stage text
)
language sql
stable
security definer
set search_path to 'public'
as $fn$
  select bb.id, bb.bill_id, c.id, c.customer_name, c.account_id, c.area, c.address, c.mobile_number,
         bb.balance, coalesce(bb.pending_review, 0), bb.due_date, coalesce(bb.days_overdue, 0)::integer, bb.stage
  from public.billing_balances bb
  join public.clients c on c.id = bb.client_id
  where public.actor_is_collector(auth.uid(), bb.tenant_id)
    and not coalesce(bb.closed, false)
    and bb.balance > 0
    and lower(coalesce(c.account_status, '')) <> 'terminated'
    and (
      nullif(btrim(coalesce(p_search, '')), '') is null
      or c.customer_name ilike '%' || btrim(p_search) || '%'
      or c.account_id ilike '%' || btrim(p_search) || '%'
      or c.area ilike '%' || btrim(p_search) || '%'
      or c.address ilike '%' || btrim(p_search) || '%'
      or c.mobile_number ilike '%' || btrim(p_search) || '%'
      or bb.bill_id ilike '%' || btrim(p_search) || '%'
    )
  order by coalesce(c.area, 'zzz'), c.customer_name, bb.due_date
  limit greatest(1, least(coalesce(p_limit, 300), 500));
$fn$;
revoke execute on function public.collector_open_bills(text, integer) from public, anon;
grant execute on function public.collector_open_bills(text, integer) to authenticated;

-- The collector sends a cash payment they took. Goes to Payment verification.
create or replace function public.collector_submit_cash(
  p_billing_id uuid,
  p_amount numeric,
  p_paid_by text,
  p_proof_path text,
  p_latitude double precision default null,
  p_longitude double precision default null,
  p_captured_at timestamptz default null,
  p_client_ref uuid default null
)
returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $fn$
declare
  v_actor uuid := auth.uid();
  v_bill public.billing%rowtype;
  v_client public.clients%rowtype;
  v_total numeric;
  v_paid numeric;
  v_pending numeric;
  v_remaining numeric;
  v_paid_by text := nullif(btrim(coalesce(p_paid_by, '')), '');
  v_proof text := nullif(btrim(coalesce(p_proof_path, '')), '');
  v_existing public.payment_submissions%rowtype;
  v_id uuid;
begin
  if v_actor is null then
    raise exception 'You must be signed in.';
  end if;

  -- Sent again after lost signal: hand back the one already made.
  if p_client_ref is not null then
    select * into v_existing from public.payment_submissions where client_ref = p_client_ref;
    if found then
      if v_existing.collected_by is distinct from v_actor then
        raise exception 'This payment was already sent by someone else.';
      end if;
      select * into v_bill from public.billing where id = v_existing.billing_id;
      select * into v_client from public.clients where id = v_existing.client_id;
      return jsonb_build_object('id', v_existing.id, 'repeat', true, 'amount', v_existing.amount_claimed,
        'bill_id', v_bill.bill_id, 'client_id', v_client.id, 'customer_name', v_client.customer_name);
    end if;
  end if;

  select * into v_bill from public.billing where id = p_billing_id for update;
  if not found then
    raise exception 'Bill not found.';
  end if;

  if not public.actor_is_collector(v_actor, v_bill.tenant_id) then
    raise exception 'Only collectors of this business can send collected cash.';
  end if;

  select * into v_client from public.clients where id = v_bill.client_id;
  if v_client.user_id is not null and v_client.user_id = v_actor then
    raise exception 'You cannot collect a payment for your own account.';
  end if;

  if lower(coalesce(v_bill.status, '')) in ('cancelled', 'canceled', 'void', 'waived') then
    raise exception 'Bill % is no longer open (%).', v_bill.bill_id, v_bill.status;
  end if;

  if p_amount is null or p_amount <= 0 or p_amount <> round(p_amount, 2) then
    raise exception 'Enter the amount received (up to 2 decimals).';
  end if;

  v_total := coalesce(v_bill.final_amount, v_bill.amount_due, v_bill.original_amount, 0);
  select coalesce(sum(amount_paid) filter (where amount_paid > 0), 0) into v_paid
  from public.payments where billing_id = v_bill.id;
  select coalesce(sum(amount_claimed), 0) into v_pending
  from public.payment_submissions where billing_id = v_bill.id and status = 'Pending';
  v_remaining := v_total - v_paid;

  if v_remaining <= 0 then
    raise exception 'Bill % is already fully paid.', v_bill.bill_id;
  end if;
  if p_amount > v_remaining then
    raise exception 'Only PHP % is left on bill %.', to_char(v_remaining, 'FM999,999,990.00'), v_bill.bill_id;
  end if;
  if p_amount + v_pending > v_remaining then
    raise exception 'A payment for bill % is already waiting for Accounting (PHP %). Do not collect it twice.',
      v_bill.bill_id, to_char(v_pending, 'FM999,999,990.00');
  end if;

  if v_paid_by is null then
    raise exception 'Enter who paid (for example: the customer, or their wife).';
  end if;

  if v_proof is null then
    raise exception 'Take a photo of the signed receipt first.';
  end if;
  if v_proof not like v_actor::text || '/' || v_client.id::text || '/%' then
    raise exception 'That photo does not belong to this payment. Take it again.';
  end if;

  if (p_latitude is null) <> (p_longitude is null)
     or (p_latitude is not null and (p_latitude not between -90 and 90 or p_longitude not between -180 and 180)) then
    raise exception 'The location is not valid.';
  end if;

  insert into public.payment_submissions (
    client_id, user_id, billing_id, amount_claimed, payment_method, payment_date, proof_path, status,
    collected_by, collector_name, paid_by, latitude, longitude, captured_at, client_ref
  ) values (
    v_client.id, coalesce(v_client.user_id, v_actor), v_bill.id, p_amount, 'Cash', public.today_ph(), v_proof, 'Pending',
    v_actor,
    (select coalesce(nullif(u.raw_user_meta_data ->> 'full_name', ''), u.email) from auth.users u where u.id = v_actor),
    left(v_paid_by, 80), p_latitude, p_longitude,
    least(coalesce(p_captured_at, now()), now()), p_client_ref
  )
  returning id into v_id;

  -- Text the customer right away (the web app holds the SMS key and sends it once).
  -- A failed call must never lose the payment.
  begin
    perform net.http_post(
      url := 'https://bizoftph.com/api/sms/cash-collected',
      headers := jsonb_build_object('Content-Type', 'application/json',
        'x-push-secret', (select secret from public.push_config limit 1)),
      body := jsonb_build_object('submission_id', v_id)
    );
  exception when others then
    raise warning 'cash-collected text not queued: %', sqlerrm;
  end;

  return jsonb_build_object('id', v_id, 'repeat', false, 'amount', p_amount, 'bill_id', v_bill.bill_id,
    'client_id', v_client.id, 'customer_name', v_client.customer_name);
end;
$fn$;
revoke execute on function public.collector_submit_cash(uuid, numeric, text, text, double precision, double precision, timestamptz, uuid) from public, anon;
grant execute on function public.collector_submit_cash(uuid, numeric, text, text, double precision, double precision, timestamptz, uuid) to authenticated;

-- What the collector sent lately, with where each one is.
create or replace function public.my_collections(p_days integer default 7)
returns table (
  id uuid,
  created_at timestamptz,
  customer_name text,
  bill_id text,
  amount numeric,
  paid_by text,
  status text,
  reject_reason text,
  receipt_number text
)
language sql
stable
security definer
set search_path to 'public'
as $fn$
  select s.id, s.created_at, c.customer_name, b.bill_id, s.amount_claimed, s.paid_by, s.status,
         coalesce(s.reject_note, s.reject_reason), p.receipt_number
  from public.payment_submissions s
  left join public.clients c on c.id = s.client_id
  left join public.billing b on b.id = s.billing_id
  left join public.payments p on p.id = s.payment_id
  where s.collected_by = auth.uid()
    and s.created_at >= now() - make_interval(days => greatest(1, least(coalesce(p_days, 7), 60)))
  order by s.created_at desc;
$fn$;
revoke execute on function public.my_collections(integer) from public, anon;
grant execute on function public.my_collections(integer) to authenticated;

-- 3. Guards ----------------------------------------------------------------
-- Collection fields are only set by collector_submit_cash, and a person never
-- verifies cash they collected themselves.
create or replace function public.guard_collected_submission()
returns trigger
language plpgsql
set search_path to 'public'
as $fn$
begin
  if tg_op = 'INSERT' then
    if current_user in ('authenticated', 'anon')
       and (NEW.collected_by is not null or NEW.collector_name is not null or NEW.paid_by is not null or NEW.client_ref is not null
            or NEW.latitude is not null or NEW.longitude is not null or NEW.captured_at is not null) then
      raise exception 'Collected payments are sent from the collector screen.';
    end if;
    return NEW;
  end if;

  if NEW.collected_by is distinct from OLD.collected_by or NEW.collector_name is distinct from OLD.collector_name
     or NEW.paid_by is distinct from OLD.paid_by
     or NEW.latitude is distinct from OLD.latitude or NEW.longitude is distinct from OLD.longitude
     or NEW.captured_at is distinct from OLD.captured_at or NEW.client_ref is distinct from OLD.client_ref then
    raise exception 'Collection details cannot be changed.';
  end if;

  if OLD.collected_by is not null and NEW.status is distinct from OLD.status
     and NEW.reviewed_by is not null and NEW.reviewed_by = OLD.collected_by then
    raise exception 'You cannot check cash you collected yourself. Ask another accounting or admin staff.';
  end if;
  return NEW;
end;
$fn$;

drop trigger if exists payment_submission_collected_guard on public.payment_submissions;
create trigger payment_submission_collected_guard
  before insert or update on public.payment_submissions
  for each row execute function public.guard_collected_submission();

-- 4. Morning email: cash not handed in --------------------------------------
-- Collected cash still waiting from before today means it was not handed in.
create or replace function public.collector_cash_not_handed_in()
returns table (tenant_id uuid, collector_id uuid, collector text, payments integer, amount numeric, oldest date)
language sql
stable
security definer
set search_path to 'public'
as $fn$
  select s.tenant_id, s.collected_by,
         coalesce(nullif(u.raw_user_meta_data ->> 'full_name', ''), u.email, 'A collector'),
         count(*)::integer, sum(s.amount_claimed), min((s.created_at at time zone 'Asia/Manila')::date)
  from public.payment_submissions s
  left join auth.users u on u.id = s.collected_by
  where s.collected_by is not null
    and s.status = 'Pending'
    and (s.created_at at time zone 'Asia/Manila')::date < public.today_ph()
  group by s.tenant_id, s.collected_by, u.raw_user_meta_data, u.email;
$fn$;
revoke execute on function public.collector_cash_not_handed_in() from public, anon, authenticated;
grant execute on function public.collector_cash_not_handed_in() to service_role;
