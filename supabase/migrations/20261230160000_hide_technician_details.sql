-- Any customer (and any staff login) could read the whole profile row of every technician: birthday,
-- gender, home address, staff number and hire date. Customers now get only the contact card, from
-- customer_technicians() (app v1.4.3). Run this only after that app version is released.
drop policy if exists "authenticated users can view technician contact profiles" on public.user_profiles;
drop policy if exists "authenticated users can view technician profiles" on public.profiles;
drop function if exists public.can_view_technician(uuid);
