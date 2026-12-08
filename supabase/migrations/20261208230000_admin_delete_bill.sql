-- Delete a wrong bill (PKC 2026-12-08), behind the admin password like every other delete:
-- the web app calls /api/admin/delete (kind 'bill'), which checks the admin's password and
-- then runs this as the service role. Browsers cannot delete bills (billing has no delete policy).
--
-- Only a bill nobody has paid or sent a payment for can be deleted: payments and payment
-- submissions keep pointing at their bill (receipts, the duplicate-receipt guard). For those,
-- use Waive instead.

create or replace function public.admin_delete_bill_as(p_actor uuid, p_bill uuid)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  b public.billing%rowtype;
  v_email text;
  v_payments integer;
  v_subs integer;
begin
  select * into b from public.billing where id = p_bill for update;
  if not found then
    raise exception 'Bill not found.';
  end if;
  if not public.actor_is_tenant_role(p_actor, b.tenant_id, array['admin']) then
    raise exception 'Only an admin can delete a bill.';
  end if;

  select count(*) into v_payments from public.payments where billing_id = b.id;
  select count(*) into v_subs from public.payment_submissions where billing_id = b.id;
  if v_payments > 0 or v_subs > 0 then
    raise exception 'Bill % already has % payment record(s), so it cannot be deleted. Use Waive instead.',
      b.bill_id, v_payments + v_subs;
  end if;

  delete from public.billing where id = b.id;

  select email into v_email from auth.users where id = p_actor;
  insert into public.audit_log (tenant_id, client_id, changed_by_email, field_name, old_value, new_value)
  values (
    b.tenant_id, b.client_id, coalesce(v_email, 'Unknown'), 'bill_deleted',
    concat_ws(' ', b.bill_id, coalesce(b.bill_type, 'Monthly'),
      'PHP ' || coalesce(b.final_amount, b.amount_due, 0)::text,
      case when b.billing_period_start is not null
           then '(' || b.billing_period_start::text || ' to ' || coalesce(b.billing_period_end::text, '?') || ')' end,
      'due ' || coalesce(b.due_date::text, '-'),
      b.status),
    'Deleted'
  );

  -- The deleted bill may have been the reason for a disconnection flag.
  perform public.refresh_disconnection_flag(b.client_id);

  return b.bill_id;
end;
$$;
revoke execute on function public.admin_delete_bill_as(uuid, uuid) from public, anon, authenticated;
grant execute on function public.admin_delete_bill_as(uuid, uuid) to service_role;
