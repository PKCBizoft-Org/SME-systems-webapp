-- PKC installation flow, step 9: when Accounting verifies an installation payment, they press
-- "Remit" and attach a photo of the money handed in (usually cash the technician collected).
-- The photo is shown next to the customer's own receipt before "Verify payment".
--
-- The photo is uploaded by the staff member's browser into the payment-proofs bucket at
-- <staff uid>/<client id>/remit-<submission>-<time>.jpg, which the existing storage policies
-- already allow (insert: own first folder; read: admin/accounting of that client's business).

alter table public.payment_submissions
  add column if not exists remit_proof_path text,
  add column if not exists remit_by uuid,
  add column if not exists remit_at timestamptz;

create or replace function public.set_remit_proof(p_submission uuid, p_path text)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  sub public.payment_submissions%rowtype;
  v_uid uuid := auth.uid();
begin
  select * into sub from public.payment_submissions where id = p_submission for update;
  if not found then
    raise exception 'Payment submission not found.';
  end if;
  if v_uid is null or not public.actor_is_payment_staff(v_uid, sub.tenant_id) then
    raise exception 'Only accounting or admin staff can add a remit photo.';
  end if;
  if lower(coalesce(sub.status, 'pending')) <> 'pending' then
    raise exception 'This payment was already %.', lower(sub.status);
  end if;
  -- Only a photo this staff member uploaded for this customer.
  if p_path is null or p_path not like v_uid::text || '/' || sub.client_id::text || '/remit-%' then
    raise exception 'That remit photo is not valid.';
  end if;

  update public.payment_submissions
  set remit_proof_path = p_path, remit_by = v_uid, remit_at = now()
  where id = sub.id;
end;
$$;
revoke execute on function public.set_remit_proof(uuid, text) from public, anon;
grant execute on function public.set_remit_proof(uuid, text) to authenticated, service_role;
