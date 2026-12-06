-- Linking an imported customer to their app sign-up used to drop what they typed at
-- sign-up (the sign-up record is deleted). Now its full address, birthday and gender fill
-- the real record's empty fields (PKC 2026-12-06: imported clients have no address).
CREATE OR REPLACE FUNCTION public.claim_client_account(p_uid uuid, p_target uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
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
       or lower(coalesce(mine.installation_status, 'pending')) <> 'pending' then
      raise exception 'Your app account already has its own service. Please ask our staff to link it.';
    end if;
    -- Anything tied to the applicant record (a plan application, a referral code typed at
    -- sign-up) is not carried over: the foreign keys set those links to null.
    delete from public.clients where id = mine.id;
  end if;

  select email into v_email from auth.users where id = p_uid;
  -- What the customer typed at sign-up (full address, birthday, gender) fills the real
  -- record's empty fields; anything staff already typed is kept.
  update public.clients
     set user_id = p_uid,
         email = coalesce(nullif(btrim(email), ''), v_email),
         area = coalesce(nullif(btrim(area), ''), nullif(btrim(mine.area), '')),
         address = coalesce(nullif(btrim(address), ''), nullif(btrim(mine.address), '')),
         birth_date = coalesce(birth_date, mine.birth_date),
         gender = coalesce(nullif(btrim(gender), ''), nullif(btrim(mine.gender), ''))
   where id = t.id;
  delete from public.client_claim_codes where user_id = p_uid;
  return jsonb_build_object('client_id', t.id, 'customer_name', t.customer_name);
end;
$function$;
