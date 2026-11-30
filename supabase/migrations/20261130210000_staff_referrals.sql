-- Staff referrals: every staff member (technician, collector, inventory, accounting,
-- admin) can refer customers with their own code. Customer referrals are unchanged.
--  * staff_referral_codes: one code per staff member, "S" + 6 characters, never the
--    same as a customer code.
--  * clients.referred_by_staff_id: set at sign-up (code in the sign-up form) or later
--    with set_my_referrer, before installation, same as customer codes.
--  * award_referral: once the referred customer is installed on an active plan and
--    their installation payment is verified (same rule as customer referrals), the
--    staff member earns the business's referral reward in staff_referral_rewards.
--  * Accounting pays it in cash and marks it paid (web, via staff_referral_mark_paid_as).

create table if not exists public.staff_referral_codes (
  user_id uuid primary key references auth.users(id) on delete cascade,
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  code text not null unique,
  created_at timestamptz not null default now()
);
alter table public.staff_referral_codes enable row level security;
drop policy if exists staff_referral_codes_own on public.staff_referral_codes;
create policy staff_referral_codes_own on public.staff_referral_codes
  for select to authenticated using (user_id = (select auth.uid()));

alter table public.clients add column if not exists referred_by_staff_id uuid references auth.users(id);

create table if not exists public.staff_referral_rewards (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  staff_user_id uuid not null references auth.users(id),
  client_id uuid not null unique references public.clients(id) on delete cascade,
  amount numeric(10, 2) not null check (amount > 0),
  status text not null default 'Eligible' check (status in ('Eligible', 'Paid')),
  eligible_at timestamptz not null default now(),
  paid_at timestamptz,
  paid_by uuid references auth.users(id),
  note text
);
create index if not exists staff_referral_rewards_tenant_idx on public.staff_referral_rewards (tenant_id, status);
alter table public.staff_referral_rewards enable row level security;
drop policy if exists staff_referral_rewards_own on public.staff_referral_rewards;
create policy staff_referral_rewards_own on public.staff_referral_rewards
  for select to authenticated using (staff_user_id = (select auth.uid()));

-- Staff code owner (any staff role, not customers), or nothing.
create or replace function public.staff_code_owner(p_code text)
returns table (user_id uuid, tenant_id uuid, name text)
language sql
stable
security definer
set search_path = public
as $$
  select s.user_id, s.tenant_id,
         coalesce(nullif(btrim(up.full_name), ''), split_part(u.email, '@', 1))
  from public.staff_referral_codes s
  join public.tenant_users tu on tu.user_id = s.user_id and tu.tenant_id = s.tenant_id and tu.role <> 'customer'
  left join public.user_profiles up on up.user_id = s.user_id
  left join auth.users u on u.id = s.user_id
  where upper(s.code) = upper(btrim(coalesce(p_code, '')))
  limit 1;
$$;
revoke execute on function public.staff_code_owner(text) from public, anon, authenticated;

-- The signed-in staff member's code (made on first use), totals and the customers they referred.
create or replace function public.my_staff_referral()
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_tenant uuid;
  v_code text;
  v_reward numeric;
  v_enabled boolean;
begin
  if v_uid is null then raise exception 'You must be signed in.'; end if;
  select tu.tenant_id into v_tenant from public.tenant_users tu where tu.user_id = v_uid and tu.role <> 'customer';
  if v_tenant is null then raise exception 'Only staff have a staff referral code.'; end if;

  select code into v_code from public.staff_referral_codes where user_id = v_uid;
  if v_code is null then
    loop
      v_code := 'S' || upper(substr(translate(md5(gen_random_uuid()::text), '01', ''), 1, 6));
      exit when length(v_code) = 7
        and not exists (select 1 from public.staff_referral_codes where upper(code) = v_code)
        and not exists (select 1 from public.clients where upper(referral_code) = v_code);
    end loop;
    insert into public.staff_referral_codes (user_id, tenant_id, code) values (v_uid, v_tenant, v_code)
    on conflict (user_id) do nothing;
    select code into v_code from public.staff_referral_codes where user_id = v_uid;
  end if;

  select referral_enabled, referral_reward into v_enabled, v_reward from public.tenants where id = v_tenant;

  return jsonb_build_object(
    'code', v_code,
    'enabled', coalesce(v_enabled, false),
    'reward', coalesce(v_reward, 0),
    'earned', coalesce((select sum(amount) from public.staff_referral_rewards where staff_user_id = v_uid), 0),
    'paid', coalesce((select sum(amount) from public.staff_referral_rewards where staff_user_id = v_uid and status = 'Paid'), 0),
    'customers', coalesce((
      select jsonb_agg(jsonb_build_object(
        'name', public.short_person_name(c.customer_name),
        'status', case
          when r.status = 'Paid' then 'Paid'
          when r.id is not null then 'Earned'
          when lower(coalesce(c.installation_status, '')) in ('installed', 'completed', 'done') then 'Installed, waiting for payment'
          else 'Waiting for installation' end,
        'amount', r.amount,
        'installed', c.install_date
      ) order by c.install_date desc nulls first, c.customer_name)
      from public.clients c
      left join public.staff_referral_rewards r on r.client_id = c.id
      where c.referred_by_staff_id = v_uid
    ), '[]'::jsonb)
  );
end;
$$;
revoke execute on function public.my_staff_referral() from public, anon;
grant execute on function public.my_staff_referral() to authenticated;

-- Accounting/admin paid a staff reward in cash.
create or replace function public.staff_referral_mark_paid_as(p_id uuid, p_actor uuid, p_note text default null)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  r public.staff_referral_rewards%rowtype;
begin
  select * into r from public.staff_referral_rewards where id = p_id for update;
  if not found then raise exception 'Reward not found.'; end if;
  if not exists (
    select 1 from public.tenant_users tu
    where tu.user_id = p_actor and tu.tenant_id = r.tenant_id and tu.role in ('admin', 'accounting')
  ) then
    raise exception 'Only accounting or admin can pay rewards.';
  end if;
  if r.staff_user_id = p_actor then raise exception 'You cannot pay your own reward.'; end if;
  if r.status = 'Paid' then raise exception 'This reward was already paid.'; end if;
  update public.staff_referral_rewards
  set status = 'Paid', paid_at = now(), paid_by = p_actor, note = nullif(btrim(coalesce(p_note, '')), '')
  where id = p_id;
  perform public.team_push(r.staff_user_id, 'Referral reward paid',
    format('PHP %s for your referral was paid in cash.', trim_scale(r.amount)));
end;
$$;
revoke execute on function public.staff_referral_mark_paid_as(uuid, uuid, text) from public, anon, authenticated;
grant execute on function public.staff_referral_mark_paid_as(uuid, uuid, text) to service_role;

-- Sign-up: a staff code works like a customer code (same business rules).
create or replace function public.create_customer_client(p_uid uuid)
returns uuid
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  v_id uuid;
  v_role text;
  v_email text;
  v_meta jsonb;
  v_mobile text;
  v_referrer uuid;
  v_ref_tenant uuid;
  v_staff uuid;
  v_chosen uuid;
  v_tenant uuid;
  v_pick text;
  up public.user_profiles%rowtype;
begin
  select id into v_id from public.clients where user_id = p_uid limit 1;
  if v_id is not null then
    return v_id;
  end if;

  select role into v_role from public.profiles where id = p_uid;
  if coalesce(v_role, 'customer') <> 'customer' then
    return null;
  end if;

  select email, raw_user_meta_data into v_email, v_meta from auth.users where id = p_uid;
  select * into up from public.user_profiles where user_id = p_uid;

  v_mobile := coalesce(nullif(btrim(up.mobile_number), ''), nullif(btrim(v_meta ->> 'mobile_number'), ''));

  if up.user_id is not null and up.mobile_number is null and v_mobile is not null then
    update public.user_profiles set mobile_number = v_mobile where user_id = p_uid;
  end if;

  v_pick := nullif(btrim(coalesce(v_meta ->> 'business', '')), '');
  if v_pick is not null then
    select t.id into v_chosen
    from public.tenants t
    where t.listed and (lower(t.slug) = lower(v_pick) or t.id::text = v_pick)
    limit 1;
  end if;

  select c.id, c.tenant_id into v_referrer, v_ref_tenant
  from public.clients c
  where nullif(btrim(v_meta ->> 'referral_code'), '') is not null
    and upper(c.referral_code) = upper(btrim(v_meta ->> 'referral_code'))
  limit 1;

  -- Not a customer's code: maybe a staff member's.
  if v_referrer is null and nullif(btrim(v_meta ->> 'referral_code'), '') is not null then
    select o.user_id, o.tenant_id into v_staff, v_ref_tenant from public.staff_code_owner(v_meta ->> 'referral_code') o;
  end if;

  if (v_referrer is not null or v_staff is not null) and v_chosen is not null and v_ref_tenant <> v_chosen then
    v_referrer := null;
    v_staff := null;
    v_ref_tenant := null;
  end if;

  v_tenant := coalesce(
    v_ref_tenant,
    v_chosen,
    (select t.id from public.tenants t where t.listed order by t.name limit 1)
  );

  if v_tenant is null then
    raise exception 'No business is open for sign-ups right now.';
  end if;

  insert into public.clients (
    tenant_id, user_id, customer_name, email, mobile_number,
    area, address, account_status, installation_status, referred_by_client_id, referred_by_staff_id
  ) values (
    v_tenant, p_uid,
    coalesce(nullif(btrim(up.full_name), ''), split_part(v_email, '@', 1)),
    v_email, v_mobile, up.purok, up.purok, 'Inactive', 'Pending', v_referrer, v_staff
  )
  returning id into v_id;

  return v_id;
end;
$function$;

-- Adding a code later (before installation): customer codes first, then staff codes.
create or replace function public.set_my_referrer(p_code text)
returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  me public.clients%rowtype;
  ref public.clients%rowtype;
  v_staff uuid;
  v_staff_name text;
  v_code text := upper(btrim(coalesce(p_code, '')));
begin
  if auth.uid() is null then
    raise exception 'You must be signed in.';
  end if;

  select * into me from public.clients where user_id = auth.uid() limit 1;
  if not found then
    raise exception 'Your customer account could not be found.';
  end if;

  if v_code = '' then
    raise exception 'Enter the referral code.';
  end if;

  if me.referred_by_client_id is not null or me.referred_by_staff_id is not null then
    raise exception 'You already have a referrer.';
  end if;

  if lower(coalesce(me.installation_status, '')) in ('installed', 'completed', 'done')
     or exists (select 1 from public.referrals where referred_client_id = me.id)
     or exists (select 1 from public.staff_referral_rewards where client_id = me.id) then
    raise exception 'Referral codes can only be added before your installation is done.';
  end if;

  select * into ref from public.clients where upper(referral_code) = v_code and tenant_id = me.tenant_id limit 1;
  if not found then
    select o.user_id, o.name into v_staff, v_staff_name
    from public.staff_code_owner(v_code) o where o.tenant_id = me.tenant_id;
    if v_staff is null then
      raise exception 'That referral code was not found. Check it with your friend.';
    end if;
    perform set_config('app.bypass_client_guard', 'on', true);
    update public.clients set referred_by_staff_id = v_staff where id = me.id;
    perform set_config('app.bypass_client_guard', 'off', true);
    return jsonb_build_object('referrer_name', public.short_person_name(v_staff_name));
  end if;

  if ref.id = me.id then
    raise exception 'You cannot use your own referral code.';
  end if;

  if public.referral_chain_has(ref.id, me.id) then
    raise exception 'You cannot use the code of someone you referred, directly or through their friends.';
  end if;

  perform set_config('app.bypass_client_guard', 'on', true);
  update public.clients set referred_by_client_id = ref.id where id = me.id;
  perform set_config('app.bypass_client_guard', 'off', true);

  return jsonb_build_object('referrer_name', public.short_person_name(ref.customer_name));
end;
$function$;

-- Reward: customer referrer (unchanged) or staff referrer (staff_referral_rewards).
create or replace function public.award_referral(p_client_id uuid)
returns void
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  v_referrer uuid;
  v_staff uuid;
  v_code text;
  v_referral uuid;
  v_friend text;
  v_referrer_user uuid;
  v_referrer_tenant uuid;
  v_plan text;
  v_tenant uuid;
  v_status text;
  v_enabled boolean;
  v_amount numeric;
begin
  select referred_by_client_id, referred_by_staff_id, customer_name, plan_name, tenant_id, installation_status
    into v_referrer, v_staff, v_friend, v_plan, v_tenant, v_status
  from public.clients where id = p_client_id;
  if v_referrer = p_client_id then
    v_referrer := null;
  end if;
  if v_referrer is null and v_staff is null then
    return;
  end if;

  select referral_enabled, referral_reward into v_enabled, v_amount
  from public.tenants where id = v_tenant;
  if not coalesce(v_enabled, false) or coalesce(v_amount, 0) <= 0 then
    return;
  end if;

  if nullif(btrim(coalesce(v_plan, '')), '') is null
     or not exists (
       select 1 from public.internet_plans ip
       where ip.tenant_id = v_tenant and ip.plan_name = v_plan and ip.active = true
     )
     or lower(coalesce(v_status, '')) not in ('installed', 'completed', 'done') then
    return;
  end if;

  if not exists (
    select 1 from public.payment_submissions
    where client_id = p_client_id and lower(status) = 'verified' and service_request_id is not null
  ) then
    return;
  end if;

  -- Staff referrer: still staff of this business.
  if v_referrer is null then
    if not exists (
      select 1 from public.tenant_users tu where tu.user_id = v_staff and tu.tenant_id = v_tenant and tu.role <> 'customer'
    ) or exists (select 1 from public.staff_referral_rewards where client_id = p_client_id) then
      return;
    end if;
    insert into public.staff_referral_rewards (tenant_id, staff_user_id, client_id, amount)
    values (v_tenant, v_staff, p_client_id, v_amount);
    perform public.team_push(
      v_staff,
      'You earned a referral reward',
      format('%s is now connected. PHP %s is waiting for you at Accounting.',
        coalesce(nullif(btrim(v_friend), ''), 'The customer you referred'),
        trim_scale(v_amount))
    );
    return;
  end if;

  select referral_code, user_id, tenant_id into v_code, v_referrer_user, v_referrer_tenant
  from public.clients where id = v_referrer;

  if v_referrer_tenant is distinct from v_tenant then
    return;
  end if;

  if public.referral_chain_has(v_referrer, p_client_id) then
    return;
  end if;

  if exists (select 1 from public.referrals where referred_client_id = p_client_id) then
    return;
  end if;

  insert into public.referrals (
    referrer_client_id, referred_client_id, referral_code,
    status, bonus_amount, bonus_status, bonus_eligible_at
  ) values (
    v_referrer, p_client_id, v_code,
    'Successful', v_amount, 'Eligible', now()
  )
  returning id into v_referral;

  insert into public.referral_rewards (referral_id, referrer_client_id, amount, status, eligible_at)
  values (v_referral, v_referrer, v_amount, 'Eligible', now());

  if v_referrer_user is not null then
    perform public.team_push(
      v_referrer_user,
      'You earned a referral reward',
      format('%s is now connected. PHP %s was added to your referral balance.',
        coalesce(nullif(btrim(v_friend), ''), 'Your friend'),
        trim_scale(v_amount))
    );
  end if;
end;
$function$;
