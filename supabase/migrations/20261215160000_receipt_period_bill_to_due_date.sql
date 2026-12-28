-- PKC 2026-12-15: a bill's period is shown as bill date – due date everywhere.
-- Display only: billing_period_start/end stay as stored (nightly billing uses them to avoid double bills).
do $$
declare d text;
begin
  d := pg_get_functiondef('public.get_receipt'::regproc);
  if position('select b.bill_id, b.billing_period_start, b.billing_period_end' in d) = 0 then
    raise exception 'get_receipt changed; update this migration';
  end if;
  d := replace(d, 'select b.bill_id, b.billing_period_start, b.billing_period_end',
                  'select b.bill_id, coalesce(b.bill_date, b.billing_period_start), coalesce(b.due_date, b.billing_period_end)');
  execute d;
end $$;
