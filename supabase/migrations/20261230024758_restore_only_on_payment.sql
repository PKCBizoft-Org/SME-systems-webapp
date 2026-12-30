-- PKC 2026-12-30: a terminated line comes back on only when a payment is recorded.
-- The check also ran whenever a bill was added or changed status, so cancelling or waiving the overdue
-- bill (or adding a bill that is not due yet) switched the line back on with nothing paid.
-- Staff can still reactivate an account by hand.
drop trigger if exists billing_restore_terminated on public.billing;

drop trigger if exists payments_restore_terminated on public.payments;
create trigger payments_restore_terminated
  after insert on public.payments
  for each row when (new.amount_paid > 0)
  execute function public.restore_terminated_on_payment();
