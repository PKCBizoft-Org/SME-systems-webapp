-- Linking an existing customer record failed with "violates foreign key constraint
-- audit_log_client_id_fkey" when the empty sign-up record already had history (for example
-- the customer saved their location pin in the app before linking).
--
-- Now, before the sign-up record is removed:
--   * its audit history moves to the real record, so it is kept and no longer blocks the delete;
--   * its location pin fills the real record's pin when that is empty (like the address does);
--   * if it already has referral rewards or withdrawals (money records that cannot be moved
--     automatically), linking stops with a clear message and staff link it by hand.

create or replace function public.claim_client_account(p_uid uuid, p_target uuid)
returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  t public.clients%rowtype;
  mine public.clients%rowtype;
  v_email text;
begin
  select * into t from public.clients where id = p_target for update;
  if not found then raise exception 'Account not found.'; end if;
  if t.user_id is not null then raise exception 'That account is already linked to an app login.'; end if;

  select * into mine from public.clients where user_id = p_uid for update;
  if found then
    if mine.tenant_id <> t.tenant_id then raise exception 'That account belongs to another business.'; end if;
    -- Only an untouched sign-up record may be removed.
    if exists (select 1 from public.billing where client_id = mine.id)
       or exists (select 1 from public.payments where client_id = mine.id)
       or exists (select 1 from public.payment_submissions where client_id = mine.id)
       or exists (select 1 from public.referral_rewards where referrer_client_id = mine.id)
       or exists (select 1 from public.referral_withdrawals where referrer_client_id = mine.id)
       or lower(coalesce(mine.installation_status, 'pending')) <> 'pending' then
      raise exception 'Your app account already has its own service. Please ask our staff to link it.';
    end if;
    -- The sign-up record's history belongs to the same person: keep it on the real record.
    update public.audit_log set client_id = t.id where client_id = mine.id;
    -- Anything else tied to the applicant record (a plan application, a referral code typed at
    -- sign-up) is not carried over: the foreign keys set those links to null.
    delete from public.clients where id = mine.id;
  end if;

  select email into v_email from auth.users where id = p_uid;
  -- What the customer typed at sign-up (full address, birthday, gender, location pin) fills the
  -- real record's empty fields; anything staff already typed is kept.
  update public.clients
     set user_id = p_uid,
         email = coalesce(nullif(btrim(email), ''), v_email),
         area = coalesce(nullif(btrim(area), ''), nullif(btrim(mine.area), '')),
         address = coalesce(nullif(btrim(address), ''), nullif(btrim(mine.address), '')),
         birth_date = coalesce(birth_date, mine.birth_date),
         gender = coalesce(nullif(btrim(gender), ''), nullif(btrim(mine.gender), '')),
         -- Both halves of the pin come from the same record, and only when the real one has none.
         latitude = case when (latitude is null or longitude is null) and mine.latitude is not null and mine.longitude is not null
                         then mine.latitude else latitude end,
         longitude = case when (latitude is null or longitude is null) and mine.latitude is not null and mine.longitude is not null
                          then mine.longitude else longitude end
   where id = t.id;
  delete from public.client_claim_codes where user_id = p_uid;
  return jsonb_build_object('client_id', t.id, 'customer_name', t.customer_name);
end;
$function$;
