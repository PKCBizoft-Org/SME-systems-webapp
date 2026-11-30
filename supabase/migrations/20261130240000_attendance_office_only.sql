-- PKC (2026-11-30): time in / time out always at the office. Field time-ins are
-- refused (older app versions still show that option), so only the office QR with
-- GPS near the office counts.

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
  if p_kind not in ('in', 'out') then raise exception 'Choose time in or time out.'; end if;
  if p_method is distinct from 'qr' then
    raise exception 'Time in and time out are done at the office: scan the office QR. Update the app if it still shows a field option.';
  end if;
  if p_lat is null or p_lng is null or abs(p_lat) > 90 or abs(p_lng) > 180 then
    raise exception 'Turn on location (GPS) to time in or out.';
  end if;

  if p_client_ref is not null then
    select id into v_id from public.attendance_logs where client_ref = p_client_ref and user_id = v_uid;
    if v_id is not null then return jsonb_build_object('id', v_id, 'repeat', true); end if;
  end if;

  select * into t from public.tenants where id = v_tenant;

  if p_qr is distinct from ('PKCATT1:' || v_tenant::text || ':' || (select q.token from public.attendance_qr q where q.tenant_id = v_tenant)) then
    raise exception 'This is not your office QR code, or it was replaced. Ask your admin for the new one.';
  end if;
  if t.office_lat is null or t.office_lng is null then
    raise exception 'The office location is not set yet. Ask your admin to set it in HR > Attendance.';
  end if;
  v_dist := public.geo_distance_m(p_lat, p_lng, t.office_lat, t.office_lng);
  if v_dist > t.office_radius_m then
    raise exception 'You are about % m from the office. Time in and time out only work at the office.', round(v_dist);
  end if;

  select kind into v_last from public.attendance_logs
  where user_id = v_uid and work_day = v_day order by at desc limit 1;
  if p_kind = 'in' and v_last = 'in' then raise exception 'You already timed in. Time out first.'; end if;
  if p_kind = 'out' and coalesce(v_last, 'out') = 'out' then raise exception 'You have not timed in today.'; end if;

  insert into public.attendance_logs (tenant_id, user_id, kind, method, at, work_day, latitude, longitude, accuracy_m, distance_m, client_ref)
  values (v_tenant, v_uid, p_kind, 'qr', clock_timestamp(), v_day, p_lat, p_lng, p_accuracy, v_dist, p_client_ref)
  returning id into v_id;

  return jsonb_build_object(
    'id', v_id,
    'kind', p_kind,
    'at', now(),
    'late', p_kind = 'in' and v_last is null and (now() at time zone 'Asia/Manila')::time > t.work_start
  );
end;
$$;
