-- Storage policies are checked together, so a function users cannot execute
-- (actor_is_payment_staff) broke every upload and read. Use a granted wrapper.
create or replace function public.expense_proof_access(p_tenant uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select public.actor_is_payment_staff(auth.uid(), p_tenant)
$$;
revoke execute on function public.expense_proof_access(uuid) from public, anon;
grant execute on function public.expense_proof_access(uuid) to authenticated;

drop policy if exists expense_proofs_insert on storage.objects;
create policy expense_proofs_insert on storage.objects for insert to authenticated
  with check (
    bucket_id = 'expense-proofs'
    and (storage.foldername(name))[1] ~ '^[0-9a-f-]{36}$'
    and public.expense_proof_access(((storage.foldername(name))[1])::uuid)
  );
drop policy if exists expense_proofs_select on storage.objects;
create policy expense_proofs_select on storage.objects for select to authenticated
  using (
    bucket_id = 'expense-proofs'
    and (storage.foldername(name))[1] ~ '^[0-9a-f-]{36}$'
    and public.expense_proof_access(((storage.foldername(name))[1])::uuid)
  );
