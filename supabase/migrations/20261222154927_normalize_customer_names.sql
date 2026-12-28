-- Normalize fully upper/lowercase customer names while preserving intentional
-- mixed-case spellings such as DelaCruz and JulaMae.
create function public.standard_customer_name(p_name text)
returns text language sql immutable set search_path = '' as $$
  select case
    when p_name is null then null
    when btrim(p_name) ~ '[[:alpha:]]'
      and (btrim(p_name) = upper(btrim(p_name))
           or btrim(p_name) = lower(btrim(p_name)))
      then initcap(lower(btrim(p_name)))
    else btrim(p_name)
  end;
$$;
revoke all on function public.standard_customer_name(text) from public, anon, authenticated;

create function public.normalize_client_customer_name()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  new.customer_name := public.standard_customer_name(new.customer_name);
  return new;
end;
$$;
revoke all on function public.normalize_client_customer_name() from public, anon, authenticated;
create trigger clients_normalize_customer_name
  before insert or update of customer_name on public.clients
  for each row execute function public.normalize_client_customer_name();

-- Customer profiles are written before the client row during verified signup.
-- Restrict this trigger to customer accounts so staff display names are untouched.
create function public.normalize_customer_profile_name()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if exists (select 1 from public.clients c where c.user_id = new.user_id)
     or exists (
       select 1 from auth.users u where u.id = new.user_id
         and u.raw_user_meta_data->>'registration_pending' = 'true'
     ) then
    new.full_name := public.standard_customer_name(new.full_name);
  end if;
  return new;
end;
$$;
revoke all on function public.normalize_customer_profile_name() from public, anon, authenticated;
create trigger user_profiles_normalize_customer_name
  before insert or update of full_name on public.user_profiles
  for each row execute function public.normalize_customer_profile_name();
