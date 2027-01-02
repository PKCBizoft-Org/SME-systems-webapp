-- Botcake (the Messenger bot PKC uses) can report a repair into Bizoft and hear
-- back when a technician accepts it.
--  * botcake_requests: every report Botcake sends, with a per-Messenger-user and
--    per-business limit taken under a lock, so the bot can't be used to flood
--    technicians with jobs or to probe which numbers are customers.
--  * botcake_repair_links: which Messenger user reported which job, so the
--    job-accepted alert can message that person through Botcake.
-- Server-only: RLS on, no policies.

create table if not exists public.botcake_requests (
  id bigint generated always as identity primary key,
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  psid text not null,
  mobile text,
  outcome text,
  created_at timestamptz not null default now()
);
create index if not exists botcake_requests_psid_idx on public.botcake_requests (psid, created_at desc);
create index if not exists botcake_requests_tenant_idx on public.botcake_requests (tenant_id, created_at desc);
alter table public.botcake_requests enable row level security;

create table if not exists public.botcake_repair_links (
  repair_id uuid primary key references public.repair_records(id) on delete cascade,
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  psid text not null,
  created_at timestamptz not null default now(),
  notified_at timestamptz
);
alter table public.botcake_repair_links enable row level security;

-- 5 reports a day per Messenger user, 40 an hour per business. Returns the new
-- request id, or null when a limit is hit.
create or replace function public.botcake_claim_request(p_tenant uuid, p_psid text, p_mobile text)
returns bigint
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_id bigint;
begin
  perform pg_advisory_xact_lock(hashtext('botcake:' || p_tenant::text));
  if (select count(*) from public.botcake_requests
       where psid = p_psid and created_at > now() - interval '24 hours') >= 5 then
    return null;
  end if;
  if (select count(*) from public.botcake_requests
       where tenant_id = p_tenant and created_at > now() - interval '1 hour') >= 40 then
    return null;
  end if;
  insert into public.botcake_requests (tenant_id, psid, mobile) values (p_tenant, p_psid, p_mobile)
  returning id into v_id;
  return v_id;
end;
$$;

revoke all on function public.botcake_claim_request(uuid, text, text) from public, anon, authenticated;
revoke all on table public.botcake_requests, public.botcake_repair_links from anon, authenticated;
