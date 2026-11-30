-- Messenger (Facebook Page) bot. One row per Messenger user (PSID) and a log of
-- every message in and out. Only the server (service role) reads or writes these;
-- RLS is on with no policies, so the browser and mobile app can't see them.

create table if not exists public.messenger_threads (
  psid text primary key,
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  client_id uuid references public.clients(id) on delete set null,
  linked_at timestamptz,
  -- account linking: an SMS code sent to the customer's registered mobile
  pending_client_id uuid references public.clients(id) on delete set null,
  link_code_hash text,
  link_code_expires_at timestamptz,
  link_attempts integer not null default 0,
  codes_sent_day date,
  codes_sent_count integer not null default 0,
  awaiting text,                      -- 'mobile' | 'code' | 'repair_detail' | null
  -- staff takeover: the bot stays quiet until this time after a staff reply
  bot_paused_until timestamptz,
  needs_staff boolean not null default false,
  last_customer_at timestamptz,
  created_at timestamptz not null default now()
);

create table if not exists public.messenger_messages (
  id bigint generated always as identity primary key,
  psid text not null references public.messenger_threads(psid) on delete cascade,
  direction text not null check (direction in ('in', 'out', 'staff')),
  body text,
  intent text,
  mid text,
  created_at timestamptz not null default now()
);

create unique index if not exists messenger_messages_mid_key on public.messenger_messages (mid) where mid is not null;
create index if not exists messenger_messages_psid_idx on public.messenger_messages (psid, created_at desc);
create index if not exists messenger_threads_client_idx on public.messenger_threads (client_id);

alter table public.messenger_threads enable row level security;
alter table public.messenger_messages enable row level security;
revoke all on public.messenger_threads from anon, authenticated;
revoke all on public.messenger_messages from anon, authenticated;
