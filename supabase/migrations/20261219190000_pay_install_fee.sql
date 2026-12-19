-- PKC 2026-12-19: let an INSTALLED-BUT-UNPAID customer re-pay the one-time
-- installation fee from the app.
--
-- Install-before-payment means a line can become Installed + Active before the
-- fee is settled; its install request then sits at 'Installed - payment pending'.
-- If the customer's install payment was withdrawn/rejected, they were stranded:
--   * submit_plan_purchase_v2 is new-customer-only (and expects the plan price,
--     not the fee, once the account is active), and
--   * the app hides the installation fee for an active+installed customer.
-- So there was no self-service way to pay. This RPC fixes that.
--
-- It attaches a fresh Pending payment to the EXISTING install request (never a
-- new request), for ONLINE methods only (GCash/Maya/GoTyme/BPI) -- the customer
-- is already installed so there is no technician on site to hand cash to (cash
-- after install goes through a collector, same rule as bill payments). Accounting
-- verifies it the normal way; on verify the request clears.
--
-- Safe against duplicate install jobs: open_install_job_on_application() returns
-- early when the client is already active/installed.

create or replace function public.pay_install_fee(
  p_client_id uuid,
  p_payment_method text,
  p_reference_number text default null,
  p_gcash_mobile text default null,
  p_payment_date date default null,
  p_payment_proof_path text default null
)
returns uuid
language plpgsql
security definer
set search_path to 'public'
as $fn$
declare
  v_user_id uuid := auth.uid();
  v_today date := public.today_ph();
  v_pay_date date := coalesce(p_payment_date, public.today_ph());
  v_ref text := nullif(btrim(coalesce(p_reference_number, '')), '');
  v_tenant_id uuid;
  v_installed boolean;
  v_sr uuid;
  v_fee numeric;
  v_id uuid;
begin
  if v_user_id is null then
    raise exception 'You must be signed in.';
  end if;

  select c.tenant_id,
         lower(coalesce(c.installation_status, '')) in ('installed', 'completed', 'done')
  into v_tenant_id, v_installed
  from public.clients c
  where c.id = p_client_id and c.user_id = v_user_id;
  if not found then
    raise exception 'Customer account not found.';
  end if;
  if not v_installed then
    raise exception 'New customers pay the installation fee when they apply. This is only for an installed line whose fee is still due.';
  end if;

  -- The installation whose fee is still unpaid.
  select id into v_sr
  from public.service_requests
  where client_id = p_client_id
    and request_type = 'plan_change'
    and lower(coalesce(status, '')) = 'installed - payment pending'
  order by created_at desc
  limit 1;
  if v_sr is null then
    raise exception 'No installation fee is due on this account.';
  end if;

  -- One payment waits at a time (avoid double submissions / double verify).
  if exists (
    select 1 from public.payment_submissions s
    where s.service_request_id = v_sr and s.status = 'Pending'
  ) then
    raise exception 'An installation-fee payment is already waiting for Accounting.';
  end if;

  v_fee := public.install_fee(v_tenant_id);
  if v_fee is null or v_fee <= 0 then
    raise exception 'The installation fee is not set. Please contact support.';
  end if;

  -- Online only after install (no technician on site for cash).
  if p_payment_method not in ('GCash', 'Maya', 'GoTyme', 'BPI') then
    raise exception 'Choose an online payment method (GCash, Maya, GoTyme or BPI).';
  end if;
  if v_ref is null then
    raise exception 'Enter the transaction reference number from your payment.';
  end if;
  if nullif(btrim(p_payment_proof_path), '') is null then
    raise exception 'Attach a screenshot/receipt of your payment.';
  end if;
  if btrim(p_payment_proof_path) not like v_user_id::text || '/%' then
    raise exception 'That receipt photo does not belong to your account. Upload it again.';
  end if;
  if p_payment_method = 'GCash' and nullif(btrim(p_gcash_mobile), '') is null then
    raise exception 'GCash mobile number is required.';
  end if;
  if public.reference_in_use(v_tenant_id, v_ref, null) then
    raise exception 'That reference number was already submitted. Check your receipt, or contact Accounting if you think this is a mistake.';
  end if;
  if v_pay_date > v_today then
    raise exception 'The payment date cannot be in the future.';
  end if;
  if v_pay_date < v_today - 365 then
    raise exception 'The payment date is too far in the past. Please check it.';
  end if;

  insert into public.payment_submissions (
    tenant_id, client_id, user_id, service_request_id, amount_claimed, payment_method,
    reference_number, gcash_mobile, payment_date, proof_path, status, source
  ) values (
    v_tenant_id, p_client_id, v_user_id, v_sr, v_fee, p_payment_method,
    v_ref, nullif(btrim(p_gcash_mobile), ''), v_pay_date,
    nullif(btrim(p_payment_proof_path), ''), 'Pending', 'install_fee_repay'
  )
  returning id into v_id;

  perform public.push_billing_staff(
    v_tenant_id, 'Installation fee payment',
    'A customer submitted their installation fee for verification.'
  );

  return v_id;
end;
$fn$;

revoke execute on function public.pay_install_fee(uuid, text, text, text, date, text) from public, anon;
grant execute on function public.pay_install_fee(uuid, text, text, text, date, text) to authenticated;
