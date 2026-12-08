-- "Cannot be installed" (PKC install flow, step 2A, 2026-12-08).
-- The technician at the site reports why the line cannot be installed (no signal, too far,
-- no line of sight...). The job goes On Hold, off every technician's list; the admins get a
-- notice and the customer is told the reason. When installing becomes possible, an admin
-- presses Reopen on the customer page and the job goes back to the technicians' Open jobs.

alter table public.repair_records
  add column if not exists hold_reason text,
  add column if not exists held_at timestamptz,
  add column if not exists held_by uuid references auth.users(id) on delete set null;

-- Technician: report that this installation cannot be done, with the reason.
create or replace function public.report_cannot_install(p_repair uuid, p_reason text)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  r public.repair_records%rowtype;
  v_reason text := btrim(coalesce(p_reason, ''));
  v_customer uuid;
  v_name text;
  v_account text;
  v_tenant uuid;
  v_tech_name text;
begin
  select * into r from public.repair_records where id = p_repair for update;
  if r.id is null or r.technician_user_id is distinct from auth.uid() then
    raise exception 'Only the technician on this job can report it.';
  end if;
  if r.job_type <> 'installation' then
    raise exception 'Only installation jobs can be reported as cannot be installed.';
  end if;
  if lower(r.status) ~ '(complete|resolved|done|fixed|cancel|hold)' then
    raise exception 'This job is already finished or on hold.';
  end if;
  if length(v_reason) < 5 then
    raise exception 'Write the reason it cannot be installed.';
  end if;
  v_reason := left(v_reason, 500);

  delete from public.repair_job_crew where repair_id = p_repair;

  -- repair_record_sync clears the technician name, phone and accepted time.
  update public.repair_records
  set technician_user_id = null,
      status = 'On Hold',
      hold_reason = v_reason,
      held_at = now(),
      held_by = auth.uid()
  where id = p_repair;

  if r.service_request_id is not null then
    update public.service_requests set status = 'On hold' where id = r.service_request_id;
  end if;

  select user_id, customer_name, account_id, tenant_id
    into v_customer, v_name, v_account, v_tenant
  from public.clients where id = r.client_id;
  select email into v_tech_name
  from public.profiles where id = auth.uid();

  insert into public.audit_log (tenant_id, client_id, changed_by_email, field_name, old_value, new_value)
  values (v_tenant, r.client_id, coalesce(v_tech_name, 'Technician'), 'installation_on_hold', r.status, 'On Hold: ' || v_reason);

  begin
    perform public.push_tenant_admins(
      v_tenant,
      'Cannot be installed',
      coalesce(v_name, 'A customer') || coalesce(' (' || v_account || ')', '') || ': ' || v_reason
        || '. Reopen it on the customer page when it can be installed.'
    );
  exception when others then null;
  end;

  if v_customer is not null then
    begin
      perform public.team_push(
        v_customer,
        'Installation on hold',
        'Our technician could not install your line yet: ' || v_reason
          || '. We will let you know once the installation is possible.'
      );
    exception when others then null;
    end;
  end if;
end;
$$;
revoke execute on function public.report_cannot_install(uuid, text) from public, anon;
grant execute on function public.report_cannot_install(uuid, text) to authenticated;

-- Admin (or dispatch staff): put an on-hold job back in the technicians' Open jobs.
create or replace function public.reopen_held_job(p_repair uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  r public.repair_records%rowtype;
  v_tenant uuid;
  v_customer uuid;
  v_name text;
  v_area text;
  v_email text;
  v_tech uuid;
begin
  select * into r from public.repair_records where id = p_repair for update;
  if r.id is null then
    raise exception 'Job not found.';
  end if;
  select tenant_id, user_id, customer_name, coalesce(nullif(btrim(area), ''), 'the customer''s address')
    into v_tenant, v_customer, v_name, v_area
  from public.clients where id = r.client_id;
  if not public.actor_is_tenant_role(auth.uid(), v_tenant, array['admin']) then
    raise exception 'Only an admin can reopen this job.';
  end if;
  if lower(r.status) <> 'on hold' then
    raise exception 'This job is not on hold.';
  end if;

  update public.repair_records
  set status = 'Pending', technician_user_id = null
  where id = p_repair;
  -- hold_reason / held_at stay as history of why it was held.

  if r.service_request_id is not null then
    update public.service_requests set status = 'For installation' where id = r.service_request_id;
  end if;

  select email into v_email from auth.users where id = auth.uid();
  insert into public.audit_log (tenant_id, client_id, changed_by_email, field_name, old_value, new_value)
  values (v_tenant, r.client_id, coalesce(v_email, 'Admin'), 'installation_reopened', 'On Hold: ' || coalesce(r.hold_reason, ''), 'Pending');

  begin
    for v_tech in
      select tu.user_id from public.tenant_users tu
      where tu.tenant_id = v_tenant and tu.role = 'technician'
    loop
      perform public.team_push(v_tech, 'Installation reopened',
        coalesce(v_name, 'A customer') || ' (' || v_area || ') can now be installed. Open Jobs to accept it.');
    end loop;
  exception when others then null;
  end;

  if v_customer is not null then
    begin
      perform public.team_push(v_customer, 'Installation back on schedule',
        'Your installation can go ahead now. A technician will contact you before visiting.');
    exception when others then null;
    end;
  end if;
end;
$$;
revoke execute on function public.reopen_held_job(uuid) from public, anon;
grant execute on function public.reopen_held_job(uuid) to authenticated;

-- Older app versions still list every unassigned job, so an on-hold job may show in their
-- Open jobs. Refuse taking it from the app until an admin reopens it.
create or replace function public.block_accept_held_job()
returns trigger
language plpgsql
as $$
begin
  if lower(coalesce(OLD.status, '')) = 'on hold'
     and NEW.technician_user_id is not null
     and current_user in ('authenticated', 'anon') then
    raise exception 'This installation is on hold. An admin must reopen it first.';
  end if;
  return NEW;
end;
$$;
drop trigger if exists repair_block_accept_held on public.repair_records;
create trigger repair_block_accept_held
  before update on public.repair_records
  for each row execute function public.block_accept_held_job();
