-- collector_remit only takes payments of the collector's own business (defence in
-- depth: tenant_users has one row per user, so a collector belongs to one business).

create or replace function public.collector_remit()
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_tenant uuid;
  v_id uuid;
  v_count integer;
  v_amount numeric;
begin
  if v_uid is null then raise exception 'You must be signed in.'; end if;
  select tu.tenant_id into v_tenant from public.tenant_users tu where tu.user_id = v_uid;
  if v_tenant is null or not public.actor_is_collector(v_uid, v_tenant) then
    raise exception 'Only collectors can remit cash.';
  end if;

  -- Lock this collector's open payments so two taps never remit the same cash twice.
  perform 1 from public.payment_submissions s
  where s.collected_by = v_uid and s.tenant_id = v_tenant and s.remittance_id is null and coalesce(s.status, '') <> 'Rejected'
  for update;

  select count(*), coalesce(sum(s.amount_claimed), 0) into v_count, v_amount
  from public.payment_submissions s
  where s.collected_by = v_uid and s.tenant_id = v_tenant and s.remittance_id is null and coalesce(s.status, '') <> 'Rejected';
  if v_count = 0 or v_amount <= 0 then
    raise exception 'You have no cash to remit.';
  end if;

  insert into public.collector_remittances (tenant_id, collector_id, amount, payments)
  values (v_tenant, v_uid, v_amount, v_count)
  returning id into v_id;

  update public.payment_submissions s set remittance_id = v_id
  where s.collected_by = v_uid and s.tenant_id = v_tenant and s.remittance_id is null and coalesce(s.status, '') <> 'Rejected';

  return jsonb_build_object('id', v_id, 'amount', v_amount, 'payments', v_count);
end;
$$;
