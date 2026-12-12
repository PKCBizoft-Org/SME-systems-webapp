-- PKC 2026-12-12, two fixes.
--
-- 1. Collected cash: Approve first, Verify only after the collector remits.
--    Before: accounting could verify a collector's cash before the collector handed it in, so
--    the remit step proved nothing. Now (same idea as the technician's cash installation fee):
--      * the collector sends the cash from the Collect page -> it waits in Payment verification;
--      * accounting presses "Approve payment" (details checked; the bill is NOT paid yet);
--      * the collector presses Remit in the app and hands in the cash;
--      * only then can accounting press "Verify payment" (the bill is paid, service restored).
--    Reject still works at any time. Nobody can approve cash they collected themselves.
--
-- 2. Terminated customers who pay come back on.
--    Before: termination was one-way; a terminated customer who paid everything stayed
--    Terminated / Inactive. Now, as soon as a terminated customer has NO unpaid balance and a
--    paid (or waived) Reconnection Fee bill dated on/after their termination, the account goes
--    back to Installed / Active, the disconnection flag clears, the history log records it and
--    the customer gets a push (the existing reconnected trigger sends the SMS).
--    Checked whenever a payment is recorded or a bill's status changes, and once now for
--    everyone already terminated.

-- ---------------------------------------------------------------- 1. approve step
alter table public.payment_submissions
  add column if not exists approved_at timestamptz,
  add column if not exists approved_by uuid references auth.users(id);

create or replace function public.approve_collected_payment_as(p_submission_id uuid, p_actor uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $fn$
declare
  s public.payment_submissions%rowtype;
  v_count integer;
begin
  select * into s from public.payment_submissions where id = p_submission_id for update;
  if not found then raise exception 'Payment not found.'; end if;
  if not exists (
    select 1 from public.tenant_users tu
    where tu.user_id = p_actor and tu.tenant_id = s.tenant_id and tu.role in ('admin', 'accounting')
  ) then
    raise exception 'Only accounting or admin can approve payments.';
  end if;
  if s.collected_by is null then raise exception 'Only cash from a collector needs approval first.'; end if;
  if coalesce(s.status, '') <> 'Pending' then raise exception 'This payment was already checked.'; end if;
  if s.collected_by = p_actor then
    raise exception 'You cannot approve cash you collected yourself. Ask another accounting or admin staff.';
  end if;

  -- One receipt split over several bills is approved as a whole.
  update public.payment_submissions p
  set approved_at = coalesce(p.approved_at, now()), approved_by = coalesce(p.approved_by, p_actor)
  where p.status = 'Pending'
    and (p.id = s.id or (s.group_id is not null and p.group_id = s.group_id
                         and p.client_id = s.client_id and p.tenant_id = s.tenant_id));
  get diagnostics v_count = row_count;
  return jsonb_build_object('approved', v_count, 'remitted', s.remittance_id is not null);
end;
$fn$;
revoke execute on function public.approve_collected_payment_as(uuid, uuid) from public, anon, authenticated;
grant execute on function public.approve_collected_payment_as(uuid, uuid) to service_role;

create or replace function public.guard_collected_verify()
returns trigger
language plpgsql
set search_path = public
as $fn$
begin
  if current_user in ('authenticated', 'anon')
     and (NEW.approved_at is distinct from OLD.approved_at or NEW.approved_by is distinct from OLD.approved_by) then
    raise exception 'Use Approve payment in Payment verification.';
  end if;
  if OLD.collected_by is not null and NEW.status = 'Verified' and OLD.status is distinct from 'Verified' then
    if NEW.approved_at is null then
      raise exception 'Approve this collected cash first.';
    end if;
    if NEW.remittance_id is null then
      raise exception 'Waiting for the collector to remit this cash. Verify it after the collector hands it in (Remit in the app).';
    end if;
  end if;
  return NEW;
end;
$fn$;

drop trigger if exists payment_submission_collected_verify_guard on public.payment_submissions;
create trigger payment_submission_collected_verify_guard
  before update on public.payment_submissions
  for each row execute function public.guard_collected_verify();

-- ---------------------------------------------------------------- 2. reconnect when paid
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

  -- When the account was last terminated (by the nightly run, by staff, or removed by an admin).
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
      and (bb.balance <= 0 or bb.closed)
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

create or replace function public.restore_terminated_on_payment()
returns trigger
language plpgsql
security definer
set search_path = public
as $fn$
begin
  if NEW.client_id is not null then
    begin
      perform public.restore_terminated_if_paid(NEW.client_id);
    exception when others then
      -- Never block recording a payment; the account can still be reactivated by hand.
      raise warning 'restore_terminated_if_paid(%) failed: %', NEW.client_id, sqlerrm;
    end;
  end if;
  return null;
end;
$fn$;

drop trigger if exists payments_restore_terminated on public.payments;
create trigger payments_restore_terminated
  after insert on public.payments
  for each row execute function public.restore_terminated_on_payment();

drop trigger if exists billing_restore_terminated on public.billing;
create trigger billing_restore_terminated
  after insert or update of status on public.billing
  for each row execute function public.restore_terminated_on_payment();

-- Customers already terminated who meet the rule (e.g. paid before this fix).
select public.restore_terminated_if_paid(c.id)
from public.clients c
where lower(coalesce(c.installation_status, '')) = 'terminated';
