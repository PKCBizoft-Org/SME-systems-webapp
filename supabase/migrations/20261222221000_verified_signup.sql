-- Complete a customer record only after the email address has been confirmed.
create or replace function public.user_profile_creates_client() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if exists (
    select 1 from auth.users u where u.id = new.user_id
      and u.raw_user_meta_data->>'registration_pending' = 'true'
  ) then return new; end if;
  perform public.create_customer_client(new.user_id);
  return new;
end $$;

create or replace function public.finish_verified_customer_signup() returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  uid uuid := auth.uid();
  meta jsonb;
  result uuid;
begin
  select raw_user_meta_data into meta from auth.users
  where id = uid and email_confirmed_at is not null
    and raw_user_meta_data->>'registration_pending' = 'true';
  if not found then raise exception 'Confirm your email before completing registration.'; end if;
  if nullif(btrim(meta->>'full_name'), '') is null
     or nullif(btrim(meta->>'mobile_number'), '') is null
     or nullif(btrim(meta->>'barangay_code'), '') is null
     or nullif(btrim(meta->>'city_municipality_code'), '') is null
     or nullif(btrim(meta->>'terms_accepted_at'), '') is null then
    raise exception 'Complete your customer details.';
  end if;

  update public.user_profiles set
    full_name = btrim(meta->>'full_name'),
    mobile_number = btrim(meta->>'mobile_number'),
    purok = nullif(btrim(meta->>'purok'), ''),
    barangay_code = btrim(meta->>'barangay_code'),
    city_municipality_code = btrim(meta->>'city_municipality_code'),
    province_code = nullif(btrim(meta->>'province_code'), ''),
    region_code = nullif(btrim(meta->>'region_code'), '')
  where user_id = uid;
  if not found then raise exception 'Customer profile was not found.'; end if;

  result := public.create_customer_client(uid);
  if result is null then raise exception 'Customer account could not be created.'; end if;
  perform set_config('app.bypass_client_guard', 'on', true);
  update public.clients c set
    customer_name = btrim(meta->>'full_name'),
    mobile_number = btrim(meta->>'mobile_number'),
    area = public.signup_area_text(uid, false),
    address = public.signup_area_text(uid, true)
  where c.id = result and c.user_id = uid and c.installation_status = 'Pending';
  perform set_config('app.bypass_client_guard', 'off', true);
  return result;
end $$;

revoke all on function public.finish_verified_customer_signup() from public, anon;
grant execute on function public.finish_verified_customer_signup() to authenticated;
