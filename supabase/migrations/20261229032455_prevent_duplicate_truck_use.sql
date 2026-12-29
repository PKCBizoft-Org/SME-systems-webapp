-- A completed customer job submits one aggregated truck-use line per item.
-- Older app retries and overlapping submissions could debit that line repeatedly.
-- Keep correction metadata on the ledger without changing its existing rows.
alter table public.truck_stock_log
  add column if not exists reverses_log_id uuid unique
    references public.truck_stock_log(id),
  add column if not exists note text;

create or replace function public.use_truck_stock(
  p_item uuid, p_qty numeric, p_client uuid, p_repair uuid default null
)
returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  v_uid uuid := auth.uid();
  v_row public.truck_stock%rowtype;
  v_client_tenant uuid;
  v_new numeric;
begin
  if v_uid is null then
    raise exception 'You must be signed in.';
  end if;
  if p_qty is null or p_qty <= 0 or p_qty > 1000 then
    raise exception 'Enter a quantity above 0.';
  end if;
  if p_repair is null then
    raise exception 'Choose the job this truck material was used for.';
  end if;

  -- This lock serializes two attempts for the same technician and item.
  select * into v_row from public.truck_stock
  where user_id = v_uid and item_id = p_item for update;
  if not found then
    raise exception 'That item is not on your truck.';
  end if;

  select tenant_id into v_client_tenant from public.clients where id = p_client;
  if v_client_tenant is distinct from v_row.tenant_id then
    raise exception 'Choose the customer this was used for.';
  end if;
  if not exists (
    select 1 from public.repair_records r
    where r.id = p_repair and r.client_id = p_client
      and r.technician_user_id = v_uid
  ) then
    raise exception 'Choose the assigned job this material was used for.';
  end if;

  if exists (
    select 1 from public.truck_stock_log l
    where l.tenant_id = v_row.tenant_id and l.user_id = v_uid
      and l.item_id = p_item and l.repair_id = p_repair and l.kind = 'use'
  ) then
    if not exists (
      select 1 from public.truck_stock_log l
      where l.tenant_id = v_row.tenant_id and l.user_id = v_uid
        and l.item_id = p_item and l.repair_id = p_repair
        and l.kind = 'use' and l.change = -p_qty
    ) then
      raise exception 'Truck use was already recorded with a different quantity for this job and item.';
    end if;
    return jsonb_build_object('quantity', v_row.quantity,
                              'min_quantity', v_row.min_quantity,
                              'low', v_row.quantity <= v_row.min_quantity,
                              'already_recorded', true);
  end if;
  if p_qty > v_row.quantity then
    raise exception 'You only have % of this on your truck.', v_row.quantity;
  end if;

  update public.truck_stock set quantity = quantity - p_qty, updated_at = now()
  where user_id = v_uid and item_id = p_item
  returning quantity into v_new;

  insert into public.truck_stock_log
    (tenant_id, user_id, item_id, change, kind, client_id, repair_id, created_by)
  values (v_row.tenant_id, v_uid, p_item, -p_qty, 'use', p_client, p_repair, v_uid);

  return jsonb_build_object('quantity', v_new, 'min_quantity', v_row.min_quantity,
                            'low', v_new <= v_row.min_quantity);
end;
$function$;

