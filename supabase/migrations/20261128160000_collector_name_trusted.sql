-- Security follow-up: the collector's display name came from user_metadata, which a
-- user can change themselves (auth.updateUser). A collector could rename themselves to
-- look like someone else on Accounting's screen. The stored collected_by id was always
-- right; this makes the name shown next to it include the sign-in email, which the user
-- cannot change without confirming it and which the admin set when adding them.
create or replace function public.trusted_staff_label(p_user uuid)
returns text
language sql
stable
security definer
set search_path to 'public'
as $fn$
  select case
    when nullif(u.raw_user_meta_data ->> 'full_name', '') is null then u.email
    else (u.raw_user_meta_data ->> 'full_name') || ' <' || u.email || '>'
  end
  from auth.users u where u.id = p_user;
$fn$;
revoke execute on function public.trusted_staff_label(uuid) from public, anon, authenticated;

-- The collector's name is saved with their email from now on.
create or replace function public.collector_submit_cash(
  p_billing_id uuid,
  p_amount numeric,
  p_paid_by text,
  p_proof_path text,
  p_latitude double precision default null,
  p_longitude double precision default null,
  p_captured_at timestamptz default null,
  p_client_ref uuid default null
)
returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $fn$
declare
  v_actor uuid := auth.uid();
  v_bill public.billing%rowtype;
  v_client public.clients%rowtype;
  v_total numeric;
  v_paid numeric;
  v_pending numeric;
  v_remaining numeric;
  v_paid_by text := nullif(btrim(coalesce(p_paid_by, '')), '');
  v_proof text := nullif(btrim(coalesce(p_proof_path, '')), '');
  v_existing public.payment_submissions%rowtype;
  v_id uuid;
begin
  if v_actor is null then
    raise exception 'You must be signed in.';
  end if;

  -- Sent again after lost signal: hand back the one already made.
  if p_client_ref is not null then
    select * into v_existing from public.payment_submissions where client_ref = p_client_ref;
    if found then
      if v_existing.collected_by is distinct from v_actor then
        raise exception 'This payment was already sent by someone else.';
      end if;
      select * into v_bill from public.billing where id = v_existing.billing_id;
      select * into v_client from public.clients where id = v_existing.client_id;
      return jsonb_build_object('id', v_existing.id, 'repeat', true, 'amount', v_existing.amount_claimed,
        'bill_id', v_bill.bill_id, 'client_id', v_client.id, 'customer_name', v_client.customer_name);
    end if;
  end if;

  select * into v_bill from public.billing where id = p_billing_id for update;
  if not found then
    raise exception 'Bill not found.';
  end if;

  if not public.actor_is_collector(v_actor, v_bill.tenant_id) then
    raise exception 'Only collectors of this business can send collected cash.';
  end if;

  select * into v_client from public.clients where id = v_bill.client_id;
  if v_client.user_id is not null and v_client.user_id = v_actor then
    raise exception 'You cannot collect a payment for your own account.';
  end if;

  if lower(coalesce(v_bill.status, '')) in ('cancelled', 'canceled', 'void', 'waived') then
    raise exception 'Bill % is no longer open (%).', v_bill.bill_id, v_bill.status;
  end if;

  if p_amount is null or p_amount <= 0 or p_amount <> round(p_amount, 2) then
    raise exception 'Enter the amount received (up to 2 decimals).';
  end if;

  v_total := coalesce(v_bill.final_amount, v_bill.amount_due, v_bill.original_amount, 0);
  select coalesce(sum(amount_paid) filter (where amount_paid > 0), 0) into v_paid
  from public.payments where billing_id = v_bill.id;
  select coalesce(sum(amount_claimed), 0) into v_pending
  from public.payment_submissions where billing_id = v_bill.id and status = 'Pending';
  v_remaining := v_total - v_paid;

  if v_remaining <= 0 then
    raise exception 'Bill % is already fully paid.', v_bill.bill_id;
  end if;
  if p_amount > v_remaining then
    raise exception 'Only PHP % is left on bill %.', to_char(v_remaining, 'FM999,999,990.00'), v_bill.bill_id;
  end if;
  if p_amount + v_pending > v_remaining then
    raise exception 'A payment for bill % is already waiting for Accounting (PHP %). Do not collect it twice.',
      v_bill.bill_id, to_char(v_pending, 'FM999,999,990.00');
  end if;

  if v_paid_by is null then
    raise exception 'Enter who paid (for example: the customer, or their wife).';
  end if;

  if v_proof is null then
    raise exception 'Take a photo of the signed receipt first.';
  end if;
  if v_proof not like v_actor::text || '/' || v_client.id::text || '/%' then
    raise exception 'That photo does not belong to this payment. Take it again.';
  end if;

  if (p_latitude is null) <> (p_longitude is null)
     or (p_latitude is not null and (p_latitude not between -90 and 90 or p_longitude not between -180 and 180)) then
    raise exception 'The location is not valid.';
  end if;

  insert into public.payment_submissions (
    client_id, user_id, billing_id, amount_claimed, payment_method, payment_date, proof_path, status,
    collected_by, collector_name, paid_by, latitude, longitude, captured_at, client_ref
  ) values (
    v_client.id, coalesce(v_client.user_id, v_actor), v_bill.id, p_amount, 'Cash', public.today_ph(), v_proof, 'Pending',
    v_actor,
    public.trusted_staff_label(v_actor),
    left(v_paid_by, 80), p_latitude, p_longitude,
    least(coalesce(p_captured_at, now()), now()), p_client_ref
  )
  returning id into v_id;

  -- Text the customer right away (the web app holds the SMS key and sends it once).
  -- A failed call must never lose the payment.
  begin
    perform net.http_post(
      url := 'https://bizoftph.com/api/sms/cash-collected',
      headers := jsonb_build_object('Content-Type', 'application/json',
        'x-push-secret', (select secret from public.push_config limit 1)),
      body := jsonb_build_object('submission_id', v_id)
    );
  exception when others then
    raise warning 'cash-collected text not queued: %', sqlerrm;
  end;

  return jsonb_build_object('id', v_id, 'repeat', false, 'amount', p_amount, 'bill_id', v_bill.bill_id,
    'client_id', v_client.id, 'customer_name', v_client.customer_name);
end;
$fn$;
revoke execute on function public.collector_submit_cash(uuid, numeric, text, text, double precision, double precision, timestamptz, uuid) from public, anon;
grant execute on function public.collector_submit_cash(uuid, numeric, text, text, double precision, double precision, timestamptz, uuid) to authenticated;
