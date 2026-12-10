-- Remit photo moves to the technician (PKC 2026-12-10).
-- The technician who collected a customer's CASH installation fee presses "Remit" in the app
-- and takes a photo of the money handed in. Accounting sees the photo on the pending payment
-- in Payment verification and then verifies it. Accounting no longer takes the photo itself.
-- Collector remittances are unchanged.
--
-- A payment is "cash to remit" for a technician when ALL of these hold:
--   * the technician is the LEAD on an installation job (crew helpers do not hold the cash);
--   * the job is finished (completed or awaiting the customer's signature): the cash is
--     collected at the installation, not when the customer applies;
--   * the payment is pending, paid in cash, and was NOT recorded by a collector (a collector
--     hands that cash in through their own remittance);
--   * it is this job's installation fee: the application's own payment (same request, no bill),
--     or a payment on an 'Installation Fee' bill when this is the customer's latest installation.
--
-- The photo is uploaded by the technician's phone into the payment-proofs bucket at
-- <technician uid>/<client id>/remit-<submission>-<time>.jpg; the existing storage policies
-- already allow that (insert: own first folder; read: admin/accounting of that client's business).

-- Every cash installation fee this technician holds, sent or not (the rules above).
create or replace function public.install_cash_rows(p_uid uuid)
returns table (
  job_id uuid, submission_id uuid, client_id uuid, customer_name text,
  amount numeric, created_at timestamptz, remit_proof_path text, remit_at timestamptz
)
language sql
stable
security definer
set search_path = public
as $$
  select r.id, s.id, s.client_id, c.customer_name, s.amount_claimed, s.created_at, s.remit_proof_path, s.remit_at
  from public.repair_records r
  join public.payment_submissions s on s.client_id = r.client_id
  left join public.billing b on b.id = s.billing_id
  left join public.clients c on c.id = r.client_id
  where p_uid is not null
    and r.technician_user_id = p_uid
    and r.job_type = 'installation'
    and coalesce(r.status, '') ~* '(complete|resolved|done|fixed|awaiting signature)'
    and coalesce(r.status, '') !~* 'cancel'
    and lower(coalesce(s.status, 'pending')) = 'pending'
    and lower(coalesce(s.payment_method, '')) = 'cash'
    and s.collected_by is null
    and (
      (s.billing_id is null and r.service_request_id is not null and s.service_request_id = r.service_request_id)
      or (
        b.bill_type = 'Installation Fee'
        and r.id = (
          select r2.id from public.repair_records r2
          where r2.client_id = r.client_id
            and r2.job_type = 'installation'
            and coalesce(r2.status, '') !~* 'cancel'
          order by r2.created_at desc
          limit 1
        )
      )
    );
$$;
revoke execute on function public.install_cash_rows(uuid) from public, anon, authenticated;
grant execute on function public.install_cash_rows(uuid) to service_role;

-- The Remit box on one job card.
create or replace function public.job_install_cash(p_job uuid)
returns table (submission_id uuid, client_id uuid, amount numeric, remit_proof_path text, remit_at timestamptz)
language sql
stable
security definer
set search_path = public
as $$
  select x.submission_id, x.client_id, x.amount, x.remit_proof_path, x.remit_at
  from public.install_cash_rows(auth.uid()) x
  where x.job_id = p_job
  order by x.created_at;
$$;
revoke execute on function public.job_install_cash(uuid) from public, anon;
grant execute on function public.job_install_cash(uuid) to authenticated;

-- The yellow "Cash to remit" card on the Jobs screen: only the ones without a photo yet.
create or replace function public.my_install_cash_to_remit()
returns table (job_id uuid, customer_name text, amount numeric, collected_at timestamptz)
language sql
stable
security definer
set search_path = public
as $$
  select x.job_id, x.customer_name, x.amount, x.created_at
  from public.install_cash_rows(auth.uid()) x
  where x.remit_proof_path is null
  order by x.created_at;
$$;
revoke execute on function public.my_install_cash_to_remit() from public, anon;
grant execute on function public.my_install_cash_to_remit() to authenticated;

-- Save the remit photo: the lead technician holding that cash (or, as before, accounting/admin).
create or replace function public.set_remit_proof(p_submission uuid, p_path text)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  sub public.payment_submissions%rowtype;
  v_uid uuid := auth.uid();
  v_install boolean;
begin
  select * into sub from public.payment_submissions where id = p_submission for update;
  if not found then raise exception 'Payment submission not found.'; end if;
  if v_uid is null then raise exception 'You must be signed in.'; end if;
  if lower(coalesce(sub.status, 'pending')) <> 'pending' then
    raise exception 'This payment was already %.', lower(sub.status);
  end if;

  v_install := (sub.service_request_id is not null and sub.billing_id is null)
    or exists (select 1 from public.billing b where b.id = sub.billing_id and b.bill_type = 'Installation Fee');
  if not v_install or lower(coalesce(sub.payment_method, '')) <> 'cash' or sub.collected_by is not null then
    raise exception 'Remit photos are only for cash installation fees paid to the technician.';
  end if;

  if not public.actor_is_payment_staff(v_uid, sub.tenant_id)
     and not exists (select 1 from public.install_cash_rows(v_uid) x where x.submission_id = sub.id) then
    raise exception 'Only the technician who did this installation can add the remit photo, after the job is finished.';
  end if;

  -- Only a photo this user uploaded for this customer.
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
