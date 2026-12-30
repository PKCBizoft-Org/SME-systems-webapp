-- Puts the terminated-line recovery back exactly as it was after 20261230012739 (PR #56).
-- Undoes 20261230024343 and 20261230024758.
do $mig$
declare v_def text; v_new text := 'v_started timestamptz := now(); -- device_commands.created_at is the transaction time too';
begin
  select pg_get_functiondef('public.restore_terminated_if_paid(uuid)'::regprocedure) into v_def;
  if position(v_new in v_def) = 0 then raise exception 'restore_terminated_if_paid is not the expected version'; end if;
  execute replace(v_def, v_new, 'v_started timestamptz := statement_timestamp();');
end $mig$;

drop trigger if exists payments_restore_terminated on public.payments;
create trigger payments_restore_terminated
  after insert on public.payments
  for each row execute function public.restore_terminated_on_payment();

drop trigger if exists billing_restore_terminated on public.billing;
create trigger billing_restore_terminated
  after insert or update of status on public.billing
  for each row execute function public.restore_terminated_on_payment();
