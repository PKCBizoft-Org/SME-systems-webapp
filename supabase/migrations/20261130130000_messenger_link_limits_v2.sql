-- Messenger linking limits, v2 (after review):
--  * per Messenger user: 5 code requests a day, any number (stops probing);
--  * per number and per business, only texts that really go out count
--    (5 a day per number, 30 an hour per business), so requests for numbers that
--    aren't customers can't use up a real customer's or the business's quota;
--  * the per-number limit is scoped to the business and covered by the same lock.

alter table public.messenger_link_requests add column if not exists sent boolean not null default false;
create index if not exists messenger_link_requests_psid_idx on public.messenger_link_requests (psid, created_at desc);

drop function if exists public.messenger_claim_link_request(uuid, text, text);

create or replace function public.messenger_claim_link_request(p_tenant uuid, p_mobile text, p_psid text, p_send boolean)
returns text
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform pg_advisory_xact_lock(hashtext('messenger_link:' || p_tenant::text));
  if (select count(*) from public.messenger_link_requests
       where tenant_id = p_tenant and psid = p_psid and created_at > now() - interval '24 hours') >= 5 then
    return 'user_limit';
  end if;
  if p_send then
    if (select count(*) from public.messenger_link_requests
         where tenant_id = p_tenant and mobile = p_mobile and sent and created_at > now() - interval '24 hours') >= 5 then
      return 'number_limit';
    end if;
    if (select count(*) from public.messenger_link_requests
         where tenant_id = p_tenant and sent and created_at > now() - interval '1 hour') >= 30 then
      return 'business_limit';
    end if;
  end if;
  insert into public.messenger_link_requests (tenant_id, mobile, psid, sent) values (p_tenant, p_mobile, p_psid, p_send);
  return 'ok';
end;
$$;

revoke all on function public.messenger_claim_link_request(uuid, text, text, boolean) from public, anon, authenticated;
grant execute on function public.messenger_claim_link_request(uuid, text, text, boolean) to service_role;
