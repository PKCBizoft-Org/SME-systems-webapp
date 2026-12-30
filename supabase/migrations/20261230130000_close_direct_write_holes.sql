-- Security check 2026-12-30. Each of these let a signed-in person write straight to a table and skip the normal
-- screens' checks. Neither the web nor the app uses these direct writes (they go through functions), so nothing
-- people do today changes.

-- 1. A customer login could add its own customer record already Active + Installed, on any plan.
--    Applications go through create_customer_client().
drop policy if exists "users can insert own client" on public.clients;

-- 2. A customer login could file a repair for somebody else's account (which also opened a job there).
drop policy if exists "customers can create own service requests" on public.service_requests;
create policy "customers can create own service requests" on public.service_requests
  for insert to authenticated
  with check (
    user_id = (select auth.uid())
    and exists (select 1 from public.clients c where c.id = service_requests.client_id and c.user_id = (select auth.uid()))
  );

-- 3. A customer login could add a payment already marked Verified.
--    Payments go through submit_bill_payment(), submit_bills_payment() and submit_plan_purchase_v2().
drop policy if exists payment_submissions_customer_insert on public.payment_submissions;

-- 4. Any staff login (a collector, for example) could delete a customer's line, move it to someone else or end it.
--    Only the router and uplink pickers write here directly, and those are for network staff.
drop policy if exists client_services_delete_staff on public.client_services;
drop policy if exists client_services_insert_staff on public.client_services;
drop policy if exists client_services_update_staff on public.client_services;
create policy client_services_update_staff on public.client_services
  for update to authenticated
  using (public.has_permission(tenant_id, 'network'))
  with check (public.has_permission(tenant_id, 'network'));

-- 5. A customer login could write itself onto the technician map.
drop policy if exists "technicians insert own location" on public.technician_locations;
create policy "technicians insert own location" on public.technician_locations
  for insert to authenticated
  with check (
    user_id = (select auth.uid())
    and exists (select 1 from public.tenant_users tu where tu.user_id = (select auth.uid()) and tu.role = 'technician')
  );
