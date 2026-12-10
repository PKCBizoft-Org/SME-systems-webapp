-- Bizoft bills each business (tenant) a flat monthly fee.
-- Only platform admins (platform_admins / user_is_global_admin()) see or change any of it.
-- A bill unpaid past its grace period locks the business (see tenant_is_locked); paying it in full unlocks.
-- A business with no fee (null or 0) is never billed. Dates are Asia/Manila, like customer billing.

alter table public.tenants
  add column if not exists monthly_fee numeric check (monthly_fee is null or monthly_fee >= 0),
  add column if not exists bill_day int not null default 1 check (bill_day between 1 and 28),
  add column if not exists due_days int not null default 9 check (due_days between 0 and 60),
  add column if not exists grace_days int not null default 5 check (grace_days between 0 and 60),
  add column if not exists fee_starts date,
  add column if not exists locked_manual boolean not null default false,
  add column if not exists automation_resume_at timestamptz,
  add column if not exists logo_url text;

create table if not exists public.business_bills (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  period date not null check (extract(day from period) = 1),
  amount numeric not null check (amount >= 0),
  due_date date not null,
  grace_until date not null,
  paid_amount numeric not null default 0,
  status text not null default 'unpaid' check (status in ('unpaid', 'paid')),
  created_at timestamptz not null default now(),
  unique (tenant_id, period)
);
create index if not exists business_bills_unpaid_idx on public.business_bills (tenant_id, grace_until) where status = 'unpaid';

create table if not exists public.business_payments (
  id uuid primary key default gen_random_uuid(),
  bill_id uuid not null references public.business_bills(id) on delete cascade,
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  amount numeric not null check (amount > 0),
  method text not null check (method in ('cash', 'gcash', 'bank')),
  reference text,
  paid_at timestamptz not null default now(),
  recorded_by uuid
);
create index if not exists business_payments_bill_idx on public.business_payments (bill_id);

create table if not exists public.platform_settings (
  id int primary key default 1 check (id = 1),
  gcash_number text,
  gcash_qr_url text,
  bank_name text,
  bank_account_name text,
  bank_account_number text,
  updated_at timestamptz not null default now()
);
-- Start from PKC NetLink's GCash QR while PKC is still testing (spec, user answer 2026-12-10).
insert into public.platform_settings (id, gcash_qr_url)
select 1, (select t.gcash_qr_url from public.tenants t where t.name = 'PKC NetLink' limit 1)
on conflict (id) do nothing;

alter table public.business_bills enable row level security;
alter table public.business_payments enable row level security;
alter table public.platform_settings enable row level security;
drop policy if exists business_bills_platform on public.business_bills;
create policy business_bills_platform on public.business_bills for all to authenticated
  using (public.user_is_global_admin()) with check (public.user_is_global_admin());
drop policy if exists business_payments_platform on public.business_payments;
create policy business_payments_platform on public.business_payments for all to authenticated
  using (public.user_is_global_admin()) with check (public.user_is_global_admin());
drop policy if exists platform_settings_platform on public.platform_settings;
create policy platform_settings_platform on public.platform_settings for all to authenticated
  using (public.user_is_global_admin()) with check (public.user_is_global_admin());
revoke all on public.business_bills, public.business_payments, public.platform_settings from anon;

create or replace function public.manila_today() returns date
language sql stable set search_path = public as $$
  select (now() at time zone 'Asia/Manila')::date;
$$;

-- Locked = locked by hand, or a bill still unpaid after its grace period.
create or replace function public.tenant_is_locked(p_tenant uuid, p_today date default null)
returns boolean language sql stable security definer set search_path = public as $$
  select coalesce((select t.locked_manual from public.tenants t where t.id = p_tenant), false)
      or exists (
        select 1 from public.business_bills b
        where b.tenant_id = p_tenant and b.status = 'unpaid'
          and b.grace_until < coalesce(p_today, public.manila_today())
      );
$$;

-- Makes this month's bill for every business whose bill day is p_day. Safe to run twice.
create or replace function public.generate_business_bills(p_day date default null)
returns int language plpgsql security definer set search_path = public as $$
declare
  v_day date := coalesce(p_day, public.manila_today());
  v_period date := date_trunc('month', v_day)::date;
  v_count int;
begin
  insert into public.business_bills (tenant_id, period, amount, due_date, grace_until)
  select t.id, v_period, t.monthly_fee, v_day + t.due_days, v_day + t.due_days + t.grace_days
  from public.tenants t
  where t.monthly_fee > 0
    and t.fee_starts is not null and t.fee_starts <= v_period
    and extract(day from v_day) = t.bill_day
  on conflict (tenant_id, period) do nothing;
  get diagnostics v_count = row_count;
  return v_count;
end;
$$;
revoke execute on function public.generate_business_bills(date) from public, anon, authenticated;

create or replace function public.platform_assert() returns void
language plpgsql stable security definer set search_path = public as $$
begin
  if not public.user_is_global_admin() then
    raise exception 'not allowed' using errcode = '42501';
  end if;
end;
$$;

-- Unlock side effect: customer automation waits 3 more days so staff can clear pending payments.
create or replace function public.business_note_unlock(p_tenant uuid, p_was_locked boolean)
returns void language plpgsql security definer set search_path = public as $$
begin
  if p_was_locked and not public.tenant_is_locked(p_tenant) then
    update public.tenants set automation_resume_at = now() + interval '3 days' where id = p_tenant;
  end if;
end;
$$;
revoke execute on function public.business_note_unlock(uuid, boolean) from public, anon, authenticated;

create or replace function public.platform_businesses()
returns table (id uuid, name text, monthly_fee numeric, locked boolean, in_grace boolean,
               balance numeric, next_due date, logo_url text, locked_manual boolean, fee_starts date)
language plpgsql stable security definer set search_path = public as $$
begin
  perform public.platform_assert();
  return query
  select t.id, t.name, t.monthly_fee, public.tenant_is_locked(t.id),
         exists (select 1 from public.business_bills b where b.tenant_id = t.id and b.status = 'unpaid'
                 and b.due_date < public.manila_today() and b.grace_until >= public.manila_today()),
         coalesce((select sum(b.amount - b.paid_amount) from public.business_bills b where b.tenant_id = t.id and b.status = 'unpaid'), 0),
         (select min(b.due_date) from public.business_bills b where b.tenant_id = t.id and b.status = 'unpaid'),
         t.logo_url, t.locked_manual, t.fee_starts
  from public.tenants t
  order by t.name;
end;
$$;

create or replace function public.platform_business_bills(p_tenant uuid)
returns setof public.business_bills language plpgsql stable security definer set search_path = public as $$
begin
  perform public.platform_assert();
  return query select * from public.business_bills b where b.tenant_id = p_tenant order by b.period desc;
end;
$$;

create or replace function public.platform_bill_payments(p_bill uuid)
returns setof public.business_payments language plpgsql stable security definer set search_path = public as $$
begin
  perform public.platform_assert();
  return query select * from public.business_payments p where p.bill_id = p_bill order by p.paid_at desc;
end;
$$;

create or replace function public.platform_set_business(p_tenant uuid, p_fee numeric, p_bill_day int,
  p_due_days int, p_grace_days int, p_logo_url text)
returns void language plpgsql security definer set search_path = public as $$
declare
  v_old numeric;
begin
  perform public.platform_assert();
  select monthly_fee into v_old from public.tenants where id = p_tenant for update;
  if not found then raise exception 'business not found'; end if;
  update public.tenants set
    monthly_fee = p_fee,
    bill_day = coalesce(p_bill_day, bill_day),
    due_days = coalesce(p_due_days, due_days),
    grace_days = coalesce(p_grace_days, grace_days),
    logo_url = p_logo_url,
    -- First bill = the month after the fee is first set (no proration).
    fee_starts = case when coalesce(v_old, 0) <= 0 and coalesce(p_fee, 0) > 0
                      then (date_trunc('month', public.manila_today()) + interval '1 month')::date
                      else fee_starts end
  where id = p_tenant;
end;
$$;

create or replace function public.platform_record_payment(p_bill uuid, p_amount numeric, p_method text, p_reference text)
returns public.business_bills language plpgsql security definer set search_path = public as $$
declare
  v_bill public.business_bills;
  v_was boolean;
begin
  perform public.platform_assert();
  if p_amount is null or p_amount <= 0 then raise exception 'amount must be more than 0'; end if;
  if p_method not in ('cash', 'gcash', 'bank') then raise exception 'method must be cash, gcash or bank'; end if;
  select * into v_bill from public.business_bills where id = p_bill for update;
  if not found then raise exception 'bill not found'; end if;
  v_was := public.tenant_is_locked(v_bill.tenant_id);
  insert into public.business_payments (bill_id, tenant_id, amount, method, reference, recorded_by)
  values (p_bill, v_bill.tenant_id, p_amount, p_method, nullif(trim(p_reference), ''), auth.uid());
  update public.business_bills set
    paid_amount = paid_amount + p_amount,
    status = case when paid_amount + p_amount >= amount then 'paid' else 'unpaid' end
  where id = p_bill returning * into v_bill;
  perform public.business_note_unlock(v_bill.tenant_id, v_was);
  return v_bill;
end;
$$;

create or replace function public.platform_set_lock(p_tenant uuid, p_locked boolean)
returns void language plpgsql security definer set search_path = public as $$
declare
  v_was boolean;
begin
  perform public.platform_assert();
  v_was := public.tenant_is_locked(p_tenant);
  update public.tenants set locked_manual = coalesce(p_locked, false) where id = p_tenant;
  perform public.business_note_unlock(p_tenant, v_was);
end;
$$;

create or replace function public.platform_save_payment_details(p_gcash_number text, p_gcash_qr_url text,
  p_bank_name text, p_bank_account_name text, p_bank_account_number text)
returns void language plpgsql security definer set search_path = public as $$
begin
  perform public.platform_assert();
  insert into public.platform_settings (id, gcash_number, gcash_qr_url, bank_name, bank_account_name, bank_account_number, updated_at)
  values (1, p_gcash_number, p_gcash_qr_url, p_bank_name, p_bank_account_name, p_bank_account_number, now())
  on conflict (id) do update set gcash_number = excluded.gcash_number, gcash_qr_url = excluded.gcash_qr_url,
    bank_name = excluded.bank_name, bank_account_name = excluded.bank_account_name,
    bank_account_number = excluded.bank_account_number, updated_at = now();
end;
$$;

revoke execute on function public.platform_businesses(), public.platform_business_bills(uuid), public.platform_bill_payments(uuid),
  public.platform_set_business(uuid, numeric, int, int, int, text), public.platform_record_payment(uuid, numeric, text, text),
  public.platform_set_lock(uuid, boolean), public.platform_save_payment_details(text, text, text, text, text) from anon;

-- Daily at 00:05 Manila (16:05 UTC).
do $$
begin
  perform cron.unschedule('bizoft-business-bills') where exists (select 1 from cron.job where jobname = 'bizoft-business-bills');
  perform cron.schedule('bizoft-business-bills', '5 16 * * *', 'select public.generate_business_bills()');
exception when others then
  raise notice 'pg_cron schedule was not created: %', sqlerrm;
end;
$$;

-- Lock status of any business is not for signed-in users to query directly
-- (staff learn their own through my_business_lock()). Callers are SECURITY DEFINER helpers.
revoke execute on function public.tenant_is_locked(uuid, date) from public, anon, authenticated;
