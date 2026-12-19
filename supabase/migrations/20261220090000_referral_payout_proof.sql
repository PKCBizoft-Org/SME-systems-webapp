-- PKC 2026-12-20: require a PHOTO PROOF when an accounting/admin releases a
-- referral payout -- for both customer withdrawals and staff rewards. The web
-- portal captures the photo with the camera (no gallery), uploads it to the
-- expense-proofs bucket, and passes the path to these RPCs, which now store it
-- and refuse the "paid" action without it.

alter table public.referral_withdrawals   add column if not exists payout_proof_path text;
alter table public.staff_referral_rewards add column if not exists payout_proof_path text;

-- Adding a parameter changes the signature, so drop the old versions first
-- (only the accounting API routes call these; no triggers depend on them).
drop function if exists public.process_referral_withdrawal_as(uuid, uuid, text, text, text);
drop function if exists public.staff_referral_mark_paid_as(uuid, uuid, text);

create or replace function public.process_referral_withdrawal_as(
  p_withdrawal_id uuid,
  p_actor uuid,
  p_action text,
  p_reference text default null,
  p_note text default null,
  p_proof_path text default null
)
returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  w public.referral_withdrawals%rowtype;
  cl public.clients%rowtype;
  v_ref text := nullif(btrim(coalesce(p_reference, '')), '');
  v_note text := nullif(btrim(coalesce(p_note, '')), '');
  v_proof text := nullif(btrim(coalesce(p_proof_path, '')), '');
  v_status text;
  v_email text;
  v_title text;
  v_body text;
begin
  if p_action not in ('processing', 'paid', 'reject') then
    raise exception 'Unknown action.';
  end if;

  select * into w from public.referral_withdrawals where id = p_withdrawal_id for update;
  if not found then
    raise exception 'Withdrawal not found.';
  end if;

  select * into cl from public.clients where id = w.referrer_client_id;

  if not public.actor_is_payment_staff(p_actor, cl.tenant_id) then
    raise exception 'Only accounting or admin staff can process withdrawals.';
  end if;

  if cl.user_id is not null and cl.user_id = p_actor then
    raise exception 'You cannot process your own withdrawal.';
  end if;

  v_status := lower(w.status);

  if p_action = 'processing' then
    if v_status <> 'pending' then
      raise exception 'Only a pending request can be started (this one is %).', v_status;
    end if;
    update public.referral_withdrawals
    set status = 'Processing', processed_by = p_actor, updated_at = now()
    where id = w.id;
    v_title := 'Your payout is being processed';
    v_body := format('Accounting is sending your PHP %s referral payout.', to_char(w.net_amount, 'FM999,999,990.00'));

  elsif p_action = 'paid' then
    if v_status not in ('pending', 'processing') then
      raise exception 'This withdrawal is already % and cannot be marked paid.', v_status;
    end if;
    if v_ref is null then
      raise exception 'Enter the reference number of the transfer you sent.';
    end if;
    if v_proof is null then
      raise exception 'Take a photo of the payout as proof before marking it paid.';
    end if;
    update public.referral_withdrawals
    set status = 'Paid', processed_at = now(), processed_by = p_actor,
        payout_reference = v_ref, payout_proof_path = v_proof,
        accounting_notes = v_note, updated_at = now()
    where id = w.id;
    update public.referral_rewards
    set status = 'Withdrawn', updated_at = now()
    where withdrawal_id = w.id and lower(status) = 'reserved';
    update public.referrals
    set bonus_status = 'Paid', bonus_paid_at = now()
    where id in (select referral_id from public.referral_rewards where withdrawal_id = w.id);
    v_title := 'Referral payout sent';
    v_body := format('PHP %s was sent to your %s account (ref %s). Thank you for referring!',
                     to_char(w.net_amount, 'FM999,999,990.00'), w.payout_method, v_ref);

  else
    if v_status not in ('pending', 'processing') then
      raise exception 'This withdrawal is already % and cannot be rejected.', v_status;
    end if;
    if v_note is null then
      raise exception 'Tell the customer why the withdrawal was rejected.';
    end if;
    update public.referral_withdrawals
    set status = 'Rejected', processed_at = now(), processed_by = p_actor,
        reject_reason = v_note, accounting_notes = v_note, updated_at = now()
    where id = w.id;
    update public.referral_rewards
    set status = 'Eligible', withdrawal_id = null, updated_at = now()
    where withdrawal_id = w.id and lower(status) = 'reserved';
    v_title := 'Referral withdrawal was not approved';
    v_body := format('Reason: %s. Your PHP %s is back in your referral balance.', v_note, to_char(w.gross_amount, 'FM999,999,990.00'));
  end if;

  select email into v_email from auth.users where id = p_actor;
  insert into public.audit_log (tenant_id, client_id, changed_by_email, field_name, old_value, new_value)
  values (
    cl.tenant_id, cl.id, coalesce(v_email, 'Unknown'), 'referral_withdrawal_' || p_action,
    w.status,
    format('PHP %s net / %s %s', w.net_amount, w.payout_method, coalesce(v_ref, v_note, ''))
  );

  if cl.user_id is not null then
    perform public.team_push(cl.user_id, v_title, v_body);
  end if;

  return jsonb_build_object(
    'action', p_action,
    'gross', w.gross_amount,
    'net', w.net_amount,
    'method', w.payout_method,
    'account_name', w.payout_account_name,
    'account_number', w.payout_account_number,
    'reference', v_ref,
    'reason', case when p_action = 'reject' then v_note end,
    'customer_name', cl.customer_name,
    'customer_email', cl.email
  );
end;
$function$;

create or replace function public.staff_referral_mark_paid_as(
  p_id uuid,
  p_actor uuid,
  p_note text default null,
  p_proof_path text default null
)
returns void
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  r public.staff_referral_rewards%rowtype;
  v_proof text := nullif(btrim(coalesce(p_proof_path, '')), '');
begin
  select * into r from public.staff_referral_rewards where id = p_id for update;
  if not found then raise exception 'Reward not found.'; end if;
  if not exists (
    select 1 from public.tenant_users tu
    where tu.user_id = p_actor and tu.tenant_id = r.tenant_id and tu.role in ('admin', 'accounting')
  ) then
    raise exception 'Only accounting or admin can pay rewards.';
  end if;
  if r.staff_user_id = p_actor then raise exception 'You cannot pay your own reward.'; end if;
  if r.status = 'Paid' then raise exception 'This reward was already paid.'; end if;
  if v_proof is null then
    raise exception 'Take a photo of the cash payout as proof before marking it paid.';
  end if;
  update public.staff_referral_rewards
  set status = 'Paid', paid_at = now(), paid_by = p_actor,
      note = nullif(btrim(coalesce(p_note, '')), ''), payout_proof_path = v_proof
  where id = p_id;
  perform public.team_push(r.staff_user_id, 'Referral reward paid',
    format('PHP %s for your referral was paid in cash.', trim_scale(r.amount)));
end;
$function$;

revoke all on function public.process_referral_withdrawal_as(uuid, uuid, text, text, text, text) from public, anon;
revoke all on function public.staff_referral_mark_paid_as(uuid, uuid, text, text) from public, anon;
grant execute on function public.process_referral_withdrawal_as(uuid, uuid, text, text, text, text) to authenticated, service_role;
grant execute on function public.staff_referral_mark_paid_as(uuid, uuid, text, text) to authenticated, service_role;
