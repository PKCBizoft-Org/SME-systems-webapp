-- Edits on the customer page never reached the Activity history (found 2026-12-24). The page tried
-- to write the history row itself, but the database only lets its own functions write history, so
-- every one of those rows was refused without a word to anyone. The trigger that already records
-- status changes now records the other customer details too.
--
-- Details are recorded only when a signed-in person changes them: the functions and server routes
-- that work without a signed-in person write their own history rows.
create or replace function public.log_client_changes()
returns trigger language plpgsql security definer set search_path to 'public' as $$
declare
  user_email text;
  v_field text;
  v_old text;
  v_new text;
begin
  select email into user_email from auth.users where id = auth.uid();

  for v_field, v_old, v_new in
    select o.key, o.value, n.value
    from jsonb_each_text(to_jsonb(old)) o
    join jsonb_each_text(to_jsonb(new)) n on n.key = o.key
    where o.value is distinct from n.value
      and (o.key in ('installation_status', 'account_status')
           or (user_email is not null
               and o.key in ('account_id', 'customer_name', 'mobile_number', 'email', 'area', 'address',
                             'install_date', 'plan_name', 'pppoe_name', 'technicians', 'map_location')))
    order by o.key desc
  loop
    insert into public.audit_log (tenant_id, client_id, changed_by_email, field_name, old_value, new_value)
    values (new.tenant_id, new.id, coalesce(user_email, 'Unknown'), v_field, v_old, v_new);
  end loop;

  -- The map pin is one thing to a person, so it is one row.
  if user_email is not null
     and (old.latitude is distinct from new.latitude or old.longitude is distinct from new.longitude) then
    insert into public.audit_log (tenant_id, client_id, changed_by_email, field_name, old_value, new_value)
    values (new.tenant_id, new.id, user_email, 'latitude / longitude',
            coalesce(old.latitude::text, '—') || ', ' || coalesce(old.longitude::text, '—'),
            coalesce(new.latitude::text, '—') || ', ' || coalesce(new.longitude::text, '—'));
  end if;

  return new;
end;
$$;
