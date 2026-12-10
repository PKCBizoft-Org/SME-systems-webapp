-- Business logos (shown to that business's staff and customers after sign-in). Anyone can view;
-- only Bizoft staff (platform admins) can upload, replace or delete.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('business-logos', 'business-logos', true, 2097152, array['image/png', 'image/jpeg', 'image/webp', 'image/svg+xml'])
on conflict (id) do update set public = true, file_size_limit = excluded.file_size_limit, allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists business_logos_platform_insert on storage.objects;
create policy business_logos_platform_insert on storage.objects for insert to authenticated
  with check (bucket_id = 'business-logos' and public.user_is_global_admin());
drop policy if exists business_logos_platform_update on storage.objects;
create policy business_logos_platform_update on storage.objects for update to authenticated
  using (bucket_id = 'business-logos' and public.user_is_global_admin())
  with check (bucket_id = 'business-logos' and public.user_is_global_admin());
drop policy if exists business_logos_platform_delete on storage.objects;
create policy business_logos_platform_delete on storage.objects for delete to authenticated
  using (bucket_id = 'business-logos' and public.user_is_global_admin());
