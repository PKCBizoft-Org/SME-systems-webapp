-- Messenger bot facts per business (coverage, office hours, support numbers) and
-- "I changed my number" requests: the bot collects name, address and the new
-- number; staff verify and update the customer by hand. Server-only table.
alter table public.tenants add column if not exists coverage_text text;
alter table public.tenants add column if not exists office_hours text;
alter table public.tenants add column if not exists support_contacts text;

create table if not exists public.messenger_number_requests (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  psid text not null references public.messenger_threads(psid) on delete cascade,
  client_id uuid references public.clients(id) on delete set null,
  full_name text,
  address text,
  new_mobile text,
  status text not null default 'draft' check (status in ('draft', 'open', 'done', 'declined', 'cancelled')),
  staff_note text,
  handled_by uuid references auth.users(id) on delete set null,
  handled_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists messenger_number_requests_tenant_idx on public.messenger_number_requests (tenant_id, status, created_at desc);
alter table public.messenger_number_requests enable row level security;

-- PKC NetLink facts (from PKC, 2026-11-30)
update public.tenants set
  coverage_text = 'Whole Mabini, Davao de Oro and whole Bongabong, Pantukan, Davao de Oro',
  office_hours = '7:00 AM to 7:00 PM',
  support_contacts = 'Admin: 0964-143-5211' || chr(10) || 'Technician: 0909-839-6819',
  hotline = '0964-143-5211'
where name = 'PKC NetLink';
