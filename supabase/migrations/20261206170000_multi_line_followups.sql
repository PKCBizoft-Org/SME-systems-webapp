-- Multi-line follow-ups (review minors):
-- * pushes about disconnection and termination name the lines, one push per login
-- * an admin cannot set a customer's own other line as their referrer
-- * an added line does not copy the referrer (one referral per customer)
-- * link refuses when any line of the group has another login
-- * claim by number takes the whole group, kept under its real holder

-- 'Home line, Store line: ' for a login with several lines; '' for single-line customers.
create or replace function public.push_lines_prefix(p_ids uuid[])
returns text language sql stable security definer set search_path to 'public' as $$
  select coalesce((
    select string_agg(n, ', ' order by n) || ': '
    from (select distinct btrim(public.line_push_suffix(id), ' ()') n from unnest(p_ids) id) x
    where n <> ''
  ), '')
$$;
revoke execute on function public.push_lines_prefix(uuid[]) from public, anon, authenticated;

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
      if ref.id = me.id or public.same_customer(ref.id, me.id) then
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
    null, null, coalesce(src.account_holder_id, src.id),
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
  -- every login in either group must be the same one
  if (select count(distinct c.user_id) from public.clients c
       where c.user_id is not null
         and (c.id in (ln.id, h.id) or c.account_holder_id in (ln.id, h.id))) > 1 then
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

create or replace function public.claim_client_lines(p_uid uuid, p_targets uuid[])
returns jsonb language plpgsql security definer set search_path to 'public' as $$
declare
  v_first uuid := p_targets[1];
  v_out jsonb;
  v_id uuid;
  v_tenant uuid;
  v_root uuid;
begin
  if v_first is null then raise exception 'Account not found.'; end if;
  -- check every record before changing anything
  foreach v_id in array p_targets loop
    if exists (select 1 from public.clients where id = v_id and user_id is not null) then
      raise exception 'That account is already linked to an app login.';
    end if;
  end loop;
  select tenant_id, coalesce(account_holder_id, id) into v_tenant, v_root from public.clients where id = v_first;
  v_out := public.claim_client_account(p_uid, v_first);
  perform set_config('app.bypass_client_guard', 'on', true);
  foreach v_id in array p_targets[2:] loop
    update public.clients
       set user_id = p_uid, account_holder_id = nullif(v_root, v_id), login_from_link = true
     where id = v_id and user_id is null and tenant_id = v_tenant;
    if not found then raise exception 'Account not found.'; end if;
    -- lines staff had put under this record follow it to the group holder
    update public.clients set account_holder_id = v_root
     where account_holder_id = v_id and v_id <> v_root;
  end loop;
  -- the rest of the group (staff linked them as one customer) comes along
  update public.clients
     set user_id = p_uid, login_from_link = true
   where tenant_id = v_tenant and user_id is null
     and (id = v_root or account_holder_id = v_root);
  perform set_config('app.bypass_client_guard', 'off', true);
  return v_out || jsonb_build_object('lines', coalesce(array_length(p_targets, 1), 1));
end;
$$;

CREATE OR REPLACE FUNCTION public.run_billing_automation(p_flag_after_days integer DEFAULT 7)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_flag_j jsonb;
  v_term_j jsonb;
  v_push record;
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
    returning c.id, c.user_id
  )
  select count(*), coalesce(jsonb_agg(jsonb_build_object('u', f.user_id, 'c', f.id)) filter (where f.user_id is not null), '[]'::jsonb)
  into v_flagged, v_flag_j
  from flagged f;

  for v_push in
    select (e->>'u')::uuid u, array_agg((e->>'c')::uuid) ids from jsonb_array_elements(v_flag_j) e group by 1
  loop
    perform public.team_push(v_push.u, 'Your service is due for disconnection',
      public.push_lines_prefix(v_push.ids) || 'Your bill is still unpaid after the grace period. Pay in the app under Plan & Bills to keep your service.');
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
  select count(*), coalesce(jsonb_agg(jsonb_build_object('u', g.user_id, 'c', g.id)) filter (where g.user_id is not null), '[]'::jsonb)
  into v_terminated, v_term_j
  from gone g;

  for v_push in
    select (e->>'u')::uuid u, array_agg((e->>'c')::uuid) ids from jsonb_array_elements(v_term_j) e group by 1
  loop
    perform public.team_push(v_push.u, 'Your service was terminated',
      public.push_lines_prefix(v_push.ids) || 'Your bill is still unpaid after disconnection. Please contact PKC BIZOFT to restore your service.');
  end loop;

  v_released := public.release_stale_jobs();

  return jsonb_build_object(
    'plans_activated', v_activated, 'generated', v_generated, 'overdue', v_overdue,
    'flagged', v_flagged, 'unflagged', v_unflagged, 'terminated', v_terminated, 'released_jobs', v_released
  );
end;
$function$
;
