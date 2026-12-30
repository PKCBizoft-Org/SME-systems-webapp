-- A paid overdue balance restores a terminated line unless a reconnection fee
-- was actually issued after termination and remains unpaid. Accounting should
-- issue that fee only after a technician confirms router collection.
create or replace function public.restore_terminated_if_paid(p_client_id uuid)
returns boolean
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  c public.clients%rowtype;
  v_term date;
  v_fee_issued boolean;
  v_started timestamptz := statement_timestamp();
begin
  select * into c from public.clients where id = p_client_id for update;
  if not found or lower(coalesce(c.installation_status, '')) <> 'terminated' then
    return false;
  end if;

  -- Future monthly bills do not block restoration.
  if exists (
    select 1 from public.billing_balances bb
    where bb.client_id = c.id and not bb.closed and bb.balance > 0
      and bb.days_overdue > 0
  ) then
    return false;
  end if;

  select max(a.changed_at at time zone 'Asia/Manila')::date into v_term
  from public.audit_log a
  where a.client_id = c.id
    and (a.field_name = 'auto_terminated'
         or (a.field_name ilike '%installation_status%' and a.new_value ilike 'terminated%')
         or a.new_value = 'Removed (history kept)');

  select exists (
    select 1 from public.billing_balances bb
    where bb.client_id = c.id and bb.bill_type = 'Reconnection Fee'
      and (v_term is null or bb.bill_date >= v_term)
  ) into v_fee_issued;

  -- An issued fee is payable even if its due date has not arrived yet.
  if v_fee_issued and exists (
    select 1 from public.billing_balances bb
    where bb.client_id = c.id and bb.bill_type = 'Reconnection Fee'
      and (v_term is null or bb.bill_date >= v_term)
      and not bb.closed and bb.balance > 0
  ) then
    return false;
  end if;

  update public.clients
  set installation_status = 'Installed', account_status = 'Active', disconnection_flag = false
  where id = c.id;

  -- Existing client triggers should sync the service and queue a router
  -- reconnect. Surface a missing handoff instead of silently accepting it.
  if exists (
    select 1 from public.client_services cs
    where cs.client_id = c.id and cs.device_id is not null
  ) and not exists (
    select 1 from public.client_services cs
    join public.device_commands dc on dc.client_service_id = cs.id
    where cs.client_id = c.id and cs.device_id is not null
      and dc.action in ('reconnect', 'create', 'change_profile')
      and dc.created_at >= v_started
  ) then
    insert into public.ops_signals
      (tenant_id, kind, severity, entity_type, entity_id, summary, details)
    values
      (c.tenant_id, 'router_reconnect_not_queued', 'warn', 'client', c.id,
       'Account restored after payment, but no router command was queued. Check the line and reconnect it.',
       jsonb_build_object('restored_at', now()))
    on conflict (tenant_id, kind, entity_type, entity_id) do update
      set status = 'open', summary = excluded.summary,
          details = excluded.details, updated_at = now(), resolved_at = null;
  end if;

  insert into public.audit_log
    (tenant_id, client_id, changed_by_email, field_name, old_value, new_value)
  values
    (c.tenant_id, c.id, 'system (billing)', 'auto_reconnected', 'Terminated',
     case when v_fee_issued then 'Installed: overdue balance and reconnection fee settled'
          else 'Installed: overdue balance settled; no reconnection fee billed' end);

  if c.user_id is not null then
    perform public.team_push(c.user_id, 'Your service is back on',
      case when v_fee_issued then
        'Thank you! Your payment and reconnection fee are verified, so your account is active again.'
      else
        'Thank you! Your payment is verified, so your account is active again.'
      end);
  end if;
  return true;
end;
$function$;

-- The client reactivation trigger already queues reconnect. Do not enqueue a
-- second create command when the service sync follows it in the same update.
create or replace function public.router_queue_from_service()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  v_profile text;
  v_actor uuid := coalesce(auth.uid(), NEW.technician_user_id, '00000000-0000-0000-0000-000000000000'::uuid);
  v_plan text;
  v_trusted boolean;
begin
  if NEW.device_id is null or not public.tenant_uses_routers(NEW.tenant_id) then return NEW; end if;

  -- Install finished: create the PPPoE account (once per line).
  if NEW.status = 'active' and lower(coalesce(NEW.installation_status, '')) = 'installed'
     and not (coalesce(OLD.status, '') = 'active' and lower(coalesce(OLD.installation_status, '')) = 'installed') then
    if exists (
      select 1 from public.device_commands dc
      where dc.client_service_id = NEW.id
        and dc.status in ('pending', 'running')
        and dc.action in ('create', 'reconnect', 'change_profile')
    ) then
      return NEW;
    end if;
    select m.profile_name into v_profile from public.plan_profile_map m
    where m.device_id = NEW.device_id and m.plan_id = NEW.plan_id and m.group_code = NEW.group_code;
    if v_profile is not null then
      insert into public.device_commands (tenant_id, device_id, client_service_id, username, action,
                                          desired_profile, password, request_id, created_by)
      values (NEW.tenant_id, NEW.device_id, NEW.id, NEW.pppoe_name, 'create', v_profile,
              (select s.password from public.service_pppoe_secrets s where s.client_service_id = NEW.id),
              md5('create:' || NEW.id::text)::uuid, v_actor)
      on conflict (request_id) do nothing;
    end if;
    return NEW;
  end if;

  -- Plan changed on an installed, active line: move it to the new plan's profile.
  if NEW.plan_id is distinct from OLD.plan_id and NEW.plan_id is not null
     and NEW.status = 'active' and lower(coalesce(NEW.installation_status, '')) = 'installed'
     and NEW.pppoe_name is not null then
    v_trusted := auth.uid() is null
      or public.has_permission(NEW.tenant_id, 'network')
      or public.actor_is_payment_staff(auth.uid(), NEW.tenant_id);
    select m.profile_name into v_profile from public.plan_profile_map m
    where m.device_id = NEW.device_id and m.plan_id = NEW.plan_id and m.group_code = NEW.group_code;
    if v_profile is not null and v_trusted then
      insert into public.device_commands (tenant_id, device_id, client_service_id, username, action,
                                          desired_profile, request_id, created_by)
      values (NEW.tenant_id, NEW.device_id, NEW.id, NEW.pppoe_name, 'change_profile', v_profile,
              gen_random_uuid(), v_actor);
    else
      select ip.plan_name into v_plan from public.internet_plans ip where ip.id = NEW.plan_id;
      insert into public.ops_signals (tenant_id, kind, severity, entity_type, entity_id, summary, details)
      values (NEW.tenant_id, 'router_profile_missing', 'warn', 'client_service', NEW.id,
              case when v_profile is null
                then format('Plan changed to %s but the router has no profile for it on %s. Map it, then press Change profile.',
                            coalesce(v_plan, '?'), NEW.group_code)
                else format('Plan changed to %s by someone without router rights. Check it, then press Change profile.',
                            coalesce(v_plan, '?'))
              end,
              jsonb_build_object('device_id', NEW.device_id, 'plan_id', NEW.plan_id, 'group_code', NEW.group_code,
                                 'changed_by', auth.uid()))
      on conflict (tenant_id, kind, entity_type, entity_id) do update
        set status = 'open', summary = excluded.summary, details = excluded.details,
            updated_at = now(), resolved_at = null;
    end if;
  end if;
  return NEW;
end;
$function$;

