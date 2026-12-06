-- Security review of 20261206180000:
-- * kit items are protected too, so a kit cannot be emptied first and then deleted
-- * wrong admin passwords are counted atomically (no lost counts under parallel tries)

do $$
begin
  if to_regclass('public.inventory_kit_items') is not null then
    drop trigger if exists zz_block_browser_delete on public.inventory_kit_items;
    create trigger zz_block_browser_delete before delete on public.inventory_kit_items
      for each row execute function public.block_browser_delete();
  end if;
end $$;

-- One wrong secondary password: count it in one statement (the row lock serialises
-- parallel tries); the 5th locks the password for 15 minutes.
create or replace function public.staff_password_failed(p_user uuid)
returns jsonb language plpgsql security definer set search_path to 'public' as $$
declare n integer;
begin
  update public.staff_security
     set failed_attempts = coalesce(failed_attempts, 0) + 1
   where user_id = p_user
  returning failed_attempts into n;
  if n is null then
    return jsonb_build_object('attempts', 0, 'locked', false);
  end if;
  if n >= 5 then
    update public.staff_security
       set failed_attempts = 0, locked_until = now() + interval '15 minutes'
     where user_id = p_user;
    return jsonb_build_object('attempts', n, 'locked', true);
  end if;
  return jsonb_build_object('attempts', n, 'locked', false);
end;
$$;
revoke execute on function public.staff_password_failed(uuid) from public, anon, authenticated;
grant execute on function public.staff_password_failed(uuid) to service_role;
