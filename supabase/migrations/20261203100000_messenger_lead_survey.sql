-- New-connection leads from the Messenger bot become a survey workflow:
--   new -> survey (technician assigned, date) -> can_install | not_covered -> installed | closed
-- Staff and the assigned technician get pushes; the customer is told on Messenger
-- (or by SMS) by the web app at each step. Also: coverage keywords for the bot.

alter table public.messenger_leads drop constraint if exists messenger_leads_status_check;
alter table public.messenger_leads add constraint messenger_leads_status_check
  check (status in ('draft', 'new', 'contacted', 'survey', 'can_install', 'not_covered', 'installed', 'closed', 'cancelled'));

alter table public.messenger_leads
  add column if not exists technician_user_id uuid references auth.users(id) on delete set null,
  add column if not exists survey_date date,
  add column if not exists survey_note text,
  add column if not exists surveyed_at timestamptz,
  add column if not exists outside_coverage boolean not null default false,
  add column if not exists lang text check (lang is null or lang in ('ceb', 'en')),
  add column if not exists customer_notified text;

create index if not exists messenger_leads_tech_idx on public.messenger_leads (technician_user_id, status);

-- Words that mean "inside our area" (town or barangay names). Empty = no check.
alter table public.tenants add column if not exists coverage_keywords text[] not null default '{}';
update public.tenants set coverage_keywords = array['mabini', 'bongabong'] where name = 'PKC NetLink';

-- Pushes: a finished lead goes to admins and technicians; an assignment to that technician.
create or replace function public.messenger_lead_push()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  u uuid;
  v_who text := coalesce(nullif(trim(new.full_name), ''), 'Someone');
  v_where text := coalesce(nullif(trim(new.address), ''), 'no address yet');
begin
  if new.status = 'new' and (tg_op = 'INSERT' or old.status = 'draft') then
    for u in
      select distinct tu.user_id from public.tenant_users tu
      where tu.tenant_id = new.tenant_id and lower(tu.role) in ('admin', 'technician') and tu.user_id is not null
    loop
      perform public.team_push(u, 'New connection request',
        v_who || ' · ' || v_where || case when new.outside_coverage then ' (check coverage)' else '' end);
    end loop;
  end if;
  if new.technician_user_id is not null and (tg_op = 'INSERT' or old.technician_user_id is distinct from new.technician_user_id) then
    perform public.team_push(new.technician_user_id, 'Survey assigned to you',
      v_who || ' · ' || v_where || coalesce(' · ' || new.mobile, '')
      || coalesce(' · ' || to_char(new.survey_date, 'Mon DD'), ''));
  end if;
  return new;
end;
$$;
revoke execute on function public.messenger_lead_push() from public, anon, authenticated;

drop trigger if exists messenger_lead_push on public.messenger_leads;
create trigger messenger_lead_push
  after insert or update of status, technician_user_id on public.messenger_leads
  for each row execute function public.messenger_lead_push();
