-- my_business() also returns the business's logo (tenants.logo_url, set in the Bizoft area), so the
-- web and the app can show it after sign-in. Same body as 20261128100000 plus logo_url as the last column.
drop function if exists public.my_business();
create function public.my_business()
returns table (id uuid, name text, slug text, referral_enabled boolean, referral_reward numeric, referral_fee numeric, logo_url text)
language sql stable security definer set search_path = public as $$
  select t.id, t.name, t.slug, t.referral_enabled, t.referral_reward, t.referral_fee, t.logo_url
  from public.tenants t
  where t.id = coalesce(
    (select c.tenant_id from public.clients c where c.user_id = auth.uid() limit 1),
    (select tu.tenant_id from public.tenant_users tu where tu.user_id = auth.uid() limit 1)
  );
$$;
revoke all on function public.my_business() from public, anon;
grant execute on function public.my_business() to authenticated, service_role;
