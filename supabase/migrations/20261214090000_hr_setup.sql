-- HR Phase 1, part 1 (spec docs/superpowers/specs/2026-12-13-hr-phase1-design.md):
-- plan feature 'hr' (Business plan only), HR settings per business, staff pay profiles and holidays.

-- ------------------------------------------------------------------ feature
create or replace function public.feature_catalog() returns text[]
language sql immutable as $$
  select array['inventory', 'collectors', 'attendance', 'sms', 'tracking', 'referrals', 'money',
               'router', 'messenger', 'fraud_guard', 'expansion', 'hr']::text[];
$$;

update public.business_plans
set features = array_append(features, 'hr')
where key = 'business' and not ('hr' = any (features));

-- ------------------------------------------------------------------ helpers
-- Admin or accounting of the business (the people who run payroll and approve advances).
create or replace function public.hr_is_manager(p_tenant uuid)
returns boolean
language sql stable security definer set search_path = public as $$
  select auth.uid() is not null and public.actor_is_payment_staff(auth.uid(), p_tenant);
$$;

create or replace function public.hr_is_staff(p_tenant uuid)
returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.tenant_users tu where tu.user_id = auth.uid() and tu.tenant_id = p_tenant);
$$;

-- ------------------------------------------------------------------ settings
create table if not exists public.hr_settings (
  tenant_id uuid primary key references public.tenants(id) on delete cascade,
  workdays smallint[] not null default '{0,1,2,3,4,5,6}',
  work_end time not null default '17:00',
  annual_workdays integer not null default 313 check (annual_workdays between 200 and 366),
  late_grace_minutes integer not null default 0 check (late_grace_minutes between 0 and 120),
  deduct_late boolean not null default true,
  deduct_undertime boolean not null default false,
  advance_max_pct numeric(5,2) not null default 30 check (advance_max_pct between 0 and 100),
  advance_default_installments integer not null default 2 check (advance_default_installments between 1 and 12),
  contributions_enabled boolean not null default false,
  updated_at timestamptz not null default now(),
  updated_by uuid,
  check (workdays <@ '{0,1,2,3,4,5,6}'::smallint[] and cardinality(workdays) between 1 and 7)
);
alter table public.hr_settings enable row level security;
drop policy if exists hr_settings_read on public.hr_settings;
create policy hr_settings_read on public.hr_settings for select to authenticated using (public.hr_is_staff(tenant_id));

-- Settings as JSON; the defaults when the business never saved any.
create or replace function public.hr_get_settings(p_tenant uuid)
returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  s public.hr_settings%rowtype;
begin
  if not (public.hr_is_staff(p_tenant) or current_user in ('service_role', 'postgres', 'supabase_admin')) then
    raise exception 'You are not staff of this business.';
  end if;
  select * into s from public.hr_settings where tenant_id = p_tenant;
  if not found then
    s := jsonb_populate_record(null::public.hr_settings, jsonb_build_object('tenant_id', p_tenant));
    s.workdays := '{0,1,2,3,4,5,6}'; s.work_end := '17:00'; s.annual_workdays := 313; s.late_grace_minutes := 0;
    s.deduct_late := true; s.deduct_undertime := false; s.advance_max_pct := 30;
    s.advance_default_installments := 2; s.contributions_enabled := false;
  end if;
  return to_jsonb(s) - 'updated_by';
end;
$$;

create or replace function public.hr_save_settings(p_tenant uuid, p_settings jsonb)
returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  p jsonb := coalesce(p_settings, '{}'::jsonb);
  v_email text;
begin
  if not exists (select 1 from public.tenant_users tu where tu.user_id = auth.uid() and tu.tenant_id = p_tenant and tu.role = 'admin') then
    raise exception 'Only an admin can change the HR settings.';
  end if;
  insert into public.hr_settings (tenant_id) values (p_tenant) on conflict (tenant_id) do nothing;
  update public.hr_settings set
    workdays = coalesce((select array_agg(x::smallint) from jsonb_array_elements_text(p->'workdays') x), workdays),
    work_end = coalesce((p->>'work_end')::time, work_end),
    annual_workdays = coalesce((p->>'annual_workdays')::int, annual_workdays),
    late_grace_minutes = coalesce((p->>'late_grace_minutes')::int, late_grace_minutes),
    deduct_late = coalesce((p->>'deduct_late')::boolean, deduct_late),
    deduct_undertime = coalesce((p->>'deduct_undertime')::boolean, deduct_undertime),
    advance_max_pct = coalesce((p->>'advance_max_pct')::numeric, advance_max_pct),
    advance_default_installments = coalesce((p->>'advance_default_installments')::int, advance_default_installments),
    contributions_enabled = coalesce((p->>'contributions_enabled')::boolean, contributions_enabled),
    updated_at = now(), updated_by = auth.uid()
  where tenant_id = p_tenant;
  select email into v_email from auth.users where id = auth.uid();
  insert into public.audit_log (tenant_id, changed_by_email, field_name, old_value, new_value)
  values (p_tenant, coalesce(v_email, 'Unknown'), 'hr_settings_changed', null, p::text);
  return public.hr_get_settings(p_tenant);
end;
$$;

-- ------------------------------------------------------------------ staff pay
-- Separate from user_profiles so only managers and the person can read it.
create table if not exists public.staff_pay (
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  employment_status text not null check (employment_status in ('regular', 'probationary', 'contractual')),
  monthly_rate numeric(12,2) not null check (monthly_rate >= 0),
  rest_day smallint not null check (rest_day between 0 and 6),
  payroll_included boolean not null default true,
  attendance_exempt boolean not null default false,
  date_left date,
  sss_no text, philhealth_no text, pagibig_no text, tin text,
  updated_at timestamptz not null default now(),
  updated_by uuid,
  primary key (tenant_id, user_id)
);
alter table public.staff_pay enable row level security;
drop policy if exists staff_pay_read on public.staff_pay;
create policy staff_pay_read on public.staff_pay for select to authenticated
  using (user_id = (select auth.uid()) or public.hr_is_manager(tenant_id));
revoke insert, update, delete, truncate on public.staff_pay from anon, authenticated;

create or replace function public.hr_save_staff_pay(p_tenant uuid, p_user uuid, p_data jsonb)
returns void
language plpgsql security definer set search_path = public as $$
declare
  p jsonb := coalesce(p_data, '{}'::jsonb);
  old public.staff_pay%rowtype;
  v_email text;
  v_new public.staff_pay%rowtype;
begin
  if not public.hr_is_manager(p_tenant) then
    raise exception 'Only accounting or admin staff can change pay details.';
  end if;
  if not exists (select 1 from public.tenant_users tu where tu.user_id = p_user and tu.tenant_id = p_tenant) then
    raise exception 'That person is not staff of this business.';
  end if;
  select * into old from public.staff_pay where tenant_id = p_tenant and user_id = p_user;
  if not found then
    if p->>'rest_day' is null then raise exception 'Choose the rest day.'; end if;
    if p->>'employment_status' is null then raise exception 'Choose the employment status.'; end if;
    if p->>'monthly_rate' is null then raise exception 'Enter the monthly salary.'; end if;
    insert into public.staff_pay (tenant_id, user_id, employment_status, monthly_rate, rest_day)
    values (p_tenant, p_user, p->>'employment_status', round((p->>'monthly_rate')::numeric, 2), (p->>'rest_day')::smallint);
  end if;
  update public.staff_pay set
    employment_status = coalesce(p->>'employment_status', employment_status),
    monthly_rate = coalesce(round((p->>'monthly_rate')::numeric, 2), monthly_rate),
    rest_day = coalesce((p->>'rest_day')::smallint, rest_day),
    payroll_included = coalesce((p->>'payroll_included')::boolean, payroll_included),
    attendance_exempt = coalesce((p->>'attendance_exempt')::boolean, attendance_exempt),
    date_left = case when p ? 'date_left' then nullif(p->>'date_left', '')::date else date_left end,
    sss_no = case when p ? 'sss_no' then nullif(btrim(p->>'sss_no'), '') else sss_no end,
    philhealth_no = case when p ? 'philhealth_no' then nullif(btrim(p->>'philhealth_no'), '') else philhealth_no end,
    pagibig_no = case when p ? 'pagibig_no' then nullif(btrim(p->>'pagibig_no'), '') else pagibig_no end,
    tin = case when p ? 'tin' then nullif(btrim(p->>'tin'), '') else tin end,
    updated_at = now(), updated_by = auth.uid()
  where tenant_id = p_tenant and user_id = p_user
  returning * into v_new;
  select email into v_email from auth.users where id = auth.uid();
  insert into public.audit_log (tenant_id, changed_by_email, field_name, old_value, new_value)
  values (p_tenant, coalesce(v_email, 'Unknown'), 'staff_pay_changed',
          case when old.user_id is null then null else old.employment_status || ' / ' || old.monthly_rate::text end,
          p_user::text || ': ' || v_new.employment_status || ' / ' || v_new.monthly_rate::text);
end;
$$;

-- Staff of the business with names and pay details (managers only), for the HR pages.
create or replace function public.hr_staff_list(p_tenant uuid)
returns table (user_id uuid, name text, employee_number text, role text, date_hired date,
               employment_status text, monthly_rate numeric, rest_day smallint, payroll_included boolean,
               attendance_exempt boolean, date_left date, sss_no text, philhealth_no text, pagibig_no text, tin text)
language plpgsql stable security definer set search_path = public as $$
begin
  if not public.hr_is_manager(p_tenant) then
    raise exception 'Only accounting or admin staff can see pay details.';
  end if;
  return query
    select tu.user_id,
           coalesce(nullif(btrim(to_jsonb(up) ->> 'full_name'), ''), u.email)::text,
           (to_jsonb(up) ->> 'employee_number')::text,
           tu.role::text,
           (to_jsonb(up) ->> 'date_hired')::date,
           p.employment_status, p.monthly_rate, p.rest_day, p.payroll_included, p.attendance_exempt, p.date_left,
           p.sss_no, p.philhealth_no, p.pagibig_no, p.tin
    from public.tenant_users tu
    join auth.users u on u.id = tu.user_id
    left join public.user_profiles up on up.user_id = tu.user_id
    left join public.staff_pay p on p.tenant_id = tu.tenant_id and p.user_id = tu.user_id
    where tu.tenant_id = p_tenant and tu.role in ('admin', 'accounting', 'technician', 'collector', 'inventory')
    order by 2;
end;
$$;

-- Names and roles only (any staff of the business), e.g. for the Stockman's tool sign-out.
create or replace function public.hr_staff_names(p_tenant uuid)
returns table (user_id uuid, name text, employee_number text, role text)
language plpgsql stable security definer set search_path = public as $$
begin
  if not public.hr_is_staff(p_tenant) then raise exception 'You are not staff of this business.'; end if;
  return query
    select tu.user_id, coalesce(nullif(btrim(to_jsonb(up) ->> 'full_name'), ''), u.email)::text,
           (to_jsonb(up) ->> 'employee_number')::text, tu.role::text
    from public.tenant_users tu
    join auth.users u on u.id = tu.user_id
    left join public.user_profiles up on up.user_id = tu.user_id
    where tu.tenant_id = p_tenant and tu.role in ('admin', 'accounting', 'technician', 'collector', 'inventory')
    order by 2;
end;
$$;

-- ------------------------------------------------------------------ holidays
create table if not exists public.hr_holidays (
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  day date not null,
  name text not null check (char_length(btrim(name)) between 1 and 80),
  kind text not null default 'regular' check (kind in ('regular', 'special')),
  primary key (tenant_id, day)
);
alter table public.hr_holidays enable row level security;
drop policy if exists hr_holidays_read on public.hr_holidays;
create policy hr_holidays_read on public.hr_holidays for select to authenticated using (public.hr_is_staff(tenant_id));
drop policy if exists hr_holidays_insert on public.hr_holidays;
create policy hr_holidays_insert on public.hr_holidays for insert to authenticated with check (public.hr_is_manager(tenant_id));
drop policy if exists hr_holidays_delete on public.hr_holidays;
create policy hr_holidays_delete on public.hr_holidays for delete to authenticated using (public.hr_is_manager(tenant_id));
grant select, insert, delete on public.hr_holidays to authenticated;
grant select on public.staff_pay, public.hr_settings to authenticated;

-- ------------------------------------------------------------------ gating + grants
insert into public.feature_routes (route, feature) values
  ('/hr_settings', 'hr'), ('/staff_pay', 'hr'), ('/hr_holidays', 'hr'),
  ('/rpc/hr_get_settings', 'hr'), ('/rpc/hr_save_settings', 'hr'), ('/rpc/hr_save_staff_pay', 'hr'), ('/rpc/hr_staff_list', 'hr'), ('/rpc/hr_staff_names', 'hr')
on conflict (route) do update set feature = excluded.feature;

revoke execute on function public.hr_is_manager(uuid), public.hr_is_staff(uuid), public.hr_get_settings(uuid),
  public.hr_save_settings(uuid, jsonb), public.hr_save_staff_pay(uuid, uuid, jsonb), public.hr_staff_list(uuid), public.hr_staff_names(uuid) from public, anon;
grant execute on function public.hr_is_manager(uuid), public.hr_is_staff(uuid), public.hr_get_settings(uuid),
  public.hr_save_settings(uuid, jsonb), public.hr_save_staff_pay(uuid, uuid, jsonb), public.hr_staff_list(uuid), public.hr_staff_names(uuid) to authenticated, service_role;
