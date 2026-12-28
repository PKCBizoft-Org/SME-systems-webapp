begin;

-- Browser (Web Push) subscriptions: one row per browser/device a person turns
-- notifications on. The send-push edge function reads these (service role) and
-- delivers web push alongside the phone (FCM) push, so web notifications ride
-- every alert already aimed at that user. Each person manages only their own.
create table if not exists public.web_push_subscriptions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  tenant_id uuid,
  endpoint text not null unique,
  p256dh text not null,
  auth text not null,
  surface text not null default 'portal',
  label text,
  created_at timestamptz not null default now(),
  last_seen timestamptz not null default now()
);

create index if not exists web_push_subscriptions_user_idx on public.web_push_subscriptions (user_id);

alter table public.web_push_subscriptions enable row level security;

drop policy if exists web_push_own_select on public.web_push_subscriptions;
drop policy if exists web_push_own_insert on public.web_push_subscriptions;
drop policy if exists web_push_own_update on public.web_push_subscriptions;
drop policy if exists web_push_own_delete on public.web_push_subscriptions;

create policy web_push_own_select on public.web_push_subscriptions
  for select using (user_id = auth.uid());
create policy web_push_own_insert on public.web_push_subscriptions
  for insert with check (user_id = auth.uid());
create policy web_push_own_update on public.web_push_subscriptions
  for update using (user_id = auth.uid()) with check (user_id = auth.uid());
create policy web_push_own_delete on public.web_push_subscriptions
  for delete using (user_id = auth.uid());

-- The VAPID public key the browser needs to subscribe (public value, safe to serve).
alter table public.push_config add column if not exists web_vapid_public text;
update public.push_config
  set web_vapid_public = 'BNey3P1op8dx5WuVaIMnIT7_wvpj2HyffQg5bcXQDaLU_gRy5eUqSo_l6x21aszGm6LVjh2C7OyCmdYlwMhhFeE'
  where web_vapid_public is null or web_vapid_public = '';

commit;
