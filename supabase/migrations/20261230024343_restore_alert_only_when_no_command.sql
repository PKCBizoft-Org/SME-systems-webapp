-- The "no router command was queued" alert compared the command's time (start of the transaction)
-- with the start of the statement, which is later when a payment is saved through the website or app.
-- So it could warn staff about a line whose reconnect was queued correctly. Only v_started changes.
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
  v_started timestamptz := now(); -- device_commands.created_at is the transaction time too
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
