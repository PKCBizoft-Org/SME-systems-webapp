-- Existing clients (added by staff, no app account yet) claim their record from the app.
-- They sign up as usual (which makes a fresh "Pending" applicant record), then prove the
-- mobile number on their real record with an SMS code. The login moves to the real record
-- and the empty applicant record is removed. Only the web server (service role) uses these.

create table if not exists public.client_claim_codes (
  user_id uuid primary key references auth.users(id) on delete cascade,
  client_id uuid not null references public.clients(id) on delete cascade,
  code_hash text not null,
  expires_at timestamptz not null,
  attempts int not null default 0,
  sends int not null default 1,
  first_sent_at timestamptz not null default now(),
  last_sent_at timestamptz not null default now()
);
alter table public.client_claim_codes enable row level security;
revoke all on public.client_claim_codes from anon, authenticated;

-- Count a guess atomically; returns the new attempt count (null when there is no code).
create or replace function public.client_claim_attempt(p_uid uuid)
returns int
language sql
security definer
set search_path to 'public'
as $$
  update public.client_claim_codes set attempts = attempts + 1 where user_id = p_uid returning attempts;
$$;

-- Move the login onto the real record and drop the empty applicant record.
create or replace function public.claim_client_account(p_uid uuid, p_target uuid)
returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $$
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
  update public.clients
     set user_id = p_uid, email = coalesce(nullif(btrim(email), ''), v_email)
   where id = t.id;
  delete from public.client_claim_codes where user_id = p_uid;
  return jsonb_build_object('client_id', t.id, 'customer_name', t.customer_name);
end;
$$;

revoke all on function public.client_claim_attempt(uuid) from public, anon, authenticated;
revoke all on function public.claim_client_account(uuid, uuid) from public, anon, authenticated;
grant execute on function public.client_claim_attempt(uuid) to service_role;
grant execute on function public.claim_client_account(uuid, uuid) to service_role;
