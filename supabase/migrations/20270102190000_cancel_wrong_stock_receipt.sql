-- PKC 2027-01-02: cancel a stock receipt that was entered by mistake.
-- Removing an item only hides it, so a wrong "stock in" stayed in the money report's
-- "Stock bought". An admin can now cancel the receipt itself: the row stays in the
-- history (marked), its quantity leaves the stock, and it no longer counts as bought.

alter table public.inventory_movements
  add column if not exists voided_at timestamptz,
  add column if not exists voided_by_email text;

-- New rows can never arrive already cancelled.
create or replace function public.inventory_movements_no_void_on_insert()
returns trigger language plpgsql set search_path = public as $$
begin
  NEW.voided_at := null;
  NEW.voided_by_email := null;
  return NEW;
end;
$$;
revoke all on function public.inventory_movements_no_void_on_insert() from public, anon, authenticated;
drop trigger if exists inventory_movements_no_void_trg on public.inventory_movements;
create trigger inventory_movements_no_void_trg before insert on public.inventory_movements
  for each row execute function public.inventory_movements_no_void_on_insert();

create or replace function public.inventory_movements_immutable()
returns trigger language plpgsql set search_path = public as $$
begin
  if tg_op = 'UPDATE' and OLD.client_id is not null and NEW.client_id is null
     and (to_jsonb(NEW) - 'client_id') = (to_jsonb(OLD) - 'client_id') then
    return NEW;
  end if;
  -- Cancelling a wrong receipt: only through admin_void_receipt_as (runs as the owner).
  if tg_op = 'UPDATE' and current_user not in ('authenticated', 'anon', 'service_role')
     and OLD.movement_type = 'stock_in' and OLD.voided_at is null and NEW.voided_at is not null
     and (to_jsonb(NEW) - 'voided_at' - 'voided_by_email') = (to_jsonb(OLD) - 'voided_at' - 'voided_by_email') then
    return NEW;
  end if;
  raise exception 'Inventory movements cannot be changed or deleted. Record an adjustment instead.';
end;
$$;

-- Stock quantity may only change from a movement trigger (inventory_items_guard), so the
-- cancelled quantity leaves the stock here.
create or replace function public.inventory_movements_after_void()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  update public.inventory_items set quantity_on_hand = quantity_on_hand - NEW.quantity_change where id = NEW.item_id;
  return NEW;
end;
$$;
revoke all on function public.inventory_movements_after_void() from public, anon, authenticated;
drop trigger if exists inventory_movements_after_void_trg on public.inventory_movements;
create trigger inventory_movements_after_void_trg after update of voided_at on public.inventory_movements
  for each row when (OLD.voided_at is null and NEW.voided_at is not null)
  execute function public.inventory_movements_after_void();

create or replace function public.admin_void_receipt_as(p_actor uuid, p_movement uuid)
returns text language plpgsql security definer set search_path = public as $$
declare
  m public.inventory_movements%rowtype;
  v_name text;
  v_on_hand numeric;
  v_email text;
begin
  select * into m from public.inventory_movements where id = p_movement;
  if not found then raise exception 'Stock record not found.'; end if;
  if not public.actor_is_tenant_role(p_actor, m.tenant_id, array['admin']) then
    raise exception 'Only an admin can cancel a stock receipt.';
  end if;
  -- Same lock order as recording stock: the item first.
  select name, quantity_on_hand into v_name, v_on_hand from public.inventory_items where id = m.item_id for update;
  select * into m from public.inventory_movements where id = p_movement for update;
  if m.movement_type <> 'stock_in' then raise exception 'Only received stock can be cancelled.'; end if;
  if m.voided_at is not null then raise exception 'This receipt was already cancelled.'; end if;
  if coalesce(cardinality(m.serials), 0) > 0 then
    raise exception 'This receipt has serial numbers, so it cannot be cancelled here.';
  end if;
  if v_on_hand < m.quantity_change then
    raise exception 'Only % left in stock, so a receipt of % cannot be cancelled. Some of it was already used.', v_on_hand, m.quantity_change;
  end if;

  select email into v_email from auth.users where id = p_actor;
  update public.inventory_movements set voided_at = now(), voided_by_email = coalesce(v_email, 'Unknown') where id = m.id;
  insert into public.audit_log (tenant_id, changed_by_email, field_name, old_value, new_value)
  values (m.tenant_id, coalesce(v_email, 'Unknown'), 'stock_receipt_cancelled',
    concat_ws(' ', v_name, '+' || m.quantity_change::text, 'at PHP ' || coalesce(m.unit_cost, 0)::text,
      'received ' || (m.created_at at time zone 'Asia/Manila')::date::text), 'Cancelled');
  return v_name;
end;
$$;
revoke all on function public.admin_void_receipt_as(uuid, uuid) from public, anon, authenticated;
grant execute on function public.admin_void_receipt_as(uuid, uuid) to service_role;

-- Same money report as before; cancelled receipts are not stock bought.
create or replace function public.profit_summary(p_tenant uuid, p_from date, p_to date)
returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  v_collected numeric; v_methods jsonb; v_expenses numeric; v_categories jsonb;
  v_stock numeric; v_used numeric; v_referrals numeric;
begin
  if not public.actor_is_payment_staff(auth.uid(), p_tenant) then
    raise exception 'Only accounting or admin staff can see this.';
  end if;
  if p_from is null or p_to is null or p_to < p_from then raise exception 'Choose a valid date range.'; end if;

  select coalesce(sum(amount_paid), 0),
         coalesce(jsonb_object_agg(method, total) filter (where method is not null), '{}'::jsonb)
    into v_collected, v_methods
  from (
    select coalesce(payment_method, 'Other') as method, sum(amount_paid) as total, sum(amount_paid) as amount_paid
    from public.payments
    where tenant_id = p_tenant and payment_date between p_from and p_to
    group by 1
  ) m;

  select coalesce(sum(total), 0),
         coalesce(jsonb_object_agg(category, total) filter (where category is not null), '{}'::jsonb)
    into v_expenses, v_categories
  from (
    select category, sum(amount) as total from public.expenses
    where tenant_id = p_tenant and voided_at is null and expense_date between p_from and p_to
    group by 1
  ) e;

  -- Stock bought = stock received (stock_in) at its cost (current item cost for old rows).
  select coalesce(sum(m.quantity_change * coalesce(m.unit_cost, i.unit_cost, 0)), 0) into v_stock
  from public.inventory_movements m join public.inventory_items i on i.id = m.item_id
  where m.tenant_id = p_tenant and m.movement_type = 'stock_in' and m.voided_at is null
    and (m.created_at at time zone 'Asia/Manila')::date between p_from and p_to;

  -- For information only (already paid for when bought): materials used on jobs.
  select coalesce(sum(-m.quantity_change * coalesce(m.unit_cost, i.unit_cost, 0)), 0) into v_used
  from public.inventory_movements m join public.inventory_items i on i.id = m.item_id
  where m.tenant_id = p_tenant and m.movement_type in ('installation_use', 'return')
    and (m.repair_id is not null or m.backbone_job_id is not null or m.client_id is not null)
    and (m.created_at at time zone 'Asia/Manila')::date between p_from and p_to;
  v_used := v_used + coalesce((
    select sum(-l.change * coalesce(i.unit_cost, 0))
    from public.truck_stock_log l join public.inventory_items i on i.id = l.item_id
    where l.tenant_id = p_tenant and l.kind = 'use'
      and (l.created_at at time zone 'Asia/Manila')::date between p_from and p_to), 0);

  -- Referral rewards paid out to customers are money going out too.
  select coalesce(sum(w.gross_amount), 0) into v_referrals
  from public.referral_withdrawals w join public.clients c on c.id = w.referrer_client_id
  where c.tenant_id = p_tenant and w.status = 'Paid'
    and (w.processed_at at time zone 'Asia/Manila')::date between p_from and p_to;

  return jsonb_build_object(
    'collected', v_collected, 'by_method', v_methods,
    'expenses', v_expenses, 'by_category', v_categories,
    'stock_bought', v_stock, 'materials_used', v_used,
    'referral_payouts', v_referrals,
    'profit', v_collected - v_expenses - v_stock - v_referrals);
end;
$$;
