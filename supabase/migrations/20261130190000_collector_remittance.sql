-- Collector remittance: the collector hands the day's cash to Accounting.
--  * In the app (My cash) the collector presses "Remit": every cash payment they
--    collected that is not rejected and not yet remitted goes into one remittance
--    with its total (collector_remit).
--  * Accounting (web, Accounting > Remittances) counts the cash and marks it
--    "Cash received" or "Short" with the amount actually received (review_remittance_as).
--    Nobody can receive their own remittance.
--  * Each payment is still verified one by one in Payment verification, as before;
--    remitting is about the physical cash, verifying is about the payment.
--  * The morning email now flags cash not REMITTED from before today
--    (collector_cash_not_handed_in), instead of cash not yet verified.

create table if not exists public.collector_remittances (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  collector_id uuid not null references auth.users(id),
  amount numeric(12, 2) not null check (amount > 0),
  payments integer not null check (payments > 0),
  status text not null default 'submitted' check (status in ('submitted', 'received', 'short')),
  received_amount numeric(12, 2),
  note text,
  received_by uuid references auth.users(id),
  received_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists collector_remittances_tenant_idx on public.collector_remittances (tenant_id, status, created_at desc);
create index if not exists collector_remittances_collector_idx on public.collector_remittances (collector_id, created_at desc);
alter table public.collector_remittances enable row level security;
-- Collectors see their own; reads for staff go through the API (service role).
drop policy if exists collector_remittances_own on public.collector_remittances;
create policy collector_remittances_own on public.collector_remittances
  for select to authenticated using (collector_id = (select auth.uid()));

alter table public.payment_submissions add column if not exists remittance_id uuid references public.collector_remittances(id);
create index if not exists payment_submissions_unremitted_idx
  on public.payment_submissions (collected_by) where collected_by is not null and remittance_id is null;

-- What the signed-in collector holds that is not remitted yet.
create or replace function public.my_unremitted()
returns table (payments integer, amount numeric, oldest timestamptz)
language sql
stable
security definer
set search_path = public
as $$
  select count(*)::integer, coalesce(sum(s.amount_claimed), 0), min(s.created_at)
  from public.payment_submissions s
  where s.collected_by = auth.uid()
    and s.remittance_id is null
    and coalesce(s.status, '') <> 'Rejected';
$$;

-- Hand in everything not remitted yet, as one remittance.
create or replace function public.collector_remit()
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_tenant uuid;
  v_id uuid;
  v_count integer;
  v_amount numeric;
begin
  if v_uid is null then raise exception 'You must be signed in.'; end if;
  select tu.tenant_id into v_tenant from public.tenant_users tu where tu.user_id = v_uid;
  if v_tenant is null or not public.actor_is_collector(v_uid, v_tenant) then
    raise exception 'Only collectors can remit cash.';
  end if;

  -- Lock this collector's open payments so two taps never remit the same cash twice.
  perform 1 from public.payment_submissions s
  where s.collected_by = v_uid and s.remittance_id is null and coalesce(s.status, '') <> 'Rejected'
  for update;

  select count(*), coalesce(sum(s.amount_claimed), 0) into v_count, v_amount
  from public.payment_submissions s
  where s.collected_by = v_uid and s.remittance_id is null and coalesce(s.status, '') <> 'Rejected';
  if v_count = 0 or v_amount <= 0 then
    raise exception 'You have no cash to remit.';
  end if;

  insert into public.collector_remittances (tenant_id, collector_id, amount, payments)
  values (v_tenant, v_uid, v_amount, v_count)
  returning id into v_id;

  update public.payment_submissions s set remittance_id = v_id
  where s.collected_by = v_uid and s.remittance_id is null and coalesce(s.status, '') <> 'Rejected';

  return jsonb_build_object('id', v_id, 'amount', v_amount, 'payments', v_count);
end;
$$;

-- Accounting/admin marks a remittance received (full) or short (less cash than expected).
create or replace function public.review_remittance_as(p_id uuid, p_actor uuid, p_received numeric, p_note text default null)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  r public.collector_remittances%rowtype;
begin
  select * into r from public.collector_remittances where id = p_id for update;
  if not found then raise exception 'Remittance not found.'; end if;
  if not exists (
    select 1 from public.tenant_users tu
    where tu.user_id = p_actor and tu.tenant_id = r.tenant_id and tu.role in ('admin', 'accounting')
  ) then
    raise exception 'Only accounting or admin can receive cash.';
  end if;
  if r.collector_id = p_actor then raise exception 'You cannot receive your own remittance.'; end if;
  if r.status <> 'submitted' then raise exception 'This remittance was already checked.'; end if;
  if p_received is null or p_received < 0 or p_received > r.amount then
    raise exception 'Enter the cash received, from 0 up to %.', r.amount;
  end if;
  if p_received < r.amount and coalesce(trim(p_note), '') = '' then
    raise exception 'Say why the cash is short.';
  end if;

  update public.collector_remittances
  set status = case when p_received = r.amount then 'received' else 'short' end,
      received_amount = p_received,
      note = nullif(trim(coalesce(p_note, '')), ''),
      received_by = p_actor,
      received_at = now()
  where id = p_id;
  return jsonb_build_object('status', case when p_received = r.amount then 'received' else 'short' end);
end;
$$;

-- Morning email: cash collected before today that the collector has not remitted.
create or replace function public.collector_cash_not_handed_in()
returns table (tenant_id uuid, collector_id uuid, collector text, payments integer, amount numeric, oldest date)
language sql
stable
security definer
set search_path to 'public'
as $function$
  select s.tenant_id, s.collected_by,
         coalesce(nullif(u.raw_user_meta_data ->> 'full_name', ''), u.email, 'A collector'),
         count(*)::integer, sum(s.amount_claimed), min((s.created_at at time zone 'Asia/Manila')::date)
  from public.payment_submissions s
  left join auth.users u on u.id = s.collected_by
  where s.collected_by is not null
    and s.remittance_id is null
    and coalesce(s.status, '') <> 'Rejected'
    and (s.created_at at time zone 'Asia/Manila')::date < public.today_ph()
  group by s.tenant_id, s.collected_by, u.raw_user_meta_data, u.email;
$function$;

revoke execute on function public.my_unremitted() from public, anon;
revoke execute on function public.collector_remit() from public, anon;
revoke execute on function public.review_remittance_as(uuid, uuid, numeric, text) from public, anon, authenticated;
grant execute on function public.my_unremitted() to authenticated;
grant execute on function public.collector_remit() to authenticated;
grant execute on function public.review_remittance_as(uuid, uuid, numeric, text) to service_role;
