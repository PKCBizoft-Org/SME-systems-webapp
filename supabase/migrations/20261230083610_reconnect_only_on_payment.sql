-- Two fixes to the terminated-line recovery, agreed with Paul 2026-12-30.
-- 1. A terminated line comes back on only when a payment is recorded. The check also ran whenever a bill
--    was added or changed status, so cancelling or waiving the overdue bill switched the line back on
--    with nothing paid. Staff can still reactivate an account by hand.
-- 2. The "no router command was queued" alert compared the command's time (start of the transaction) with
--    the start of the statement, which is later, so it could fire although the command was queued.
do $mig$
declare v_def text; v_old text := 'v_started timestamptz := statement_timestamp();';
begin
  select pg_get_functiondef('public.restore_terminated_if_paid(uuid)'::regprocedure) into v_def;
  if position(v_old in v_def) = 0 then raise exception 'restore_terminated_if_paid is not the expected version'; end if;
  execute replace(v_def, v_old, 'v_started timestamptz := now(); -- device_commands.created_at is the transaction time too');
end $mig$;

drop trigger if exists billing_restore_terminated on public.billing;

drop trigger if exists payments_restore_terminated on public.payments;
create trigger payments_restore_terminated
  after insert on public.payments
  for each row when (new.amount_paid > 0)
  execute function public.restore_terminated_on_payment();
