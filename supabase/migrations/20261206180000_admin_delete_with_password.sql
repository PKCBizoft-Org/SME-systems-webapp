-- Every delete needs the admin's password (PKC 2026-12-06).
-- Deleting and removing now go through the web server (/api/admin/delete), which checks
-- the admin's secondary password and then calls these functions as the service role.
-- The browser can no longer delete these records directly.

-- 1. Removed customers: hidden from lists, billing stopped, history kept, restorable.
alter table public.clients add column if not exists removed_at timestamptz;
alter table public.clients add column if not exists removed_by text;
create index if not exists clients_removed_idx on public.clients (tenant_id) where removed_at is not null;

-- 2. Direct deletes from the browser (signed-in users, or anyone not signed in) are refused.
-- The server (service role) and database functions (owner) are not affected, and neither
-- are cascades from a delete they make.
create or replace function public.block_browser_delete()
returns trigger language plpgsql set search_path to 'public' as $$
begin
  if current_user in ('authenticated', 'anon') then
    raise exception 'Deleting needs the admin password. Use the Delete button.';
  end if;
  return OLD;
end;
$$;

-- Kits: an empty kit (the page cleans up a kit whose items failed to save) may still go.
create or replace function public.block_browser_kit_delete()
returns trigger language plpgsql set search_path to 'public' as $$
begin
  if current_user in ('authenticated', 'anon')
     and exists (select 1 from public.inventory_kit_items where kit_id = OLD.id) then
    raise exception 'Deleting needs the admin password. Use the Delete button.';
  end if;
  return OLD;
end;
$$;

do $$
declare t text;
begin
  foreach t in array array['clients', 'client_site_photos', 'repair_records', 'messenger_bot_phrases', 'service_areas'] loop
    if to_regclass('public.' || t) is not null then
      execute format('drop trigger if exists zz_block_browser_delete on public.%I', t);
      execute format('create trigger zz_block_browser_delete before delete on public.%I for each row execute function public.block_browser_delete()', t);
    end if;
  end loop;
  if to_regclass('public.inventory_kits') is not null then
    drop trigger if exists zz_block_browser_delete on public.inventory_kits;
    create trigger zz_block_browser_delete before delete on public.inventory_kits
      for each row execute function public.block_browser_kit_delete();
  end if;
end $$;

-- Removing a stock item also needs the password now; restoring it stays a plain admin action.
create or replace function public.inventory_items_archive_guard()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if NEW.is_active is distinct from OLD.is_active and auth.uid() is not null and not exists (
    select 1 from public.tenant_users tu
    where tu.user_id = auth.uid() and tu.tenant_id = OLD.tenant_id and tu.role = 'admin'
  ) then
    raise exception 'Only an admin can remove or restore an item.';
  end if;
  if OLD.is_active and not NEW.is_active and current_user in ('authenticated', 'anon') then
    raise exception 'Removing an item needs the admin password. Use the Remove button.';
  end if;
  return NEW;
end;
$$;

-- 3. Remove a customer. A record with no money history (bills, payments, receipts,
-- referral rewards) is deleted for good; anything else is marked removed so its history stays.
-- Returns 'deleted' or 'removed'. Called only by the server after the password check.
create or replace function public.admin_remove_client_as(p_actor uuid, p_client uuid)
returns text language plpgsql security definer set search_path to 'public' as $$
declare
  c public.clients%rowtype;
  v_email text;
  v_label text;
begin
  select * into c from public.clients where id = p_client for update;
  if not found then raise exception 'Customer not found.'; end if;
  if not public.actor_is_tenant_role(p_actor, c.tenant_id, array['admin']) then
    raise exception 'Only an admin can remove a customer.';
  end if;
  if exists (select 1 from public.clients where account_holder_id = c.id and removed_at is null) then
    raise exception 'This customer has other lines under it. Unlink or remove those lines first.';
  end if;
  select email into v_email from auth.users where id = p_actor;
  v_label := coalesce(c.account_id, '') || ' ' || coalesce(c.customer_name, '');

  if not exists (select 1 from public.billing where client_id = c.id)
     and not exists (select 1 from public.payments where client_id = c.id)
     and not exists (select 1 from public.payment_submissions where client_id = c.id)
     and not exists (select 1 from public.referral_rewards where referrer_client_id = c.id)
     and not exists (select 1 from public.referral_withdrawals where referrer_client_id = c.id) then
    -- Its change history is kept, no longer linked to the deleted record.
    update public.audit_log set client_id = null where client_id = c.id;
    delete from public.clients where id = c.id;
    insert into public.audit_log (tenant_id, client_id, changed_by_email, field_name, old_value, new_value)
    values (c.tenant_id, null, coalesce(v_email, 'Unknown'), 'customer_deleted', btrim(v_label), 'Deleted (no bills or payments)');
    return 'deleted';
  end if;

  perform set_config('app.bypass_client_guard', 'on', true);
  update public.clients
     set removed_at = now(), removed_by = coalesce(v_email, 'Unknown'),
         installation_status = 'Terminated', account_status = 'Inactive'
   where id = c.id;
  perform set_config('app.bypass_client_guard', 'off', true);
  insert into public.audit_log (tenant_id, client_id, changed_by_email, field_name, old_value, new_value)
  values (c.tenant_id, c.id, coalesce(v_email, 'Unknown'), 'customer_removed',
          coalesce(c.installation_status, '') || ' / ' || coalesce(c.account_status, ''), 'Removed (history kept)');
  return 'removed';
end;
$$;

-- Bring a removed customer back. Status stays Terminated / Inactive: staff set the real one.
create or replace function public.admin_restore_client_as(p_actor uuid, p_client uuid)
returns void language plpgsql security definer set search_path to 'public' as $$
declare
  c public.clients%rowtype;
  v_email text;
begin
  select * into c from public.clients where id = p_client for update;
  if not found or c.removed_at is null then raise exception 'Customer not found.'; end if;
  if not public.actor_is_tenant_role(p_actor, c.tenant_id, array['admin']) then
    raise exception 'Only an admin can restore a customer.';
  end if;
  select email into v_email from auth.users where id = p_actor;
  perform set_config('app.bypass_client_guard', 'on', true);
  update public.clients set removed_at = null, removed_by = null where id = c.id;
  perform set_config('app.bypass_client_guard', 'off', true);
  insert into public.audit_log (tenant_id, client_id, changed_by_email, field_name, old_value, new_value)
  values (c.tenant_id, c.id, coalesce(v_email, 'Unknown'), 'customer_restored', 'Removed', 'Restored');
end;
$$;

revoke execute on function public.admin_remove_client_as(uuid, uuid), public.admin_restore_client_as(uuid, uuid)
  from public, anon, authenticated;
grant execute on function public.admin_remove_client_as(uuid, uuid), public.admin_restore_client_as(uuid, uuid)
  to service_role;
revoke execute on function public.block_browser_delete(), public.block_browser_kit_delete() from public, anon, authenticated;
