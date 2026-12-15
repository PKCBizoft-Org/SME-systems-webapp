-- PKC 2026-12-15: customers can also pay with Maya, GoTyme and BPI (InstaPay QR, like GCash).
-- Allowed everywhere GCash / Bank Transfer / Cash is: the submissions table and the payment functions.

alter table public.payment_submissions drop constraint if exists payment_submissions_payment_method_check;
alter table public.payment_submissions add constraint payment_submissions_payment_method_check
  check (payment_method = any (array['GCash', 'Maya', 'GoTyme', 'BPI', 'Bank Transfer', 'Cash']));

-- Same functions, only the allow-list widened (rewritten from their live definitions).
do $$
declare
  f text;
  def text;
  fixed text;
begin
  foreach f in array array['submit_bill_payment', 'submit_bills_payment', 'submit_plan_purchase_v2',
                           'plan_application_to_submission', 'record_payment_as'] loop
    for def in
      select pg_get_functiondef(p.oid) from pg_proc p
      where p.pronamespace = 'public'::regnamespace and p.proname = f
    loop
      fixed := replace(def, '(''GCash'', ''Bank Transfer'', ''Cash'')', '(''GCash'', ''Maya'', ''GoTyme'', ''BPI'', ''Bank Transfer'', ''Cash'')');
      fixed := replace(fixed, '(''Cash'', ''GCash'', ''Bank Transfer'')', '(''Cash'', ''GCash'', ''Maya'', ''GoTyme'', ''BPI'', ''Bank Transfer'')');
      if fixed = def then
        raise exception 'payment method list not found in %', f;
      end if;
      execute fixed;
    end loop;
  end loop;
end;
$$;
