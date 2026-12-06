-- Multi-line accounts, part 2: staff add / link / unlink lines, claim every line by number,
-- referral functions on the holder line, referral reward once per customer, and pushes
-- that name the line for customers with 2+ lines.

-- True when the line got its app login from its customer (added, linked or taken by
-- number) rather than signing up itself; unlinking such a line takes the login away.
alter table public.clients add column if not exists login_from_link boolean not null default false;

-- Two records belong to the same customer: same app login, or the same holder group.
create or replace function public.same_customer(p_a uuid, p_b uuid)
returns boolean language sql stable security definer set search_path to 'public' as $$
  select exists (
    select 1 from public.clients a, public.clients b
    where a.id = p_a and b.id = p_b
      and ((a.user_id is not null and a.user_id = b.user_id)
           or coalesce(a.account_holder_id, a.id) = coalesce(b.account_holder_id, b.id))
  )
$$;
revoke execute on function public.same_customer(uuid, uuid) from public, anon, authenticated;

create or replace function public.actor_is_tenant_role(p_actor uuid, p_tenant uuid, p_roles text[])
returns boolean language sql stable security definer set search_path to 'public' as $$
  select exists (select 1 from public.tenant_users tu
                 where tu.user_id = p_actor and tu.tenant_id = p_tenant and tu.role = any (p_roles))
$$;
revoke execute on function public.actor_is_tenant_role(uuid, uuid, text[]) from public, anon, authenticated;

-- ------------------------------------------------------------- add a line
create or replace function public.admin_add_line_as(
  p_actor uuid, p_client uuid, p_label text, p_area text, p_address text, p_plan text, p_billing_day int)
returns jsonb language plpgsql security definer set search_path to 'public' as $$
declare
  src public.clients%rowtype;
  v_new public.clients%rowtype;
  v_email text;
begin
  select * into src from public.clients where id = p_client;
  if not found then raise exception 'Customer not found.'; end if;
  if not public.actor_is_tenant_role(p_actor, src.tenant_id, array['admin', 'accounting']) then
    raise exception 'Only admin or accounting staff can add a line.';
  end if;
  if p_plan is not null and not exists (
    select 1 from public.internet_plans where tenant_id = src.tenant_id and plan_name = p_plan) then
    raise exception 'Choose a plan from the list.';
  end if;
  if p_billing_day is not null and p_billing_day not in (1, 15, 25) then
    raise exception 'Billing day must be 1, 15 or 25.';
  end if;

  insert into public.clients (tenant_id, customer_name, mobile_number, email, user_id,
    referred_by_client_id, referred_by_staff_id, account_holder_id, line_label, area, address,
    plan_name, billing_day, installation_status, account_status, login_from_link)
  values (src.tenant_id, src.customer_name, src.mobile_number, src.email, src.user_id,
    src.referred_by_client_id, src.referred_by_staff_id, coalesce(src.account_holder_id, src.id),
    nullif(btrim(coalesce(p_label, '')), ''), nullif(btrim(coalesce(p_area, '')), ''),
    nullif(btrim(coalesce(p_address, '')), ''), p_plan, p_billing_day, 'For installation', 'Inactive',
    src.user_id is not null)
  returning * into v_new;

  select email into v_email from auth.users where id = p_actor;
  insert into public.audit_log (tenant_id, client_id, changed_by_email, field_name, old_value, new_value)
  values (src.tenant_id, v_new.id, coalesce(v_email, 'Unknown'), 'line_added', src.account_id,
          'New line ' || v_new.account_id || ' for ' || coalesce(src.customer_name, src.account_id));
  return jsonb_build_object('id', v_new.id, 'account_id', v_new.account_id);
end;
$$;

-- --------------------------------------------------------- link / unlink
create or replace function public.admin_link_line_as(p_actor uuid, p_line uuid, p_holder uuid)
returns void language plpgsql security definer set search_path to 'public' as $$
declare
  ln public.clients%rowtype;
  h public.clients%rowtype;
  v_email text;
begin
  select * into ln from public.clients where id = p_line for update;
  select * into h from public.clients where id = p_holder for update;
  if ln.id is null or h.id is null then raise exception 'Customer not found.'; end if;
  if ln.id = h.id then raise exception 'Choose another customer.'; end if;
  if ln.tenant_id <> h.tenant_id then raise exception 'Both lines must be in the same business.'; end if;
  if not public.actor_is_tenant_role(p_actor, h.tenant_id, array['admin']) then
    raise exception 'Only an admin can link lines.';
  end if;
  if h.account_holder_id is not null then
    select * into h from public.clients where id = h.account_holder_id for update;
    if h.id = ln.id then raise exception 'Choose another customer.'; end if;
  end if;
  if ln.user_id is not null and h.user_id is not null and ln.user_id <> h.user_id then
    raise exception 'These belong to two different logins.';
  end if;

  perform set_config('app.bypass_client_guard', 'on', true);
  update public.clients
     set account_holder_id = h.id,
         user_id = coalesce(ln.user_id, h.user_id),
         login_from_link = login_from_link or (ln.user_id is null and h.user_id is not null)
   where id = ln.id;
  -- lines that pointed to the linked record follow it
  update public.clients set account_holder_id = h.id where account_holder_id = ln.id;
  -- a holder that has no login yet gets the line's login
  if h.user_id is null and ln.user_id is not null then
    update public.clients set user_id = ln.user_id, login_from_link = true
     where (account_holder_id = h.id or id = h.id) and id <> ln.id and user_id is null;
  end if;
  perform set_config('app.bypass_client_guard', 'off', true);

  select email into v_email from auth.users where id = p_actor;
  insert into public.audit_log (tenant_id, client_id, changed_by_email, field_name, old_value, new_value)
  values (ln.tenant_id, ln.id, coalesce(v_email, 'Unknown'), 'line_linked', '', 'Linked under ' || h.account_id);
end;
$$;

create or replace function public.admin_unlink_line_as(p_actor uuid, p_line uuid)
returns void language plpgsql security definer set search_path to 'public' as $$
declare
  ln public.clients%rowtype;
  v_email text;
  v_copied boolean;
begin
  select * into ln from public.clients where id = p_line for update;
  if not found then raise exception 'Customer not found.'; end if;
  if not public.actor_is_tenant_role(p_actor, ln.tenant_id, array['admin']) then
    raise exception 'Only an admin can unlink lines.';
  end if;
  v_copied := ln.login_from_link;

  perform set_config('app.bypass_client_guard', 'on', true);
  -- The line's own login came to the rest of its group only through the link: take it back.
  if not v_copied and ln.user_id is not null then
    update public.clients
       set user_id = null, login_from_link = false
     where user_id = ln.user_id and login_from_link and id <> ln.id
       and (id = ln.account_holder_id or account_holder_id = ln.account_holder_id);
  end if;
  update public.clients
     set account_holder_id = null,
         user_id = case when v_copied then null else user_id end,
         login_from_link = false
   where id = ln.id;
  perform set_config('app.bypass_client_guard', 'off', true);

  select email into v_email from auth.users where id = p_actor;
  insert into public.audit_log (tenant_id, client_id, changed_by_email, field_name, old_value, new_value)
  values (ln.tenant_id, ln.id, coalesce(v_email, 'Unknown'), 'line_unlinked', '', 'Unlinked from its customer');
end;
$$;

revoke execute on function public.admin_add_line_as(uuid, uuid, text, text, text, text, int),
  public.admin_link_line_as(uuid, uuid, uuid), public.admin_unlink_line_as(uuid, uuid) from public, anon, authenticated;
grant execute on function public.admin_add_line_as(uuid, uuid, text, text, text, text, int),
  public.admin_link_line_as(uuid, uuid, uuid), public.admin_unlink_line_as(uuid, uuid) to service_role;

-- ----------------------------------------------------- referral: holder line
create or replace function public.my_referrer()
returns jsonb language plpgsql stable security definer set search_path to 'public' as $$
declare
  me public.clients%rowtype;
  ref public.clients%rowtype;
  v_installed boolean;
begin
  begin me := public.my_main_line(); exception when others then
    return jsonb_build_object('has_referrer', false, 'can_enter', false);
  end;
  v_installed := lower(coalesce(me.installation_status, '')) in ('installed', 'completed', 'done')
    or exists (select 1 from public.referrals where referred_client_id = me.id);
  if me.referred_by_client_id is not null then
    select * into ref from public.clients where id = me.referred_by_client_id;
    return jsonb_build_object('has_referrer', true, 'referrer_name', public.short_person_name(ref.customer_name),
                              'can_enter', false, 'installed', v_installed);
  end if;
  return jsonb_build_object('has_referrer', false, 'can_enter', not v_installed, 'installed', v_installed);
end;
$$;

-- ------------------------------------------------- claim every line by number
-- The app's "link with your registered number": after one SMS code, the login takes every
-- record the code was sent for. The first is claimed as before (it may replace the empty
-- sign-up record); the others join it as lines.
alter table public.client_claim_codes add column if not exists extra_client_ids uuid[] not null default '{}';

create or replace function public.claim_client_lines(p_uid uuid, p_targets uuid[])
returns jsonb language plpgsql security definer set search_path to 'public' as $$
declare
  v_first uuid := p_targets[1];
  v_out jsonb;
  v_id uuid;
  v_tenant uuid;
begin
  if v_first is null then raise exception 'Account not found.'; end if;
  -- check every record before changing anything
  foreach v_id in array p_targets loop
    if exists (select 1 from public.clients where id = v_id and user_id is not null) then
      raise exception 'That account is already linked to an app login.';
    end if;
  end loop;
  select tenant_id into v_tenant from public.clients where id = v_first;
  v_out := public.claim_client_account(p_uid, v_first);
  perform set_config('app.bypass_client_guard', 'on', true);
  foreach v_id in array p_targets[2:] loop
    update public.clients
       set user_id = p_uid, account_holder_id = v_first, login_from_link = true
     where id = v_id and user_id is null and tenant_id = v_tenant;
    if not found then raise exception 'Account not found.'; end if;
  end loop;
  perform set_config('app.bypass_client_guard', 'off', true);
  return v_out || jsonb_build_object('lines', coalesce(array_length(p_targets, 1), 1));
end;
$$;
revoke execute on function public.claim_client_lines(uuid, uuid[]) from public, anon, authenticated;
grant execute on function public.claim_client_lines(uuid, uuid[]) to service_role;

CREATE OR REPLACE FUNCTION public.set_my_referrer(p_code text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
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

  begin me := public.my_main_line(); exception when others then
    raise exception 'Your customer account could not be found.';
  end;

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

  if ref.id = me.id or public.same_customer(ref.id, me.id) then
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
$function$
;

CREATE OR REPLACE FUNCTION public.request_referral_withdrawal(p_amount numeric, p_method text, p_account_name text, p_account_number text, p_notes text DEFAULT NULL::text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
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

  begin
    select (public.my_main_line()).id, (public.my_main_line()).tenant_id into v_client, v_tenant;
  exception when others then v_client := null;
  end;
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
  where w.referrer_client_id in (select id from public.clients where user_id = auth.uid()) and lower(w.status) = 'eligible'
    and public.referral_customer_active(rf.referred_client_id);

  if v_available = 0 and exists (
    select 1 from public.referral_rewards w
    where w.referrer_client_id in (select id from public.clients where user_id = auth.uid()) and lower(w.status) = 'eligible'
  ) then
    raise exception 'Your rewards can be withdrawn once the friends you referred are active customers.';
  end if;

  if v_available < p_amount then
    raise exception 'Your available referral balance is PHP %.', to_char(v_available, 'FM999,999,990.00');
  end if;

  for r in
    select w.id, w.amount from public.referral_rewards w
    join public.referrals rf on rf.id = w.referral_id
    where w.referrer_client_id in (select id from public.clients where user_id = auth.uid()) and lower(w.status) = 'eligible'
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
$function$
;

CREATE OR REPLACE FUNCTION public.award_referral(p_client_id uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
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

  -- The reward is once per customer: another line of the same customer already earned it,
  -- and nobody earns a reward from their own other line.
  if public.customer_already_rewarded(p_client_id)
     or (v_referrer is not null and public.same_customer(v_referrer, p_client_id)) then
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

  if v_referrer is null then
    if not exists (
      select 1 from public.tenant_users tu where tu.user_id = v_staff and tu.tenant_id = v_tenant and tu.role <> 'customer'
    ) or exists (select 1 from public.staff_referral_rewards where client_id = p_client_id)
      or exists (
        select 1 from public.payment_submissions s
        where s.client_id = p_client_id and lower(s.status) = 'verified' and s.service_request_id is not null
          and s.reviewed_by = v_staff
      ) then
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
$function$
;

CREATE OR REPLACE FUNCTION public.run_billing_automation(p_flag_after_days integer DEFAULT 7)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_today date := public.today_ph();
  c_grace_days constant integer := 4;
  c_disconnect_days constant integer := 5;
  c_terminate_days constant integer := 10;
  v_activated integer := 0;
  v_generated integer := 0;
  v_overdue integer := 0;
  v_flagged integer := 0;
  v_unflagged integer := 0;
  v_released integer := 0;
  v_terminated integer := 0;
  v_terminated_users uuid[] := '{}';
  v_flagged_users uuid[] := '{}';
  v_new jsonb;
  r record;
  u uuid;
begin
  for r in select id from public.tenants loop
    perform pg_advisory_xact_lock(hashtextextended('billing-number:' || r.id::text, 0));
  end loop;

  v_activated := public.activate_due_scheduled_plan_changes();

  with due_cycles as (
    select
      c.id as client_id,
      c.tenant_id,
      ip.price,
      greatest(
        make_date(extract(year from v_today)::int, extract(month from v_today)::int,
                  least(coalesce(c.billing_day, public.billing_day_for(c.install_date)), 28)),
        c.install_date
      ) as bill_date
    from public.clients c
    join lateral (
      select p.price from public.internet_plans p
      where p.tenant_id = c.tenant_id and p.plan_name = c.plan_name
      order by p.active desc, p.id
      limit 1
    ) ip on true
    where lower(coalesce(c.account_status, '')) = 'active'
      and lower(coalesce(c.installation_status, '')) in ('installed', 'completed', 'done')
      and c.install_date is not null
  ), todo as (
    select
      d.tenant_id, d.client_id, d.price, d.bill_date,
      date_trunc('month', d.bill_date)::date as period_start,
      (date_trunc('month', d.bill_date) + interval '1 month' - interval '1 day')::date as period_end,
      row_number() over (partition by d.tenant_id order by d.client_id) as rn
    from due_cycles d
    join public.clients c on c.id = d.client_id
    where v_today >= d.bill_date
      and date_trunc('month', d.bill_date) >= date_trunc('month', c.install_date)
      and not exists (
        select 1 from public.billing b
        where b.client_id = d.client_id
          and coalesce(b.bill_type, 'Monthly') = 'Monthly'
          and b.billing_period_start is not null
          and date_trunc('month', b.billing_period_start) = date_trunc('month', d.bill_date)
      )
  ), ins as (
    insert into public.billing (
      tenant_id, client_id, bill_id, status, bill_type, bill_date, due_date,
      grace_until, disconnect_date, terminate_date,
      amount_due, original_amount, final_amount, billing_cycle,
      billing_period_start, billing_period_end
    )
    select
      t.tenant_id, t.client_id,
      'SAM-' || lpad((
        coalesce((
          select max(substring(b.bill_id from 5)::bigint)
          from public.billing b
          where b.tenant_id = t.tenant_id and b.bill_id ~ '^SAM-[0-9]+$'
        ), 0) + t.rn
      )::text, 5, '0'),
      'Unpaid', 'Monthly', t.bill_date, t.period_end,
      (t.period_end + c_grace_days),
      (t.period_end + c_disconnect_days),
      (t.period_end + c_disconnect_days + c_terminate_days),
      t.price, t.price, t.price, 'Monthly',
      t.period_start, t.period_end
    from todo t
    returning client_id, bill_id, due_date, amount_due
  )
  select coalesce(jsonb_agg(to_jsonb(ins)), '[]'::jsonb) into v_new from ins;

  v_generated := jsonb_array_length(v_new);

  for r in
    select x.bill_id, x.due_date, x.amount_due, c.user_id, public.line_push_suffix(c.id) as line
    from jsonb_to_recordset(v_new) as x(client_id uuid, bill_id text, due_date date, amount_due numeric)
    join public.clients c on c.id = x.client_id
  loop
    if r.user_id is not null then
      perform public.team_push(
        r.user_id,
        'Your new bill is ready',
        format('Bill %s%s: PHP %s, due %s. Pay in the app under Plan & Bills.',
               r.bill_id, r.line, to_char(r.amount_due, 'FM999,999,990.00'), to_char(r.due_date, 'Mon FMDD'))
      );
    end if;
  end loop;

  update public.billing
  set status = 'Overdue'
  where lower(coalesce(status, '')) in ('unpaid', 'partially paid', 'pending')
    and due_date is not null
    and due_date < v_today;
  get diagnostics v_overdue = row_count;

  for r in
    select x.* from (
      select bb.id, bb.bill_id || public.line_push_suffix(c.id) as bill_id, bb.balance, bb.due_date, bb.bill_date, c.user_id,
        case
          when bb.due_date = v_today + 5 and bb.bill_date < v_today then 'due5'
          when bb.due_date = v_today then 'due0'
          when bb.due_date = v_today - 1 then 'late1'
          when bb.grace_until = v_today then 'grace'
        end as kind
      from public.billing_balances bb
      join public.clients c on c.id = bb.client_id
      where not bb.closed
        and bb.balance > 0
        and coalesce(bb.pending_review, 0) < bb.balance
        and c.user_id is not null
    ) x
    where x.kind is not null
  loop
    insert into public.bill_pushes_sent (billing_id, kind) values (r.id, r.kind) on conflict do nothing;
    if found then
      perform public.team_push(
        r.user_id,
        case r.kind
          when 'due5' then 'Bill due in 5 days'
          when 'due0' then 'Bill due today'
          when 'late1' then 'Bill overdue'
          else 'Last day to pay'
        end,
        case r.kind
          when 'grace' then format('PHP %s for bill %s is still unpaid. Pay today in Plan & Bills to avoid disconnection tomorrow.',
                                   to_char(r.balance, 'FM999,999,990.00'), r.bill_id)
          when 'late1' then format('PHP %s for bill %s was due %s. Pay in the app under Plan & Bills.',
                                   to_char(r.balance, 'FM999,999,990.00'), r.bill_id, to_char(r.due_date, 'Mon FMDD'))
          else format('PHP %s for bill %s is due %s. Pay in the app under Plan & Bills.',
                      to_char(r.balance, 'FM999,999,990.00'), r.bill_id, to_char(r.due_date, 'Mon FMDD'))
        end
      );
    end if;
  end loop;

  with flagged as (
    update public.clients c
    set disconnection_flag = true, disconnection_flagged_at = now()
    where c.disconnection_flag = false
      and exists (
        select 1 from public.billing_balances b
        where b.client_id = c.id
          and not b.closed
          and b.balance > 0
          and (coalesce(b.disconnect_date, b.due_date + 5) <= v_today - 3
             or coalesce((
                  select sum(s.amount_claimed) from public.payment_submissions s
                  where s.billing_id = b.id and s.status = 'Pending'
                ), 0) < b.balance)
          and coalesce(b.disconnect_date, b.due_date + c_disconnect_days) <= v_today
      )
    returning c.user_id
  )
  select count(*), coalesce(array_agg(f.user_id) filter (where f.user_id is not null), '{}'::uuid[])
  into v_flagged, v_flagged_users
  from flagged f;

  foreach u in array v_flagged_users loop
    perform public.team_push(u, 'Your service is due for disconnection',
      'Your bill is still unpaid after the grace period. Pay in the app under Plan & Bills to keep your service.');
  end loop;

  update public.clients c
  set disconnection_flag = false, disconnection_flagged_at = null
  where c.disconnection_flag = true
    and not exists (
      select 1 from public.billing_balances b
      where b.client_id = c.id
        and not b.closed
        and b.balance > 0
        and (coalesce(b.disconnect_date, b.due_date + 5) <= v_today - 3
             or coalesce((
                  select sum(s.amount_claimed) from public.payment_submissions s
                  where s.billing_id = b.id and s.status = 'Pending'
                ), 0) < b.balance)
        and coalesce(b.disconnect_date, b.due_date + c_disconnect_days) <= v_today
    );
  get diagnostics v_unflagged = row_count;

  with gone as (
    update public.clients c
    set installation_status = 'Terminated'
    where lower(coalesce(c.installation_status, '')) <> 'terminated'
      and exists (
        select 1 from public.billing_balances bb
        where bb.client_id = c.id
          and not bb.closed
          and bb.balance > 0
          and (bb.terminate_date <= v_today - 3 or bb.pending_review < bb.balance)
          and bb.terminate_date is not null
          and bb.terminate_date <= v_today
      )
    returning c.id, c.tenant_id, c.user_id
  ), logged as (
    insert into public.audit_log (tenant_id, client_id, changed_by_email, field_name, old_value, new_value)
    select tenant_id, id, 'system (billing)', 'auto_terminated', 'Installed', 'Terminated: still unpaid 10 days after disconnection'
    from gone
    returning client_id
  )
  select count(*), coalesce(array_agg(g.user_id) filter (where g.user_id is not null), '{}'::uuid[])
  into v_terminated, v_terminated_users
  from gone g;

  foreach u in array v_terminated_users loop
    perform public.team_push(u, 'Your service was terminated', 'Your bill is still unpaid after disconnection. Please contact PKC BIZOFT to restore your service.');
  end loop;

  v_released := public.release_stale_jobs();

  return jsonb_build_object(
    'plans_activated', v_activated, 'generated', v_generated, 'overdue', v_overdue,
    'flagged', v_flagged, 'unflagged', v_unflagged, 'terminated', v_terminated, 'released_jobs', v_released
  );
end;
$function$
;
