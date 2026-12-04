-- PKC 2026-12-04: terminate automatically 10 days (was 30) after disconnection if still unpaid.
-- Patches only the day count inside the live functions; the rest of each function is unchanged.
do $mig$
declare v_def text;
begin
  v_def := pg_get_functiondef('public.run_billing_automation'::regproc);
  if position('c_terminate_days constant integer := 30' in v_def) = 0 then
    raise exception 'run_billing_automation: expected 30-day constant not found';
  end if;
  v_def := replace(v_def, 'c_terminate_days constant integer := 30', 'c_terminate_days constant integer := 10');
  v_def := replace(v_def, 'still unpaid 30 days after disconnection', 'still unpaid 10 days after disconnection');
  execute v_def;

  v_def := pg_get_functiondef('public.add_manual_bill_as'::regproc);
  if position('v_due + 5 + 30' in v_def) = 0 then
    raise exception 'add_manual_bill_as: expected 30-day offset not found';
  end if;
  execute replace(v_def, 'v_due + 5 + 30', 'v_due + 5 + 10');
end
$mig$;

-- Open bills keep their disconnection date; move their termination date to 10 days after it.
update public.billing b
set terminate_date = coalesce(b.disconnect_date, b.due_date + 5) + 10
where b.terminate_date is not null
  and b.terminate_date > public.today_ph()
  and coalesce(b.disconnect_date, b.due_date + 5) + 10 < b.terminate_date;
