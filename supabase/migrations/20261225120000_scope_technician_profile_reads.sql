-- Technician contact details were readable by ANY signed-in user (including anyone who just
-- created a customer account), across every business: profiles.email and the whole
-- user_profiles row (name, mobile, birthday, gender, address codes, employee number, hire date).
-- Keep what the app needs (staff and customers see the technicians of their own business, and a
-- customer always sees the technician on their own job) and close it for everyone else.

create or replace function public.can_view_technician(p_tech uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select auth.uid() is not null and (
    -- a technician of a business the viewer works for
    exists (
      select 1 from public.tenant_users t
      where t.user_id = p_tech and t.role = 'technician'
        and t.tenant_id in (select tu.tenant_id from public.tenant_users tu where tu.user_id = auth.uid())
    )
    -- a technician of a business the viewer is a customer of
    or exists (
      select 1 from public.tenant_users t
      where t.user_id = p_tech and t.role = 'technician'
        and t.tenant_id in (select c.tenant_id from public.clients c where c.user_id = auth.uid() and c.removed_at is null)
    )
    -- the technician on one of the viewer's own jobs (also covers a technician not linked to a business)
    or exists (
      select 1 from public.repair_records r
      join public.clients c on c.id = r.client_id
      where r.technician_user_id = p_tech and c.user_id = auth.uid()
    )
  );
$$;

revoke execute on function public.can_view_technician(uuid) from public, anon;
grant execute on function public.can_view_technician(uuid) to authenticated;

drop policy if exists "authenticated users can view technician profiles" on public.profiles;
create policy "authenticated users can view technician profiles"
  on public.profiles for select to authenticated
  using (role = 'technician' and public.can_view_technician(id));

drop policy if exists "authenticated users can view technician contact profiles" on public.user_profiles;
create policy "authenticated users can view technician contact profiles"
  on public.user_profiles for select to authenticated
  using (
    exists (select 1 from public.profiles p where p.id = user_profiles.user_id and p.role = 'technician')
    and public.can_view_technician(user_id)
  );
