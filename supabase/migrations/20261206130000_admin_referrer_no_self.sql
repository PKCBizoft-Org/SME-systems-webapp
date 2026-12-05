-- admin_set_referrer: an admin cannot name themselves (own staff code or own customer account) as the
-- referrer; another admin has to. Same idea as staff_referral_no_self_verify.

create or replace function public.admin_set_referrer(p_client uuid, p_code text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  me public.clients%rowtype;
  ref public.clients%rowtype;
  v_staff uuid;
  v_staff_name text;
  v_code text := upper(btrim(coalesce(p_code, '')));
  v_old text;
  v_new text;
  v_actor text;
begin
  if not public.actor_is_client_admin(p_client) then
    raise exception 'Only an admin can change the referrer.';
  end if;

  select * into me from public.clients where id = p_client for update;
  if not found then
    raise exception 'Customer not found.';
  end if;

  if exists (select 1 from public.referrals where referred_client_id = me.id)
     or exists (select 1 from public.staff_referral_rewards where client_id = me.id) then
    raise exception 'The referral reward for this customer was already given, so the referrer can no longer change.';
  end if;

  v_old := coalesce(
    (select customer_name || ' (' || coalesce(referral_code, '') || ')' from public.clients where id = me.referred_by_client_id),
    case when me.referred_by_staff_id is not null then 'staff ' || me.referred_by_staff_id::text end,
    'none');
  select email into v_actor from auth.users where id = auth.uid();

  perform set_config('app.bypass_client_guard', 'on', true);

  if v_code = '' then
    update public.clients set referred_by_client_id = null, referred_by_staff_id = null where id = me.id;
    v_new := 'none';
  else
    select * into ref from public.clients where upper(referral_code) = v_code and tenant_id = me.tenant_id limit 1;
    if found then
      if ref.user_id = auth.uid() then
        raise exception 'You cannot set yourself as the referrer. Ask another admin to do it.';
      end if;
      if ref.id = me.id then
        raise exception 'A customer cannot be their own referrer.';
      end if;
      if public.referral_chain_has(ref.id, me.id) then
        raise exception 'That customer was referred by this customer (directly or through friends), so they cannot be the referrer.';
      end if;
      update public.clients set referred_by_client_id = ref.id, referred_by_staff_id = null where id = me.id;
      v_new := ref.customer_name || ' (' || v_code || ')';
    else
      select o.user_id, o.name into v_staff, v_staff_name
      from public.staff_code_owner(v_code) o where o.tenant_id = me.tenant_id;
      if v_staff is null then
        raise exception 'No customer or staff of this business has the code %.', v_code;
      end if;
      if v_staff = auth.uid() then
        raise exception 'You cannot set yourself as the referrer. Ask another admin to do it.';
      end if;
      update public.clients set referred_by_staff_id = v_staff, referred_by_client_id = null where id = me.id;
      v_new := 'staff ' || v_staff_name || ' (' || v_code || ')';
    end if;
  end if;

  perform set_config('app.bypass_client_guard', 'off', true);

  insert into public.audit_log (tenant_id, client_id, changed_by_email, field_name, old_value, new_value)
  values (me.tenant_id, me.id, v_actor, 'referred_by (set by admin)', v_old, v_new);

  if v_code <> '' then
    perform public.award_referral(me.id);
  end if;

  return public.admin_referrer_info(me.id);
end;
$$;
revoke execute on function public.admin_set_referrer(uuid, text) from public, anon;
grant execute on function public.admin_set_referrer(uuid, text) to authenticated;
