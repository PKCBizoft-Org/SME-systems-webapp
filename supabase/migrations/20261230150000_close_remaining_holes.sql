-- Second security pass, 2026-12-30. Each block closes a hole that was proven on the live
-- database inside a rolled-back transaction, or read directly from the code.

-- 1. Technician map: an admin of ANY business could read every business's technician locations.
--    The check is a function because a login can only see its own row in tenant_users.
create or replace function public.is_admin_of_technician(p_tech uuid)
returns boolean
language sql stable security definer set search_path = public
as $$
  select exists (
    select 1
    from public.tenant_users me
    join public.tenant_users tech on tech.tenant_id = me.tenant_id
    where me.user_id = auth.uid() and me.role = 'admin'
      and tech.user_id = p_tech and tech.role = 'technician'
  );
$$;
revoke all on function public.is_admin_of_technician(uuid) from public, anon;
grant execute on function public.is_admin_of_technician(uuid) to authenticated, service_role;
drop policy if exists "admins read technician locations" on public.technician_locations;
create policy "admins read technician locations" on public.technician_locations
for select to authenticated using (public.is_admin_of_technician(user_id));

-- 2. Contact card of the technicians, for the customer's own business only. The app used to read
--    whole profile rows, which also carry birthday, home address and staff number.
create or replace function public.customer_technicians()
returns table (user_id uuid, full_name text, mobile_number text, email text)
language sql stable security definer set search_path = public
as $$
  select tu.user_id, nullif(btrim(up.full_name), ''), nullif(btrim(up.mobile_number), ''), u.email::text
  from public.tenant_users tu
  join auth.users u on u.id = tu.user_id
  left join public.user_profiles up on up.user_id = tu.user_id
  where tu.role = 'technician'
    and tu.tenant_id in (
      select c.tenant_id from public.clients c
      where c.user_id = auth.uid() and c.removed_at is null
    )
  order by coalesce(nullif(btrim(up.full_name), ''), u.email::text);
$$;
revoke all on function public.customer_technicians() from public, anon;
grant execute on function public.customer_technicians() to authenticated, service_role;

-- 3. Jobs: a technician could move a job to another customer and write the arrival time,
--    finish time or customer signature by hand. The app only ever writes the columns below;
--    the rest is written by check_in_arrival, sign_off_job and the job triggers.
--    The name starts with "aa_" so it runs before the triggers that fill in the other columns.
-- Used by the guard below and by the photo rule in 6. It only answers "is the caller an admin of this
-- customer's business", so a signed-in user may call it.
grant execute on function public.actor_is_client_admin(uuid) to authenticated;
create or replace function public.guard_technician_job_update()
returns trigger
language plpgsql set search_path = public
as $$
declare
  editable constant text[] := array['technician_user_id', 'status', 'resolution', 'checklist', 'latitude', 'longitude'];
begin
  if current_user in ('authenticated', 'anon')
     and (to_jsonb(NEW) - editable) is distinct from (to_jsonb(OLD) - editable)
     and not public.actor_is_client_admin(OLD.client_id) then
    raise exception 'Technicians can only change the job status, notes, checklist and location.';
  end if;
  return NEW;
end;
$$;
revoke all on function public.guard_technician_job_update() from public, anon, authenticated;
drop trigger if exists aa_guard_technician_job_update on public.repair_records;
create trigger aa_guard_technician_job_update before update on public.repair_records
for each row execute function public.guard_technician_job_update();

-- 4. Requests: a customer could file a request that was already "Completed" or "Approved".
create or replace function public.guard_service_request_insert()
returns trigger
language plpgsql set search_path = public
as $$
begin
  if current_user in ('authenticated', 'anon') and not public.user_is_global_admin() then
    if NEW.request_type = 'plan_change' then
      raise exception 'Plan changes are requested from the Plan & Bills screen.';
    end if;
    if NEW.reviewed_by is not null or NEW.reviewed_at is not null or NEW.review_note is not null
       or NEW.payment_mode = 'Approval' or NEW.effective_at is not null then
      raise exception 'These request details are set by staff.';
    end if;
    NEW.status := 'Pending';
  end if;
  return NEW;
end;
$$;

-- 5. Profiles: the email column is a copy of the login email and is written into the history log,
--    so a signed-in user must not be able to put another person's email there.
create or replace function public.guard_profile_role()
returns trigger
language plpgsql set search_path = public
as $$
begin
  if current_user in ('authenticated', 'anon') and not public.user_is_global_admin() then
    if NEW.role is distinct from OLD.role then
      raise exception 'You cannot change your own role.';
    end if;
    if NEW.email is distinct from OLD.email then
      raise exception 'Your email is changed from your account settings.';
    end if;
  end if;
  return NEW;
end;
$$;

-- 6. Job photos: any staff login (a collector too) could delete the proof photos of any customer.
--    Now only an admin of that business, or the person who uploaded the file (failed-upload cleanup).
drop policy if exists tenant_isolation_client_media_delete on storage.objects;
create policy tenant_isolation_client_media_delete on storage.objects
for delete to authenticated
using (bucket_id = 'client-media' and exists (
  select 1
  from public.clients c
  join public.tenant_users tu on tu.tenant_id = c.tenant_id
  where c.id::text = (storage.foldername(objects.name))[2]
    and tu.user_id = (select auth.uid())
    and (tu.role = 'admin' or objects.owner = (select auth.uid()))
));
drop policy if exists tenant_isolation_delete on public.repair_photos;
create policy tenant_isolation_delete on public.repair_photos
for delete to authenticated
using (exists (
  select 1 from public.repair_records rr
  where rr.id = repair_photos.repair_id and public.actor_is_client_admin(rr.client_id)
));

-- 7. Emailed 6-digit codes. Wrong tries were counted by reading the number and writing it back, so
--    many guesses sent at the same moment all counted as one; and a new code (with 5 fresh tries)
--    could be asked for every 30 seconds without end. Both are now counted inside the database.
alter table public.signup_codes
  add column if not exists sends integer not null default 1,
  add column if not exists window_started_at timestamptz not null default now();
alter table public.staff_email_codes
  add column if not exists sends integer not null default 1,
  add column if not exists window_started_at timestamptz not null default now();

-- p_purpose null = customer sign-up / password reset code, otherwise the staff code of that purpose.
-- Returns {ok, again} or {ok: false, reason: 'wait' | 'limit'}.
create or replace function public.start_email_code(p_user uuid, p_purpose text, p_hash text)
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  v_max constant integer := 6;
  v_last timestamptz;
  v_sends integer;
  v_done uuid;
begin
  if p_purpose is null then
    select created_at into v_last from public.signup_codes where user_id = p_user;
    insert into public.signup_codes as s (user_id, code_hash, expires_at, attempts, created_at, sends, window_started_at)
    values (p_user, p_hash, now() + interval '10 minutes', 0, now(), 1, now())
    on conflict (user_id) do update set
      code_hash = excluded.code_hash, expires_at = excluded.expires_at, attempts = 0, created_at = now(),
      sends = case when s.window_started_at <= now() - interval '1 hour' then 1 else s.sends + 1 end,
      window_started_at = case when s.window_started_at <= now() - interval '1 hour' then now() else s.window_started_at end
    where s.created_at <= now() - interval '30 seconds'
      and (s.window_started_at <= now() - interval '1 hour' or s.sends < v_max)
    returning s.user_id into v_done;
    if v_done is null then
      select sends into v_sends from public.signup_codes
      where user_id = p_user and window_started_at > now() - interval '1 hour';
    end if;
  else
    select created_at into v_last from public.staff_email_codes where user_id = p_user and purpose = p_purpose;
    insert into public.staff_email_codes as s (user_id, purpose, code_hash, expires_at, attempts, created_at, sends, window_started_at)
    values (p_user, p_purpose, p_hash, now() + interval '10 minutes', 0, now(), 1, now())
    on conflict (user_id, purpose) do update set
      code_hash = excluded.code_hash, expires_at = excluded.expires_at, attempts = 0, created_at = now(),
      sends = case when s.window_started_at <= now() - interval '1 hour' then 1 else s.sends + 1 end,
      window_started_at = case when s.window_started_at <= now() - interval '1 hour' then now() else s.window_started_at end
    where s.created_at <= now() - interval '30 seconds'
      and (s.window_started_at <= now() - interval '1 hour' or s.sends < v_max)
    returning s.user_id into v_done;
    if v_done is null then
      select sends into v_sends from public.staff_email_codes
      where user_id = p_user and purpose = p_purpose and window_started_at > now() - interval '1 hour';
    end if;
  end if;

  if v_done is null then
    return jsonb_build_object('ok', false, 'reason', case when coalesce(v_sends, 0) >= v_max then 'limit' else 'wait' end);
  end if;
  return jsonb_build_object('ok', true, 'again', coalesce(v_last > now() - interval '10 minutes', false));
end;
$$;

-- Uses up one of the 5 tries BEFORE the code is compared. Returns {hash} or {reason: 'expired' | 'locked'}.
create or replace function public.take_email_code_attempt(p_user uuid, p_purpose text)
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  v_hash text;
  v_live boolean;
begin
  if p_purpose is null then
    update public.signup_codes set attempts = attempts + 1
    where user_id = p_user and attempts < 5 and expires_at > now()
    returning code_hash into v_hash;
    if v_hash is null then
      select expires_at > now() into v_live from public.signup_codes where user_id = p_user;
    end if;
  else
    update public.staff_email_codes set attempts = attempts + 1
    where user_id = p_user and purpose = p_purpose and attempts < 5 and expires_at > now()
    returning code_hash into v_hash;
    if v_hash is null then
      select expires_at > now() into v_live from public.staff_email_codes where user_id = p_user and purpose = p_purpose;
    end if;
  end if;
  if v_hash is not null then
    return jsonb_build_object('hash', v_hash);
  end if;
  return jsonb_build_object('reason', case when coalesce(v_live, false) then 'locked' else 'expired' end);
end;
$$;
revoke all on function public.start_email_code(uuid, text, text) from public, anon, authenticated;
revoke all on function public.take_email_code_attempt(uuid, text) from public, anon, authenticated;
grant execute on function public.start_email_code(uuid, text, text) to service_role;
grant execute on function public.take_email_code_attempt(uuid, text) to service_role;

-- 8. HR: the remaining balance of a cash advance or tool charge could be read by any login that had
--    its id. Now only the employee, HR managers and the server.
create or replace function public.hr_advance_balance(p_advance uuid)
returns numeric
language sql stable security definer set search_path = public
as $$
  select a.amount - coalesce((select sum(d.amount) from public.payroll_advance_deductions d
                              where d.advance_id = a.id and d.finalized), 0)
  from public.cash_advances a
  where a.id = p_advance
    and (auth.uid() is null or a.user_id = auth.uid() or public.hr_is_manager(a.tenant_id));
$$;
create or replace function public.hr_tool_charge_balance(p_charge uuid)
returns numeric
language sql stable security definer set search_path = public
as $$
  select case when c.cancelled_at is not null then 0
    else c.amount - coalesce((select sum(d.amount) from public.payroll_tool_deductions d
                              where d.charge_id = c.id and d.finalized), 0) end
  from public.tool_charges c
  where c.id = p_charge
    and (auth.uid() is null or c.user_id = auth.uid() or public.hr_is_manager(c.tenant_id));
$$;

-- 9. Helper functions without a fixed search_path (Supabase security advisor).
do $$
declare f record;
begin
  for f in
    select p.oid::regprocedure as sig from pg_proc p
    where p.pronamespace = 'public'::regnamespace
      and p.proname in ('feature_catalog', 'geo_distance_m', 'block_accept_held_job', 'inventory_is_serial_category',
                        'inventory_clean_serials', 'purok_number', 'hr_period_for')
  loop
    execute format('alter function %s set search_path = public', f.sig);
  end loop;
end $$;
