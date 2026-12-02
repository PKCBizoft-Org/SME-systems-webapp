-- Pay without the app: a linked Messenger customer pays by GCash (the bot sends the
-- business's QR), sends the receipt photo, reference number and amount in the chat, and
-- the payment lands in the normal Accounting verification queue.
--   * payment_submissions.user_id may be empty (customers without an app account);
--     every check and push already treats it as optional (coalesce with clients.user_id).
--   * source / messenger_psid: so staff see where it came from and the customer can be
--     told on Messenger when it is verified or rejected.
--   * messenger_submit_payment: server-only (service role), same bill split as
--     submit_bills_payment.

alter table public.payment_submissions alter column user_id drop not null;
alter table public.payment_submissions
  add column if not exists source text,
  add column if not exists messenger_psid text;

alter table public.messenger_threads
  add column if not exists pay_proof_path text,
  add column if not exists pay_proof_hash text,
  add column if not exists pay_proof_at timestamptz,
  add column if not exists pay_ref text,
  add column if not exists after_link text;

alter table public.tenants add column if not exists gcash_qr_url text;
update public.tenants set gcash_qr_url = 'https://bizoftph.com/pay/pkc-gcash-qr.png' where name = 'PKC NetLink';

create or replace function public.messenger_submit_payment(
  p_client_id uuid,
  p_amount numeric,
  p_reference_number text,
  p_proof_path text,
  p_proof_hash text,
  p_psid text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_client public.clients%rowtype;
  v_ref text := nullif(regexp_replace(coalesce(p_reference_number, ''), '\s', '', 'g'), '');
  v_proof text := nullif(btrim(coalesce(p_proof_path, '')), '');
  v_group uuid := gen_random_uuid();
  v_left numeric;
  v_total numeric := 0;
  v_parts jsonb := '[]'::jsonb;
  v_part jsonb;
  v_count int;
  v_i int := 0;
  b record;
begin
  select * into v_client from public.clients where id = p_client_id;
  if not found then
    raise exception 'That account could not be found.';
  end if;
  if p_amount is null or p_amount <= 0 or p_amount <> round(p_amount, 2) then
    raise exception 'Enter the amount you paid.';
  end if;
  if v_ref is null then
    raise exception 'Enter the reference number from the receipt.';
  end if;
  if v_proof is null or v_proof not like 'messenger/' || v_client.id::text || '/%' then
    raise exception 'Send the receipt photo first.';
  end if;
  if public.reference_in_use(v_client.tenant_id, v_ref) then
    raise exception 'That reference number was already submitted.';
  end if;

  v_left := p_amount;
  for b in
    select bl.id,
           coalesce(bl.final_amount, bl.amount_due, bl.original_amount, 0)
             - coalesce((select sum(amount_paid) filter (where amount_paid > 0) from public.payments p where p.billing_id = bl.id), 0)
             - coalesce((select sum(amount_claimed) from public.payment_submissions s where s.billing_id = bl.id and s.status = 'Pending'), 0)
             as payable
    from public.billing bl
    where bl.client_id = v_client.id
      and lower(coalesce(bl.status, '')) not in ('cancelled', 'canceled', 'void', 'waived')
    order by bl.due_date nulls last, bl.bill_date nulls last, bl.bill_id
    for update of bl
  loop
    continue when b.payable <= 0;
    v_total := v_total + b.payable;
    if v_left > 0 then
      v_parts := v_parts || jsonb_build_object('billing_id', b.id, 'amount', least(v_left, b.payable));
      v_left := v_left - least(v_left, b.payable);
    end if;
  end loop;

  if v_total <= 0 then
    raise exception 'There is nothing left to pay. A payment may already be waiting for Accounting.';
  end if;
  if v_left > 0 then
    raise exception 'The amount is more than what is left on your bills (PHP %).', to_char(v_total, 'FM999,999,990.00');
  end if;

  v_count := jsonb_array_length(v_parts);
  perform set_config('pkc.payment_group', 'on', true);
  for v_part in select value from jsonb_array_elements(v_parts) loop
    v_i := v_i + 1;
    insert into public.payment_submissions (
      id, group_id, client_id, user_id, billing_id, amount_claimed, payment_method, reference_number,
      payment_date, proof_path, proof_hash, status, source, messenger_psid
    ) values (
      case when v_i = v_count then v_group else gen_random_uuid() end,
      case when v_count > 1 then v_group end,
      v_client.id, v_client.user_id, (v_part->>'billing_id')::uuid, (v_part->>'amount')::numeric,
      'GCash', v_ref, public.today_ph(), v_proof, nullif(p_proof_hash, ''), 'Pending', 'messenger', p_psid
    );
  end loop;

  return jsonb_build_object('id', v_group, 'amount', p_amount, 'total', v_total, 'left_after', v_total - p_amount);
end;
$$;
revoke execute on function public.messenger_submit_payment(uuid, numeric, text, text, text, text) from public, anon, authenticated;
grant execute on function public.messenger_submit_payment(uuid, numeric, text, text, text, text) to service_role;
