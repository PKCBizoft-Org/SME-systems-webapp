-- Plan follow-ups after the go-live review:
-- 1. A per-business feature override must be true or false. A stored value of any other type now
--    reads as "off" instead of breaking every request with a cast error.
-- 2. The customer limit takes a per-business lock before counting, so two sign-ups at the same
--    moment cannot both slip in as the last allowed customer.

create or replace function public.tenant_has_feature(p_tenant uuid, p_key text) returns boolean
language sql stable security definer set search_path = public as $$
  select case
    when not (p_key = any (public.feature_catalog())) then false
    when t.plan_key is null then true
    when t.feature_overrides ? p_key then
      case when jsonb_typeof(t.feature_overrides -> p_key) = 'boolean'
           then (t.feature_overrides -> p_key)::boolean else false end
    else p_key = any (coalesce(p.features, '{}'))
  end
  from public.tenants t
  left join public.business_plans p on p.key = t.plan_key
  where t.id = p_tenant;
$$;

create or replace function public.check_feature_overrides(p_overrides jsonb) returns void
language plpgsql immutable set search_path = public as $$
declare
  v_key text;
  v_val jsonb;
begin
  if p_overrides is null then return; end if;
  if jsonb_typeof(p_overrides) <> 'object' then raise exception 'feature overrides must be an object'; end if;
  for v_key, v_val in select key, value from jsonb_each(p_overrides) loop
    if not (v_key = any (public.feature_catalog())) then raise exception 'unknown feature %', v_key; end if;
    if jsonb_typeof(v_val) <> 'boolean' then raise exception 'override for % must be true or false', v_key; end if;
  end loop;
end;
$$;
revoke execute on function public.check_feature_overrides(jsonb) from public, anon;

create or replace function public.platform_set_business_plan(p_tenant uuid, p_plan text, p_fee numeric, p_overrides jsonb)
returns void language plpgsql security definer set search_path = public as $$
declare
  v_old numeric;
begin
  perform public.platform_assert();
  perform public.check_feature_overrides(p_overrides);
  select monthly_fee into v_old from public.tenants where id = p_tenant for update;
  if not found then raise exception 'business not found'; end if;
  update public.tenants set
    plan_key = nullif(p_plan, ''),
    feature_overrides = coalesce(p_overrides, '{}'::jsonb),
    monthly_fee = p_fee,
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
  perform public.check_feature_overrides(p_overrides);
  v_now := public.tenant_features(p_tenant);
  select * into v_plan from public.business_plans where key = nullif(p_plan, '');
  select coalesce(array_agg(k order by k), '{}') into v_new
  from unnest(public.feature_catalog()) k
  where case
    when nullif(p_plan, '') is null then true
    when coalesce(p_overrides, '{}'::jsonb) ? k then (p_overrides -> k)::boolean
    else k = any (coalesce(v_plan.features, '{}'))
  end;
  return query select
    coalesce((select array_agg(k order by k) from unnest(v_now) k where not (k = any (v_new))), '{}'),
    coalesce((select array_agg(k order by k) from unnest(v_new) k where not (k = any (v_now))), '{}'),
    public.tenant_customer_count(p_tenant),
    v_plan.customer_limit;
end;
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
  if tg_op = 'UPDATE' and old.tenant_id is not distinct from new.tenant_id
     and lower(coalesce(old.installation_status, '')) not in ('terminated', 'cancelled', 'rejected') then
    return new;
  end if;
  v_limit := public.tenant_customer_limit(new.tenant_id);
  if v_limit is not null then
    -- One sign-up at a time per business while counting (held until the transaction ends).
    perform pg_advisory_xact_lock(hashtextextended('customer_limit:' || new.tenant_id::text, 0));
    if public.tenant_customer_count(new.tenant_id) >= v_limit then
      raise exception 'customer_limit_reached' using errcode = 'P0001', hint = 'upgrade_plan';
    end if;
  end if;
  return new;
end;
$$;
revoke execute on function public.clients_customer_limit() from public, anon, authenticated;
