-- PKC 2026-12-19: collector cash is remitted PER BILL with a photo, like the
-- technician's cash installation fee -- not as one big batch remittance.
--
-- Before: the collector tapped one "Remit all" button (collector_remit) that
-- swept every unremitted payment into a collector_remittances batch, and
-- accounting could only verify a collected payment once it had a batch
-- remittance_id.
--
-- Now: the collector presses Remit on each collected bill, takes a photo of the
-- cash, and that single payment gets a remit photo (set_remit_proof). Accounting
-- sees the photo and verifies that one bill. The batch path still verifies
-- (backward compatible), so any cash already batch-remitted is unaffected.
--
-- Three changes:
--   1. my_collections -> also returns client_id, remit_at, remit_proof_path so
--      the app can show per-bill remit state and build the upload path.
--   2. set_remit_proof -> also accepts a collector attaching the remit photo to
--      cash they themselves collected (previously technician install cash only).
--   3. guard_collected_verify -> a collected payment may be verified once it has
--      EITHER a per-bill remit photo (remit_at) OR a legacy batch remittance_id.

-- ------------------------------------------------------------------ 1. my_collections
-- Return type changes (new columns), so drop first; grants are re-applied after.
drop function if exists public.my_collections(integer);

create or replace function public.my_collections(p_days integer default 7)
returns table (
  id uuid,
  created_at timestamptz,
  customer_name text,
  bill_id text,
  amount numeric,
  paid_by text,
  status text,
  reject_reason text,
  receipt_number text,
  client_id uuid,
  remit_at timestamptz,
  remit_proof_path text
)
language sql
stable
security definer
set search_path to 'public'
as $fn$
  select s.id, s.created_at, c.customer_name, b.bill_id, s.amount_claimed, s.paid_by, s.status,
         coalesce(s.reject_note, s.reject_reason), p.receipt_number,
         s.client_id, s.remit_at, s.remit_proof_path
  from public.payment_submissions s
  left join public.clients c on c.id = s.client_id
  left join public.billing b on b.id = s.billing_id
  left join public.payments p on p.id = s.payment_id
  where s.collected_by = auth.uid()
    and s.created_at >= now() - make_interval(days => greatest(1, least(coalesce(p_days, 7), 60)))
  order by s.created_at desc;
$fn$;
revoke execute on function public.my_collections(integer) from public, anon;
grant execute on function public.my_collections(integer) to authenticated;

-- ------------------------------------------------------------------ 2. set_remit_proof
-- Accept both kinds of cash remit photo:
--   (a) a technician's cash INSTALLATION FEE (collected_by is null, install bill)
--   (b) a collector's COLLECTED CASH bill (collected_by = this collector)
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
  v_is_install_cash boolean;
  v_is_collector_cash boolean;
begin
  select * into sub from public.payment_submissions where id = p_submission for update;
  if not found then raise exception 'Payment submission not found.'; end if;
  if v_uid is null then raise exception 'You must be signed in.'; end if;
  if lower(coalesce(sub.status, 'pending')) <> 'pending' then
    raise exception 'This payment was already %.', lower(sub.status);
  end if;

  v_install := (sub.service_request_id is not null and sub.billing_id is null)
    or exists (select 1 from public.billing b where b.id = sub.billing_id and b.bill_type = 'Installation Fee');

  v_is_install_cash := v_install
    and lower(coalesce(sub.payment_method, '')) = 'cash'
    and sub.collected_by is null;
  v_is_collector_cash := lower(coalesce(sub.payment_method, '')) = 'cash'
    and sub.collected_by is not null;

  if not v_is_install_cash and not v_is_collector_cash then
    raise exception 'Remit photos are only for cash payments (an installation fee, or cash a collector took).';
  end if;

  if v_is_install_cash then
    -- payment staff, or the technician whose install this is
    if not public.actor_is_payment_staff(v_uid, sub.tenant_id)
       and not exists (select 1 from public.install_cash_rows(v_uid) x where x.submission_id = sub.id) then
      raise exception 'Only the technician who did this installation can add the remit photo, after the job is finished.';
    end if;
  else
    -- payment staff, or the collector who took this cash
    if not public.actor_is_payment_staff(v_uid, sub.tenant_id)
       and sub.collected_by is distinct from v_uid then
      raise exception 'Only the collector who took this cash can add its remit photo.';
    end if;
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

-- ------------------------------------------------------------------ 3. guard_collected_verify
-- A collected payment may be verified once accounting has approved it AND the
-- cash has been remitted -- by a per-bill remit photo (remit_at) OR, for cash
-- that was already handed in the old way, a batch remittance_id.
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
    if NEW.remittance_id is null and NEW.remit_at is null then
      raise exception 'Waiting for the collector to remit this cash. Verify it after the collector hands it in (Remit in the app with a photo).';
    end if;
  end if;
  return NEW;
end;
$fn$;
