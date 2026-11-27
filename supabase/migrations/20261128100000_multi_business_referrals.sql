-- More than one business on BIZOFT.
--
-- 1. Each business (tenant) gets its own referral settings: on/off, reward and
--    transfer fee. PKC NetLink keeps PHP 250 / PHP 5 (the column defaults).
-- 2. A business can be listed publicly (download page, sign-up picker) with a slug.
-- 3. Security: a referral only counts inside one business. Before this, a
--    customer of business B could sign up with a code from business A, and
--    award_referral would pay A's reward for a customer A never had.
-- 4. A new customer joins the business they chose at sign-up (or their
--    referrer's business), not the hard-coded PKC NetLink id.

alter table public.tenants
  add column if not exists slug text,
  add column if not exists listed boolean not null default false,
  add column if not exists referral_enabled boolean not null default true,
  add column if not exists referral_reward numeric(10, 2) not null default 250,
  add column if not exists referral_fee numeric(10, 2) not null default 5;

do $$ begin
  alter table public.tenants add constraint tenants_referral_amounts_check
    check (referral_reward >= 0 and referral_fee >= 0);
exception when duplicate_object then null; end $$;

create unique index if not exists tenants_slug_key on public.tenants (slug) where slug is not null;

update public.tenants
set slug = 'pkc-netlink', listed = true
where id = '4eefc34f-5475-4c54-886b-9d833ef3997a';


-- Businesses a new customer can join (download page, sign-up). Public data only.
create or replace function public.public_businesses()
returns table (id uuid, name text, slug text, referral_enabled boolean, referral_reward numeric, referral_fee numeric)
language sql
stable
security definer
set search_path to 'public'
as $$
  select t.id, t.name, t.slug, t.referral_enabled, t.referral_reward, t.referral_fee
  from public.tenants t
  where t.listed
  order by t.name;
$$;

revoke all on function public.public_businesses() from public;
grant execute on function public.public_businesses() to anon, authenticated, service_role;


-- The business the signed-in person belongs to (customer or staff), for app branding
-- and the Refer & Earn screen.
create or replace function public.my_business()
returns table (id uuid, name text, slug text, referral_enabled boolean, referral_reward numeric, referral_fee numeric)
language sql
stable
security definer
set search_path to 'public'
as $$
  select t.id, t.name, t.slug, t.referral_enabled, t.referral_reward, t.referral_fee
  from public.tenants t
  where t.id = coalesce(
    (select c.tenant_id from public.clients c where c.user_id = auth.uid() limit 1),
    (select tu.tenant_id from public.tenant_users tu where tu.user_id = auth.uid() limit 1)
  );
$$;

revoke all on function public.my_business() from public;
grant execute on function public.my_business() to authenticated, service_role;


-- New customer row. Business = the referrer's business when the code is valid,
-- else the listed business chosen at sign-up (metadata "business" = slug or id),
-- else the only / first listed business. A code from a different business than
-- the one chosen is ignored rather than moving the customer.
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

  if v_referrer is not null and v_chosen is not null and v_ref_tenant <> v_chosen then
    v_referrer := null;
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
    area, address, account_status, installation_status, referred_by_client_id
  ) values (
    v_tenant, p_uid,
    coalesce(nullif(btrim(up.full_name), ''), split_part(v_email, '@', 1)),
    v_email, v_mobile, up.purok, up.purok, 'Inactive', 'Pending', v_referrer
  )
  returning id into v_id;

  return v_id;
end;
$function$;


-- Reward: same business only, that business's amount, nothing when it has referrals off.
create or replace function public.award_referral(p_client_id uuid)
returns void
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  v_referrer uuid;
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
  select referred_by_client_id, customer_name, plan_name, tenant_id, installation_status
    into v_referrer, v_friend, v_plan, v_tenant, v_status
  from public.clients where id = p_client_id;
  if v_referrer is null or v_referrer = p_client_id then
    return;
  end if;

  select referral_code, user_id, tenant_id into v_code, v_referrer_user, v_referrer_tenant
  from public.clients where id = v_referrer;

  -- Both people must be customers of the same business.
  if v_referrer_tenant is distinct from v_tenant then
    return;
  end if;

  select referral_enabled, referral_reward into v_enabled, v_amount
  from public.tenants where id = v_tenant;
  if not coalesce(v_enabled, false) or coalesce(v_amount, 0) <= 0 then
    return;
  end if;

  -- Never reward a loop.
  if public.referral_chain_has(v_referrer, p_client_id) then
    return;
  end if;

  -- The friend must have subscribed to a wifi plan that is on sale, and be installed.
  if nullif(btrim(coalesce(v_plan, '')), '') is null
     or not exists (
       select 1 from public.internet_plans ip
       where ip.tenant_id = v_tenant and ip.plan_name = v_plan and ip.active = true
     )
     or lower(coalesce(v_status, '')) not in ('installed', 'completed', 'done') then
    return;
  end if;

  -- And Accounting must have confirmed the payment for the plan application.
  if not exists (
    select 1 from public.payment_submissions
    where client_id = p_client_id and lower(status) = 'verified' and service_request_id is not null
  ) then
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


-- Withdrawal: the transfer fee comes from the customer's business.
create or replace function public.request_referral_withdrawal(
  p_amount numeric, p_method text, p_account_name text, p_account_number text, p_notes text default null
)
returns uuid
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  c_fee numeric;
  v_client uuid;
  v_tenant uuid;
  v_gross numeric := 0;
  v_available numeric := 0;
  v_unit numeric;
  v_withdrawal uuid;
  r record;
  v_ids uuid[] := '{}';
begin
  if auth.uid() is null then
    raise exception 'You must be signed in.';
  end if;

  select id, tenant_id into v_client, v_tenant from public.clients where user_id = auth.uid() limit 1;
  if v_client is null then
    raise exception 'Your customer account could not be found.';
  end if;

  select referral_fee into c_fee from public.tenants where id = v_tenant;
  c_fee := coalesce(c_fee, 5);

  if not public.referral_customer_active(v_client) then
    raise exception 'Your own internet account must be active (installed and connected) before you can withdraw referral rewards.';
  end if;

  if coalesce(btrim(p_method), '') = '' then
    raise exception 'Choose where we should send the money.';
  end if;

  if coalesce(btrim(p_account_name), '') = '' or coalesce(btrim(p_account_number), '') = '' then
    raise exception 'Enter your payout account name and number.';
  end if;

  if p_amount is null or p_amount <= c_fee then
    raise exception 'The withdrawal must be more than the PHP % transfer fee.', trim_scale(c_fee);
  end if;

  if exists (
    select 1 from public.referral_withdrawals
    where referrer_client_id = v_client and lower(status) in ('pending', 'processing')
  ) then
    raise exception 'You already have a withdrawal in progress. Wait for Accounting to finish it first.';
  end if;

  select coalesce(sum(w.amount), 0), min(w.amount)
  into v_available, v_unit
  from public.referral_rewards w
  join public.referrals rf on rf.id = w.referral_id
  where w.referrer_client_id = v_client and lower(w.status) = 'eligible'
    and public.referral_customer_active(rf.referred_client_id);

  if v_available = 0 and exists (
    select 1 from public.referral_rewards w
    where w.referrer_client_id = v_client and lower(w.status) = 'eligible'
  ) then
    raise exception 'Your rewards can be withdrawn once the friends you referred are active customers.';
  end if;

  if v_available < p_amount then
    raise exception 'Your available referral balance is PHP %.', to_char(v_available, 'FM999,999,990.00');
  end if;

  for r in
    select w.id, w.amount from public.referral_rewards w
    join public.referrals rf on rf.id = w.referral_id
    where w.referrer_client_id = v_client and lower(w.status) = 'eligible'
      and public.referral_customer_active(rf.referred_client_id)
    order by w.eligible_at nulls last, w.created_at
    for update of w
  loop
    exit when v_gross >= p_amount;
    v_gross := v_gross + r.amount;
    v_ids := v_ids || r.id;
  end loop;

  if v_gross <> p_amount then
    raise exception 'Withdraw in whole rewards of PHP % each. You can withdraw up to PHP %.',
      to_char(v_unit, 'FM999,999,990.00'), to_char(v_available, 'FM999,999,990.00');
  end if;

  insert into public.referral_withdrawals (
    referrer_client_id, gross_amount, transfer_fee, net_amount,
    payout_method, payout_account_name, payout_account_number, payout_notes, status
  ) values (
    v_client, v_gross, c_fee, v_gross - c_fee,
    btrim(p_method), btrim(p_account_name), btrim(p_account_number),
    nullif(btrim(coalesce(p_notes, '')), ''), 'Pending'
  )
  returning id into v_withdrawal;

  update public.referral_rewards
  set status = 'Reserved', withdrawal_id = v_withdrawal, updated_at = now()
  where id = any (v_ids);

  return v_withdrawal;
end;
$function$;
