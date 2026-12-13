-- PKC 2026-12-13: when Accounting records a payment by hand (GCash / bank screenshot sent in
-- Messenger, cash at the office), they attach the photo, the same as a customer does in the app.
--
-- The photo is uploaded by the staff member's browser into the payment-proofs bucket at
-- <staff uid>/<client id>/recorded-<time>.<ext>, which the existing storage policies already
-- allow (insert: own first folder; read: admin/accounting of that client's business).
-- /api/accounting/record-payment checks the path, fingerprints the image (SHA-256, server
-- only, like payment_submissions.proof_hash) and saves both on the payment it records.

alter table public.payments
  add column if not exists proof_path text,
  add column if not exists proof_hash text;

create index if not exists payments_tenant_proof_hash_idx
  on public.payments (tenant_id, proof_hash)
  where proof_hash is not null;

-- Same rule as payment submissions: the fingerprint is written by the server only.
drop trigger if exists payments_zz_proof_hash_guard on public.payments;
create trigger payments_zz_proof_hash_guard
  before insert or update of proof_hash on public.payments
  for each row execute function public.guard_proof_hash();
