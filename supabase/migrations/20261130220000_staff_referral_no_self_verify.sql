-- Staff referral reward is skipped when the referrer verified the customer's
-- installation payment themselves (no self-dealing). Payout already needs another
-- accounting/admin person (staff_referral_mark_paid_as).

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
    ) or exists (select 1 from public.staff_referral_rewards where client_id = p_client_id)
      -- No reward when the referrer verified this customer's installation payment themselves.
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
$function$;
