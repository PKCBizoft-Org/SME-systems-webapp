-- Plan features are enforced on the server. The PostgREST pre-request hook (business_lock_pre_request,
-- already set on the authenticator role for the business lock) now also refuses any table or RPC that
-- belongs to a feature the caller's business does not have. Unmapped routes are core (allowed).
-- Platform admins and anonymous requests are never feature-gated. The lock check runs first.

create table if not exists public.feature_routes (
  route text primary key,          -- PostgREST path: '/<table>' or '/rpc/<function>'
  feature text not null check (feature = any (public.feature_catalog()))
);
alter table public.feature_routes enable row level security;
drop policy if exists feature_routes_read on public.feature_routes;
create policy feature_routes_read on public.feature_routes for select to authenticated using (true);

insert into public.feature_routes (route, feature)
select r, f from (values
  -- inventory. Core, not here: job materials used/returned, and the movements + serials tables the
  -- technician app writes while finishing a job (offline job queue, modem serial card).
  ('inventory', array['/inventory_audit_lines', '/inventory_audits', '/inventory_catalog', '/inventory_items',
     '/inventory_kit_items', '/inventory_kits', '/truck_stock',
     '/truck_stock_log', '/rpc/inventory_catalog_rows', '/rpc/inventory_clean_serials', '/rpc/inventory_return_damaged',
     '/rpc/load_truck_stock', '/rpc/unload_truck_stock', '/rpc/use_truck_stock', '/rpc/my_truck_stock',
     '/rpc/truck_overview', '/rpc/tech_store_items', '/rpc/job_materials_report', '/rpc/audit_start',
     '/rpc/audit_count', '/rpc/audit_advance', '/rpc/audit_detail', '/rpc/audit_list', '/rpc/audit_set_reason']),
  ('collectors', array['/collection_visits', '/collector_remittances', '/rpc/collector_log_visit',
     '/rpc/collector_open_bills', '/rpc/collector_remit', '/rpc/collector_submit_cash', '/rpc/my_collections',
     '/rpc/my_unremitted']),
  ('attendance', array['/attendance_logs', '/attendance_qr', '/rpc/attendance_punch', '/rpc/my_attendance']),
  ('sms', array['/sms_sent']),
  ('tracking', array['/tech_locations', '/technician_locations', '/rpc/mission_control_map',
     '/rpc/mission_control_technicians', '/rpc/update_tech_location', '/rpc/my_technician_location',
     '/rpc/technician_performance']),
  ('referrals', array['/referrals', '/referral_rewards', '/referral_withdrawals', '/staff_referral_codes',
     '/staff_referral_rewards', '/rpc/admin_referrer_info', '/rpc/admin_set_referrer',
     '/rpc/cancel_my_referral_withdrawal', '/rpc/generate_client_referral_code', '/rpc/get_my_referral_stats',
     '/rpc/my_referral_notices', '/rpc/my_referred_customers', '/rpc/my_referrer', '/rpc/my_staff_referral',
     '/rpc/request_referral_withdrawal', '/rpc/set_my_referrer']),
  ('money', array['/cash_movements', '/expenses', '/rpc/add_expense', '/rpc/cash_on_hand',
     '/rpc/expense_proof_access', '/rpc/profit_summary', '/rpc/record_cash_movement', '/rpc/void_expense']),
  ('router', array['/gateway_accounts', '/network_devices', '/device_commands', '/plan_profile_map', '/router_drift',
     '/router_secrets', '/router_sessions', '/rpc/gateway_claim_commands', '/rpc/gateway_finish_command',
     '/rpc/gateway_my_devices', '/rpc/gateway_report_device', '/rpc/gateway_sync_device']),
  ('messenger', array['/messenger_bot_phrases', '/messenger_leads', '/messenger_link_requests', '/messenger_messages',
     '/messenger_number_requests', '/messenger_threads']),
  ('expansion', array['/rpc/expansion_planner'])
) v(f, routes), unnest(v.routes) r
on conflict (route) do update set feature = excluded.feature;

-- The business the caller belongs to: staff, else customer, else a router gateway account.
create or replace function public.caller_tenant() returns uuid
language plpgsql stable security definer set search_path = public as $$
declare
  v uuid;
begin
  if auth.uid() is null then return null; end if;
  select tu.tenant_id into v from public.tenant_users tu where tu.user_id = auth.uid() order by tu.tenant_id limit 1;
  if v is not null then return v; end if;
  select c.tenant_id into v from public.clients c where c.user_id = auth.uid() and c.tenant_id is not null limit 1;
  if v is not null then return v; end if;
  begin
    execute 'select tenant_id from public.gateway_accounts where user_id = $1' into v using auth.uid();
  exception when undefined_table then v := null;
  end;
  return v;
end;
$$;
revoke execute on function public.caller_tenant() from public, anon;
grant execute on function public.caller_tenant() to authenticated, service_role;

-- PostgREST runs this before every API request (same name as before, so the hook setting is unchanged).
create or replace function public.business_lock_pre_request() returns void
language plpgsql stable security definer set search_path = public as $$
declare
  v_path text := coalesce(current_setting('request.path', true), '');
  v_feature text;
  v_tenant uuid;
begin
  if v_path in ('/rpc/my_business_lock', '/rpc/my_business') then
    return;
  end if;
  if public.staff_locked_tenant() is not null then
    raise exception 'business_locked' using errcode = 'P0001', hint = 'pay_bizoft';
  end if;

  select fr.feature into v_feature from public.feature_routes fr where fr.route = v_path;
  if v_feature is null or auth.uid() is null or public.user_is_global_admin() then
    return;
  end if;
  v_tenant := public.caller_tenant();
  if v_tenant is not null and not public.tenant_has_feature(v_tenant, v_feature) then
    raise exception 'feature_not_in_plan' using errcode = 'P0001', hint = v_feature;
  end if;
end;
$$;
grant execute on function public.business_lock_pre_request() to anon, authenticated, service_role;

-- Referral rewards: nothing is earned while the business's plan has no referrals.
-- The existing body becomes award_referral_core; award_referral checks the feature first, so every
-- caller (triggers, multi-line follow-ups) is covered without copying the body.
do $$
begin
  if to_regprocedure('public.award_referral_core(uuid)') is null
     and to_regprocedure('public.award_referral(uuid)') is not null then
    alter function public.award_referral(uuid) rename to award_referral_core;
  end if;
end;
$$;

create or replace function public.award_referral(p_client_id uuid) returns void
language plpgsql security definer set search_path = public as $$
declare
  v_tenant uuid;
begin
  select tenant_id into v_tenant from public.clients where id = p_client_id;
  if v_tenant is not null and not public.tenant_has_feature(v_tenant, 'referrals') then
    return;
  end if;
  perform public.award_referral_core(p_client_id);
end;
$$;
revoke execute on function public.award_referral(uuid) from public, anon, authenticated;

-- Low-stock push: same as live (20261029140000) plus "skip when the plan has no inventory".
create or replace function public.notify_low_stock() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  v_admin uuid;
  v_title text;
  v_body text;
begin
  if not public.tenant_has_feature(NEW.tenant_id, 'inventory') then
    return NEW;
  end if;
  if NEW.quantity_on_hand <= 0 and OLD.quantity_on_hand > 0 then
    v_title := 'Out of stock';
    v_body := format('%s is out of stock. Restock soon.', NEW.name);
  elsif NEW.reorder_level > 0
    and NEW.quantity_on_hand <= NEW.reorder_level
    and OLD.quantity_on_hand > NEW.reorder_level then
    v_title := 'Low stock';
    v_body := format('%s is down to %s %s (reorder at %s).',
      NEW.name, trim_scale(NEW.quantity_on_hand), NEW.unit, trim_scale(NEW.reorder_level));
  else
    return NEW;
  end if;

  for v_admin in
    select distinct tu.user_id from public.tenant_users tu
    where tu.tenant_id = NEW.tenant_id and tu.role = 'admin' and tu.user_id is not null
  loop
    perform public.team_push(v_admin, v_title, v_body);
  end loop;
  return NEW;
end;
$$;
