-- Time in / time out for HR (technicians, collectors, inventory staff), two ways:
--  * QR at the office: a QR code (printed from the web, HR > Attendance) is posted at
--    the office. Scanning it in the app times you in/out, but only when the phone's GPS
--    is near the office (office_lat/lng + radius), so a photo of the QR is useless at home.
--  * Field: staff who start the day at a customer tap "Time in (field)"; GPS is saved
--    and the entry is marked "field" so HR can see where it happened.
-- Late = first time-in after the business's work_start (default 8:00 AM, Manila time).
-- Admin can move the office pin, change the radius/start time and make a new QR
-- (the old printed one stops working).

alter table public.tenants add column if not exists office_lat double precision;
alter table public.tenants add column if not exists office_lng double precision;
alter table public.tenants add column if not exists office_radius_m integer not null default 150;
alter table public.tenants add column if not exists work_start time not null default '08:00';
-- The QR secret lives in its own server-only table (tenants is readable by members).
create table if not exists public.attendance_qr (
  tenant_id uuid primary key references public.tenants(id) on delete cascade,
  token text not null default replace(gen_random_uuid()::text, '-', ''),
  updated_at timestamptz not null default now()
);
alter table public.attendance_qr enable row level security;

create table if not exists public.attendance_logs (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  kind text not null check (kind in ('in', 'out')),
  method text not null check (method in ('qr', 'field')),
  at timestamptz not null default now(),
  work_day date not null,
  latitude double precision not null,
  longitude double precision not null,
  accuracy_m double precision,
  distance_m double precision,
  client_ref text unique
);
create index if not exists attendance_logs_user_idx on public.attendance_logs (user_id, at desc);
create index if not exists attendance_logs_tenant_day_idx on public.attendance_logs (tenant_id, work_day);
alter table public.attendance_logs enable row level security;
drop policy if exists attendance_logs_own on public.attendance_logs;
create policy attendance_logs_own on public.attendance_logs
  for select to authenticated using (user_id = (select auth.uid()));

-- Meters between two GPS points (haversine).
create or replace function public.geo_distance_m(lat1 double precision, lng1 double precision, lat2 double precision, lng2 double precision)
returns double precision
language sql
immutable
as $$
  select 2 * 6371000 * asin(sqrt(
    power(sin(radians(lat2 - lat1) / 2), 2)
    + cos(radians(lat1)) * cos(radians(lat2)) * power(sin(radians(lng2 - lng1) / 2), 2)
  ));
$$;

create or replace function public.attendance_punch(
  p_kind text,
  p_method text,
  p_lat double precision,
  p_lng double precision,
  p_accuracy double precision default null,
  p_qr text default null,
  p_client_ref text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_tenant uuid;
  t public.tenants%rowtype;
  v_day date := (now() at time zone 'Asia/Manila')::date;
  v_last text;
  v_dist double precision;
  v_id uuid;
begin
  if v_uid is null then raise exception 'You must be signed in.'; end if;
  select tu.tenant_id into v_tenant from public.tenant_users tu
  where tu.user_id = v_uid and tu.role in ('technician', 'collector', 'inventory');
  if v_tenant is null then raise exception 'Time in is for technicians, collectors and inventory staff.'; end if;
  if p_kind not in ('in', 'out') or p_method not in ('qr', 'field') then raise exception 'Choose time in or time out.'; end if;
  if p_lat is null or p_lng is null or abs(p_lat) > 90 or abs(p_lng) > 180 then
    raise exception 'Turn on location (GPS) to time in or out.';
  end if;

  -- Same tap sent twice (no signal, retry): answer with the first one.
  if p_client_ref is not null then
    select id into v_id from public.attendance_logs where client_ref = p_client_ref and user_id = v_uid;
    if v_id is not null then return jsonb_build_object('id', v_id, 'repeat', true); end if;
  end if;

  select * into t from public.tenants where id = v_tenant;

  if p_method = 'qr' then
    if p_qr is distinct from ('PKCATT1:' || v_tenant::text || ':' || (select q.token from public.attendance_qr q where q.tenant_id = v_tenant)) then
      raise exception 'This is not your office QR code, or it was replaced. Ask your admin for the new one.';
    end if;
    if t.office_lat is null or t.office_lng is null then
      raise exception 'The office location is not set yet. Ask your admin to set it in HR > Attendance.';
    end if;
    v_dist := public.geo_distance_m(p_lat, p_lng, t.office_lat, t.office_lng);
    if v_dist > t.office_radius_m + least(coalesce(p_accuracy, 0), 100) then
      raise exception 'You are about % m from the office. Scan the QR at the office, or use Time in (field) if you start at a customer.', round(v_dist);
    end if;
  elsif t.office_lat is not null then
    v_dist := public.geo_distance_m(p_lat, p_lng, t.office_lat, t.office_lng);
  end if;

  select kind into v_last from public.attendance_logs
  where user_id = v_uid and work_day = v_day order by at desc limit 1;
  if p_kind = 'in' and v_last = 'in' then raise exception 'You already timed in. Time out first.'; end if;
  if p_kind = 'out' and coalesce(v_last, 'out') = 'out' then raise exception 'You have not timed in today.'; end if;

  insert into public.attendance_logs (tenant_id, user_id, kind, method, work_day, latitude, longitude, accuracy_m, distance_m, client_ref)
  values (v_tenant, v_uid, p_kind, p_method, v_day, p_lat, p_lng, p_accuracy, v_dist, p_client_ref)
  returning id into v_id;

  return jsonb_build_object(
    'id', v_id,
    'kind', p_kind,
    'at', now(),
    'late', p_kind = 'in' and v_last is null and (now() at time zone 'Asia/Manila')::time > t.work_start
  );
end;
$$;

-- The signed-in person's last 7 days, newest first, plus whether they are timed in now.
create or replace function public.my_attendance(p_days integer default 7)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select jsonb_build_object(
    'timed_in', coalesce((
      select kind = 'in' from public.attendance_logs
      where user_id = auth.uid() and work_day = (now() at time zone 'Asia/Manila')::date
      order by at desc limit 1), false),
    'work_start', (select t.work_start from public.tenant_users tu join public.tenants t on t.id = tu.tenant_id where tu.user_id = auth.uid() limit 1),
    'logs', coalesce((
      select jsonb_agg(jsonb_build_object('kind', kind, 'method', method, 'at', at) order by at desc)
      from public.attendance_logs
      where user_id = auth.uid() and at >= now() - make_interval(days => greatest(1, least(coalesce(p_days, 7), 31)))), '[]'::jsonb)
  );
$$;

revoke execute on function public.attendance_punch(text, text, double precision, double precision, double precision, text, text) from public, anon;
revoke execute on function public.my_attendance(integer) from public, anon;
grant execute on function public.attendance_punch(text, text, double precision, double precision, double precision, text, text) to authenticated;
grant execute on function public.my_attendance(integer) to authenticated;
