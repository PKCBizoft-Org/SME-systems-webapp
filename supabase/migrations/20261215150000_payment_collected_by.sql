-- PKC 2026-12-15: when the admin records a payment the collector took, the admin picks that collector.
-- A label only: the payment counts as paid now (the cash is with the office), and the collector's name
-- shows on the payment. Written by the server (/api/accounting/record-payment) after record_payment_as.
alter table public.payments
  add column if not exists collected_by uuid references auth.users(id) on delete set null,
  add column if not exists collector_name text;
