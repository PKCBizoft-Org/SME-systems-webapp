-- Finishing a job: a technician can add materials straight from the store that
-- Inventory did not release for the job beforehand. They record an
-- 'installation_use' movement on their own open job (already allowed by
-- inventory_movements_tech_insert + the before-insert checks: own job, not closed,
-- enough stock), which deducts quantity_on_hand. This function lets them see the
-- store list (they cannot read inventory_items directly). Movements they add carry
-- the note "Added by technician when finishing the job" so Inventory can see them.

create or replace function public.tech_store_items(p_search text default null)
returns table (id uuid, name text, unit text, category text, quantity_on_hand numeric)
language sql
stable
security definer
set search_path = public
as $$
  select i.id, i.name, i.unit, i.category, i.quantity_on_hand
  from public.inventory_items i
  join public.tenant_users tu on tu.tenant_id = i.tenant_id and tu.user_id = auth.uid() and tu.role = 'technician'
  where i.is_active
    and i.quantity_on_hand > 0
    and (p_search is null or i.name ilike '%' || p_search || '%' or i.sku ilike '%' || p_search || '%' or i.category ilike '%' || p_search || '%')
  order by i.category nulls last, i.name
  limit 200;
$$;
revoke execute on function public.tech_store_items(text) from public, anon;
grant execute on function public.tech_store_items(text) to authenticated;
