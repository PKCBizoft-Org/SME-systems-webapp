-- Messenger bot, staff tools:
--  * messenger_messages.reviewed: unknown questions staff have looked at (Teach the bot)
--  * messenger_bot_phrases: phrases staff taught the bot, either pointing at an
--    existing answer (intent) or with their own answer text
--  * messenger_leads: people who want a new connection, collected by the bot
--  * messenger_active_outage(client): the open outage covering a customer, using the
--    same area rule as the outage texts (no areas = everyone; else an area word in
--    the customer's area or address)
-- All server-only (RLS on, no policies); staff reach them through API routes.

alter table public.messenger_messages add column if not exists reviewed boolean not null default false;
create index if not exists messenger_messages_unknown_idx on public.messenger_messages (intent, reviewed, created_at desc) where direction = 'in';

create table if not exists public.messenger_bot_phrases (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  phrase text not null check (length(phrase) between 2 and 120),
  intent text,
  answer_ceb text,
  answer_en text,
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  check (intent is not null or answer_ceb is not null or answer_en is not null)
);
create unique index if not exists messenger_bot_phrases_unique on public.messenger_bot_phrases (tenant_id, lower(phrase));
alter table public.messenger_bot_phrases enable row level security;

create table if not exists public.messenger_leads (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  psid text not null references public.messenger_threads(psid) on delete cascade,
  full_name text,
  address text,
  plan text,
  mobile text,
  status text not null default 'draft' check (status in ('draft', 'new', 'contacted', 'installed', 'closed', 'cancelled')),
  staff_note text,
  handled_by uuid references auth.users(id) on delete set null,
  updated_at timestamptz not null default now(),
  created_at timestamptz not null default now()
);
create index if not exists messenger_leads_tenant_idx on public.messenger_leads (tenant_id, status, created_at desc);
alter table public.messenger_leads enable row level security;

create or replace function public.messenger_active_outage(p_client uuid)
returns table (title text, message text, ends_at timestamptz)
language sql
stable
security definer
set search_path = ''
as $$
  select o.title, o.message, o.ends_at
  from public.outages o
  join public.clients c on c.id = p_client and c.tenant_id = o.tenant_id
  where o.resolved_at is null
    and (o.starts_at is null or o.starts_at <= now())
    and (
      coalesce(array_length(o.areas, 1), 0) = 0
      or exists (
        select 1 from unnest(o.areas) k
        where position(lower(k) in lower(coalesce(c.area, '') || ' ' || coalesce(c.address, ''))) > 0
      )
    )
  order by o.created_at desc
  limit 1;
$$;
revoke all on function public.messenger_active_outage(uuid) from public, anon, authenticated;
grant execute on function public.messenger_active_outage(uuid) to service_role;
