-- Messenger account linking: limits that hold under parallel messages and across
-- many Facebook accounts.
--  * messenger_claim_link_request: every "send me a code" request is logged and
--    capped per mobile number (3 a day) and per business (30 an hour), under a lock,
--    no matter which Messenger user asks. Stops SMS bombing and number probing.
--  * messenger_code_attempt: counts a code guess atomically (max 5 per code), so a
--    burst of parallel guesses can't slip past the limit.

create table if not exists public.messenger_link_requests (
  id bigint generated always as identity primary key,
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  mobile text not null,
  psid text not null,
  created_at timestamptz not null default now()
);
create index if not exists messenger_link_requests_mobile_idx on public.messenger_link_requests (mobile, created_at desc);
create index if not exists messenger_link_requests_tenant_idx on public.messenger_link_requests (tenant_id, created_at desc);
alter table public.messenger_link_requests enable row level security;

create or replace function public.messenger_claim_link_request(p_tenant uuid, p_mobile text, p_psid text)
returns text
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform pg_advisory_xact_lock(hashtext('messenger_link:' || p_tenant::text));
  if (select count(*) from public.messenger_link_requests
       where mobile = p_mobile and created_at > now() - interval '24 hours') >= 3 then
    return 'number_limit';
  end if;
  if (select count(*) from public.messenger_link_requests
       where tenant_id = p_tenant and created_at > now() - interval '1 hour') >= 30 then
    return 'business_limit';
  end if;
  insert into public.messenger_link_requests (tenant_id, mobile, psid) values (p_tenant, p_mobile, p_psid);
  return 'ok';
end;
$$;

create or replace function public.messenger_code_attempt(p_psid text)
returns integer
language sql
security definer
set search_path = ''
as $$
  update public.messenger_threads
     set link_attempts = link_attempts + 1
   where psid = p_psid and link_code_hash is not null and link_attempts < 5
  returning link_attempts;
$$;

revoke all on function public.messenger_claim_link_request(uuid, text, text) from public, anon, authenticated;
revoke all on function public.messenger_code_attempt(text) from public, anon, authenticated;
grant execute on function public.messenger_claim_link_request(uuid, text, text) to service_role;
grant execute on function public.messenger_code_attempt(text) to service_role;
