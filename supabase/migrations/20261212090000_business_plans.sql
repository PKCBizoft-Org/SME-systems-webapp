-- Bizoft plans: each business is on Starter, Pro or Business (or none = legacy: everything on, no limit).
-- A plan has a price, a customer limit and a set of features. Bizoft staff can switch single features
-- on/off per business (feature_overrides). Spec: docs/superpowers/specs/2026-12-11-bizoft-tiered-plans-design.md

create or replace function public.feature_catalog() returns text[]
language sql immutable as $$
  select array['inventory', 'collectors', 'attendance', 'sms', 'tracking', 'referrals', 'money',
               'router', 'messenger', 'fraud_guard', 'expansion']::text[];
$$;

create table if not exists public.business_plans (
  key text primary key,
  name text not null,
  monthly_price numeric not null check (monthly_price >= 0),
  customer_limit int check (customer_limit is null or customer_limit >= 0),
  features text[] not null default '{}',
  sort int not null default 0,
  active boolean not null default true,
  check (features <@ public.feature_catalog())
);

insert into public.business_plans (key, name, monthly_price, customer_limit, features, sort) values
  ('starter', 'Starter', 1500, 150, '{}', 1),
  ('pro', 'Pro', 3500, 600, '{inventory,collectors,attendance,sms,tracking,referrals,money}', 2),
  ('business', 'Business', 6500, null, public.feature_catalog(), 3)
on conflict (key) do nothing;

alter table public.business_plans enable row level security;
drop policy if exists business_plans_read on public.business_plans;
create policy business_plans_read on public.business_plans for select to authenticated using (true);

alter table public.tenants
  add column if not exists plan_key text references public.business_plans(key),
  add column if not exists feature_overrides jsonb not null default '{}'::jsonb;

-- Null plan = legacy: every feature on. Otherwise an override wins, else the plan's list.
create or replace function public.tenant_has_feature(p_tenant uuid, p_key text) returns boolean
language sql stable security definer set search_path = public as $$
  select case
    when not (p_key = any (public.feature_catalog())) then false
    when t.plan_key is null then true
    when t.feature_overrides ? p_key then coalesce((t.feature_overrides ->> p_key)::boolean, false)
    else p_key = any (coalesce(p.features, '{}'))
  end
  from public.tenants t
  left join public.business_plans p on p.key = t.plan_key
  where t.id = p_tenant;
$$;

create or replace function public.tenant_features(p_tenant uuid) returns text[]
language sql stable security definer set search_path = public as $$
  select coalesce(array_agg(k order by k), '{}')
  from unnest(public.feature_catalog()) k
  where public.tenant_has_feature(p_tenant, k);
$$;

-- Each line (clients row) counts; terminated, cancelled and rejected ones do not.
create or replace function public.tenant_customer_count(p_tenant uuid) returns int
language sql stable security definer set search_path = public as $$
  select count(*)::int from public.clients c
  where c.tenant_id = p_tenant
    and lower(coalesce(c.installation_status, '')) not in ('terminated', 'cancelled', 'rejected');
$$;

create or replace function public.tenant_customer_limit(p_tenant uuid) returns int
language sql stable security definer set search_path = public as $$
  select p.customer_limit from public.tenants t join public.business_plans p on p.key = t.plan_key
  where t.id = p_tenant;
$$;

create or replace function public.clients_customer_limit() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  v_limit int;
begin
  if new.tenant_id is null
     or lower(coalesce(new.installation_status, '')) in ('terminated', 'cancelled', 'rejected') then
    return new;
  end if;
  -- An update only counts when the line becomes counted (re-activated) or moves to another business.
  if tg_op = 'UPDATE' and old.tenant_id is not distinct from new.tenant_id
     and lower(coalesce(old.installation_status, '')) not in ('terminated', 'cancelled', 'rejected') then
    return new;
  end if;
  v_limit := public.tenant_customer_limit(new.tenant_id);
  if v_limit is not null and public.tenant_customer_count(new.tenant_id) >= v_limit then
    raise exception 'customer_limit_reached' using errcode = 'P0001', hint = 'upgrade_plan';
  end if;
  return new;
end;
$$;
drop trigger if exists aa_clients_customer_limit on public.clients;
create trigger aa_clients_customer_limit before insert or update of installation_status, tenant_id on public.clients
  for each row execute function public.clients_customer_limit();

-- my_business(): same as 20261211120000 plus plan, enabled features, and (staff only) customers used / limit.
drop function if exists public.my_business();
create function public.my_business()
returns table (id uuid, name text, slug text, referral_enabled boolean, referral_reward numeric, referral_fee numeric,
               logo_url text, plan_key text, plan_name text, features text[], customer_limit int, customer_count int)
language sql stable security definer set search_path = public as $$
  with me as (
    select coalesce(
      (select c.tenant_id from public.clients c where c.user_id = auth.uid() limit 1),
      (select tu.tenant_id from public.tenant_users tu where tu.user_id = auth.uid() limit 1)
    ) as tenant_id,
    exists (select 1 from public.tenant_users tu where tu.user_id = auth.uid()) as is_staff
  )
  select t.id, t.name, t.slug, t.referral_enabled, t.referral_reward, t.referral_fee, t.logo_url,
         t.plan_key, p.name, public.tenant_features(t.id),
         case when me.is_staff then p.customer_limit end,
         case when me.is_staff then public.tenant_customer_count(t.id) end
  from me
  join public.tenants t on t.id = me.tenant_id
  left join public.business_plans p on p.key = t.plan_key;
$$;
revoke all on function public.my_business() from public, anon;
grant execute on function public.my_business() to authenticated, service_role;

-- Bizoft staff only ------------------------------------------------------------------------------

create or replace function public.platform_plans() returns setof public.business_plans
language plpgsql stable security definer set search_path = public as $$
begin
  perform public.platform_assert();
  return query select * from public.business_plans order by sort, key;
end;
$$;

create or replace function public.platform_save_plan(p_key text, p_name text, p_price numeric, p_limit int, p_features text[])
returns void language plpgsql security definer set search_path = public as $$
begin
  perform public.platform_assert();
  if not (coalesce(p_features, '{}') <@ public.feature_catalog()) then raise exception 'unknown feature'; end if;
  update public.business_plans set name = coalesce(nullif(trim(p_name), ''), name), monthly_price = p_price,
    customer_limit = p_limit, features = coalesce(p_features, '{}')
  where key = p_key;
  if not found then raise exception 'plan not found'; end if;
end;
$$;

create or replace function public.platform_set_business_plan(p_tenant uuid, p_plan text, p_fee numeric, p_overrides jsonb)
returns void language plpgsql security definer set search_path = public as $$
declare
  v_old numeric;
  v_key text;
begin
  perform public.platform_assert();
  for v_key in select jsonb_object_keys(coalesce(p_overrides, '{}'::jsonb)) loop
    if not (v_key = any (public.feature_catalog())) then raise exception 'unknown feature %', v_key; end if;
  end loop;
  select monthly_fee into v_old from public.tenants where id = p_tenant for update;
  if not found then raise exception 'business not found'; end if;
  update public.tenants set
    plan_key = nullif(p_plan, ''),
    feature_overrides = coalesce(p_overrides, '{}'::jsonb),
    monthly_fee = p_fee,
    -- Same rule as platform_set_business: first bill = the month after a fee is first set.
    fee_starts = case when coalesce(v_old, 0) <= 0 and coalesce(p_fee, 0) > 0
                      then (date_trunc('month', public.manila_today()) + interval '1 month')::date
                      else fee_starts end
  where id = p_tenant;
end;
$$;

create or replace function public.platform_plan_change_preview(p_tenant uuid, p_plan text, p_overrides jsonb)
returns table (loses text[], gains text[], customer_count int, new_limit int)
language plpgsql stable security definer set search_path = public as $$
declare
  v_now text[];
  v_new text[];
  v_plan public.business_plans;
begin
  perform public.platform_assert();
  v_now := public.tenant_features(p_tenant);
  select * into v_plan from public.business_plans where key = nullif(p_plan, '');
  select coalesce(array_agg(k order by k), '{}') into v_new
  from unnest(public.feature_catalog()) k
  where case
    when nullif(p_plan, '') is null then true
    when coalesce(p_overrides, '{}'::jsonb) ? k then coalesce((p_overrides ->> k)::boolean, false)
    else k = any (coalesce(v_plan.features, '{}'))
  end;
  return query select
    coalesce((select array_agg(k order by k) from unnest(v_now) k where not (k = any (v_new))), '{}'),
    coalesce((select array_agg(k order by k) from unnest(v_new) k where not (k = any (v_now))), '{}'),
    public.tenant_customer_count(p_tenant),
    v_plan.customer_limit;
end;
$$;

-- platform_businesses(): same as 20261211090000 plus plan and customers used / limit.
drop function if exists public.platform_businesses();
create function public.platform_businesses()
returns table (id uuid, name text, monthly_fee numeric, locked boolean, in_grace boolean,
               balance numeric, next_due date, logo_url text, locked_manual boolean, fee_starts date,
               plan_key text, feature_overrides jsonb, customer_count int, customer_limit int)
language plpgsql stable security definer set search_path = public as $$
begin
  perform public.platform_assert();
  return query
  select t.id, t.name, t.monthly_fee, public.tenant_is_locked(t.id),
         exists (select 1 from public.business_bills b where b.tenant_id = t.id and b.status = 'unpaid'
                 and b.due_date < public.manila_today() and b.grace_until >= public.manila_today()),
         coalesce((select sum(b.amount - b.paid_amount) from public.business_bills b where b.tenant_id = t.id and b.status = 'unpaid'), 0),
         (select min(b.due_date) from public.business_bills b where b.tenant_id = t.id and b.status = 'unpaid'),
         t.logo_url, t.locked_manual, t.fee_starts,
         t.plan_key, t.feature_overrides, public.tenant_customer_count(t.id), public.tenant_customer_limit(t.id)
  from public.tenants t
  order by t.name;
end;
$$;

revoke execute on function public.platform_plans(), public.platform_save_plan(text, text, numeric, int, text[]),
  public.platform_set_business_plan(uuid, text, numeric, jsonb), public.platform_plan_change_preview(uuid, text, jsonb),
  public.platform_businesses() from public, anon;
grant execute on function public.platform_plans(), public.platform_save_plan(text, text, numeric, int, text[]),
  public.platform_set_business_plan(uuid, text, numeric, jsonb), public.platform_plan_change_preview(uuid, text, jsonb),
  public.platform_businesses() to authenticated;
revoke execute on function public.clients_customer_limit() from public, anon, authenticated;

-- Plan helpers take any business id, so only the server (and definer functions) may call them.
revoke execute on function public.tenant_has_feature(uuid, text), public.tenant_features(uuid),
  public.tenant_customer_count(uuid), public.tenant_customer_limit(uuid) from public, anon, authenticated;
grant execute on function public.tenant_has_feature(uuid, text), public.tenant_features(uuid),
  public.tenant_customer_count(uuid), public.tenant_customer_limit(uuid) to service_role;
