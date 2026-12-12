-- Follow-up to 20261212150000 (security review): the reconnection fee counts only if it was
-- really paid (money recorded, nothing left) or deliberately waived. A cancelled/void fee or a
-- zero-amount fee no longer brings a terminated account back on.
create or replace function public.restore_terminated_if_paid(p_client_id uuid)
returns boolean
language plpgsql
security definer
set search_path = public
as $fn$
declare
  c public.clients%rowtype;
  v_term date;
begin
  select * into c from public.clients where id = p_client_id for update;
  if not found or lower(coalesce(c.installation_status, '')) <> 'terminated' then return false; end if;
  if exists (
    select 1 from public.billing_balances bb
    where bb.client_id = c.id and not bb.closed and bb.balance > 0
  ) then
    return false;
  end if;
  select max(a.changed_at at time zone 'Asia/Manila')::date into v_term
  from public.audit_log a
  where a.client_id = c.id
    and (a.field_name = 'auto_terminated'
         or (a.field_name ilike '%installation_status%' and a.new_value ilike 'terminated%')
         or a.new_value = 'Removed (history kept)');
  if not exists (
    select 1 from public.billing_balances bb
    where bb.client_id = c.id
      and bb.bill_type = 'Reconnection Fee'
      and ((not bb.closed and bb.paid > 0 and bb.balance <= 0) or lower(coalesce(bb.status, '')) = 'waived')
      and (v_term is null or bb.bill_date >= v_term)
  ) then
    return false;
  end if;
  update public.clients
  set installation_status = 'Installed', account_status = 'Active', disconnection_flag = false
  where id = c.id;
  insert into public.audit_log (tenant_id, client_id, changed_by_email, field_name, old_value, new_value)
  values (c.tenant_id, c.id, 'system (billing)', 'auto_reconnected', 'Terminated',
          'Installed: paid in full, including the reconnection fee');
  if c.user_id is not null then
    perform public.team_push(c.user_id, 'Your service is back on',
      'Thank you! Your payment and reconnection fee are verified, so your account is active again.');
  end if;
  return true;
end;
$fn$;
revoke execute on function public.restore_terminated_if_paid(uuid) from public, anon, authenticated;
grant execute on function public.restore_terminated_if_paid(uuid) to service_role;
