-- Multi-line accounts (PLDT model): one customer login, several lines.
-- A line is a clients row. All lines of a customer share user_id; lines without a login
-- yet are grouped with account_holder_id (the customer's first line). Customer functions
-- take an optional p_client (the line); without it they use the holder line, so older
-- app versions keep working. Referrals stay per person (holder line).

alter table public.clients
  add column if not exists account_holder_id uuid references public.clients(id) on delete set null,
  add column if not exists line_label text;

do $$ begin
  alter table public.clients add constraint clients_line_label_len check (line_label is null or char_length(line_label) <= 40);
exception when duplicate_object then null; end $$;

create index if not exists clients_account_holder_idx on public.clients (account_holder_id) where account_holder_id is not null;

-- ------------------------------------------------------------------ helpers
create or replace function public.line_name(c public.clients)
returns text language sql immutable set search_path to 'public' as $$
  select coalesce(nullif(btrim(c.line_label), ''), nullif(btrim(c.area), ''), c.account_id, 'Line')
$$;

create or replace function public.is_my_line(p_client uuid)
returns boolean language sql stable security definer set search_path to 'public' as $$
  select auth.uid() is not null and exists (select 1 from public.clients where id = p_client and user_id = auth.uid())
$$;

-- The caller's line: the given one (must be theirs) or the holder line.
create or replace function public.my_line(p_client uuid default null)
returns public.clients
language plpgsql stable security definer set search_path to 'public' as $$
declare c public.clients%rowtype;
begin
  if auth.uid() is null then
    raise exception 'You must be signed in.';
  end if;
  if p_client is not null then
    select * into c from public.clients where id = p_client and user_id = auth.uid();
    if not found then
      raise exception 'That line is not on your account.';
    end if;
    return c;
  end if;
  select * into c from public.clients
  where user_id = auth.uid()
  order by (lower(coalesce(installation_status, '')) in ('installed', 'completed', 'done')) desc,
           (account_holder_id is null) desc,
           install_date nulls last, account_id
  limit 1;
  if not found then
    raise exception 'No account found.';
  end if;
  return c;
end;
$$;

-- The caller as a person (referrals, referral code, withdrawals): the holder line, the
-- customer's first record. Stable even when that line is terminated.
create or replace function public.my_main_line()
returns public.clients
language plpgsql stable security definer set search_path to 'public' as $$
declare c public.clients%rowtype;
begin
  if auth.uid() is null then
    raise exception 'You must be signed in.';
  end if;
  select * into c from public.clients
  where user_id = auth.uid()
  order by (account_holder_id is null) desc, install_date nulls last, account_id
  limit 1;
  if not found then
    raise exception 'No account found.';
  end if;
  return c;
end;
$$;

create or replace function public.my_lines()
returns table (id uuid, account_id text, label text, plan_name text, installation_status text,
               is_holder boolean, open_balance numeric)
language plpgsql stable security definer set search_path to 'public' as $$
declare v_holder uuid; v_default uuid;
begin
  if auth.uid() is null then
    return;
  end if;
  select (public.my_main_line()).id into v_holder;
  select (public.my_line()).id into v_default;
  return query
  select c.id, c.account_id, public.line_name(c), c.plan_name, c.installation_status,
         c.id = v_holder,
         coalesce((select sum(b.balance) from public.billing_balances b
                   where b.client_id = c.id and not b.closed and b.balance > 0), 0)
  from public.clients c
  where c.user_id = auth.uid()
  order by c.id = v_default desc, c.install_date nulls last, c.account_id;
exception when others then
  if sqlerrm = 'No account found.' then return; end if;
  raise;
end;
$$;

-- " (Store line)" for customers with 2+ lines, '' otherwise. Used in push texts.
create or replace function public.line_push_suffix(p_client uuid)
returns text language sql stable security definer set search_path to 'public' as $$
  select case when c.user_id is not null
               and (select count(*) from public.clients o where o.user_id = c.user_id) > 1
              then ' (' || public.line_name(c) || ' line)' else '' end
  from public.clients c where c.id = p_client
$$;

-- Another line of the same customer already earned its referrer a reward.
create or replace function public.customer_already_rewarded(p_client uuid)
returns boolean language sql stable security definer set search_path to 'public' as $$
  with me as (select id, user_id, coalesce(account_holder_id, id) as grp from public.clients where id = p_client),
  sib as (
    select c.id from public.clients c, me
    where c.id <> me.id
      and ((me.user_id is not null and c.user_id = me.user_id)
           or coalesce(c.account_holder_id, c.id) = me.grp)
  )
  select exists (select 1 from public.referrals r where r.referred_client_id in (select id from sib))
      or exists (select 1 from public.staff_referral_rewards s where s.client_id in (select id from sib))
$$;

revoke execute on function public.my_line(uuid), public.my_main_line(), public.my_lines(), public.is_my_line(uuid) from public, anon;
grant execute on function public.my_line(uuid), public.my_main_line(), public.my_lines(), public.is_my_line(uuid) to authenticated, service_role;
revoke execute on function public.line_push_suffix(uuid), public.customer_already_rewarded(uuid), public.line_name(public.clients) from public, anon, authenticated;
grant execute on function public.line_push_suffix(uuid), public.customer_already_rewarded(uuid) to service_role;

-- ------------------------------------------------- customer functions take a line
drop function if exists public.active_outages_for_me();
create function public.active_outages_for_me(p_client uuid default null)
returns jsonb language plpgsql stable security definer set search_path to 'public' as $$
declare
  v_client public.clients%rowtype;
  v_out jsonb;
begin
  if auth.uid() is null then
    return '[]'::jsonb;
  end if;
  begin
    v_client := public.my_line(p_client);
  exception when others then
    return '[]'::jsonb;
  end;

  select coalesce(jsonb_agg(jsonb_build_object(
           'id', o.id, 'title', o.title, 'message', o.message, 'starts_at', o.starts_at, 'ends_at', o.ends_at
         ) order by o.starts_at desc), '[]'::jsonb) into v_out
  from public.outages o
  where o.tenant_id = v_client.tenant_id
    and o.resolved_at is null
    and o.starts_at <= now()
    and (
      coalesce(array_length(o.areas, 1), 0) = 0
      or exists (
        select 1 from unnest(o.areas) k
        where position(k in lower(coalesce(v_client.area, '') || ' ' || coalesce(v_client.address, ''))) > 0
      )
    );
  return v_out;
end;
$$;

drop function if exists public.get_install_fee();
create function public.get_install_fee(p_client uuid default null)
returns numeric language plpgsql stable security definer set search_path to 'public' as $$
declare v_tenant uuid;
begin
  begin
    v_tenant := (public.my_line(p_client)).tenant_id;
  exception when others then
    v_tenant := null;
  end;
  return public.install_fee(coalesce(
    v_tenant,
    (select tu.tenant_id from public.tenant_users tu where tu.user_id = auth.uid() limit 1)
  ));
end;
$$;

drop function if exists public.list_plans();
create function public.list_plans(p_client uuid default null)
returns table (plan_name text, price numeric, speed text)
language plpgsql stable security definer set search_path to 'public' as $$
declare v_tenant uuid;
begin
  begin
    v_tenant := (public.my_line(p_client)).tenant_id;
  exception when others then
    return;
  end;
  return query
  select distinct ip.plan_name, ip.price, ip.speed
  from public.internet_plans ip
  where ip.tenant_id = v_tenant and ip.active = true
    and public.plan_open_to_user(ip, auth.uid())
  order by ip.price, ip.plan_name;
end;
$$;

drop function if exists public.set_my_location_pin(double precision, double precision);
create function public.set_my_location_pin(p_lat double precision, p_lon double precision, p_client uuid default null)
returns void language plpgsql security definer set search_path to 'public' as $$
declare v_client uuid;
begin
  if auth.uid() is null then
    raise exception 'You must be signed in.';
  end if;
  if p_lat is null or p_lon is null or p_lat not between 4 and 22 or p_lon not between 116 and 128 then
    raise exception 'That location is not in the Philippines.';
  end if;

  v_client := (public.my_line(p_client)).id;

  update public.clients set latitude = p_lat, longitude = p_lon where id = v_client;

  update public.repair_records
  set latitude = p_lat, longitude = p_lon
  where client_id = v_client
    and lower(coalesce(status, '')) !~ '(complete|resolved|done|fixed|closed|cancel)';
end;
$$;

drop function if exists public.my_reminders();
create function public.my_reminders(p_client uuid default null)
returns table (id bigint, message text, sent_at timestamp with time zone)
language plpgsql stable security definer set search_path to 'public' as $$
declare v_client uuid;
begin
  begin
    v_client := (public.my_line(p_client)).id;
  exception when others then
    return;
  end;
  return query
  select a.id,
         case when a.new_value = 'Overdue reminder (bulk)'
              then 'Your bill is overdue. Please pay in Plan & Bills, or ignore this if you already paid.'
              else a.new_value end,
         a.changed_at
  from public.audit_log a
  where a.field_name = 'customer_reminder' and a.client_id = v_client
  order by a.changed_at desc
  limit 10;
end;
$$;

revoke execute on function public.active_outages_for_me(uuid), public.get_install_fee(uuid), public.list_plans(uuid),
  public.set_my_location_pin(double precision, double precision, uuid), public.my_reminders(uuid) from public, anon;
grant execute on function public.active_outages_for_me(uuid), public.get_install_fee(uuid), public.list_plans(uuid),
  public.set_my_location_pin(double precision, double precision, uuid), public.my_reminders(uuid) to authenticated, service_role;

-- --------------------------------------------- referral functions: holder line
-- They looked up "the client of auth.uid()" with limit 1; with several lines that is
-- arbitrary, so they now use the main (holder) line.
create or replace function public.my_referral_notices()
returns table (id bigint, message text, sent_at timestamp with time zone)
language plpgsql stable security definer set search_path to 'public' as $$
declare v_client uuid;
begin
  begin v_client := (public.my_main_line()).id; exception when others then return; end;
  return query
  select a.id, a.new_value, a.changed_at from public.audit_log a
  where a.field_name = 'referral_used' and a.client_id = v_client
  order by a.changed_at desc limit 20;
end;
$$;

create or replace function public.my_referred_customers()
returns table (client_id uuid, display_name text, stage text, joined_at timestamp with time zone, reward_amount numeric)
language plpgsql stable security definer set search_path to 'public' as $$
declare v_client uuid;
begin
  begin v_client := (public.my_main_line()).id; exception when others then return; end;
  return query
  select
    c.id,
    public.short_person_name(c.customer_name),
    case
      when exists (select 1 from public.referrals r where r.referred_client_id = c.id) then 'Installed'
      when lower(coalesce(c.installation_status, '')) in ('installed', 'completed', 'done') then 'Installed'
      when lower(coalesce(c.installation_status, '')) = 'for installation' then 'Approved, waiting for installation'
      when exists (select 1 from public.payment_submissions s where s.client_id = c.id and s.status = 'Pending')
        or exists (select 1 from public.service_requests sr where sr.client_id = c.id and sr.status = 'Payment Pending')
        then 'Applied, awaiting approval'
      else 'Signed up, no plan yet'
    end,
    (select u.created_at from auth.users u where u.id = c.user_id),
    (select max(r.bonus_amount) from public.referrals r where r.referred_client_id = c.id)
  from public.clients c
  where c.referred_by_client_id = v_client
    and c.user_id is distinct from auth.uid() -- my own extra lines are not referrals
  order by 4 desc nulls last;
end;
$$;

-- my_referrer, set_my_referrer and request_referral_withdrawal are re-created in
-- 20261206151000 with the main-line lookup. get_my_referral_stats and
-- cancel_my_referral_withdrawal already work over all of the login's records.
