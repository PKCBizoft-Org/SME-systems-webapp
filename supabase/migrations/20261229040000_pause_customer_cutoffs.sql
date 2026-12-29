-- A business can pause automatic cut-offs of its own customers for up to 7 days (Accounting page).
-- While paused: nobody new is marked for disconnection and nobody is terminated. Bills, reminders,
-- payments and reconnections go on as usual.
-- Also: run_billing_automation told customers of a held business (locked, or paused) every morning that
-- they were disconnected or terminated, and logged it, although the hold had stopped it. Now it skips them.

alter table public.tenants add column if not exists cutoff_paused_until timestamptz;

create or replace function public.customer_cutoffs_paused(p_tenant uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce((select t.cutoff_paused_until > now() from public.tenants t where t.id = p_tenant), false);
$$;
revoke execute on function public.customer_cutoffs_paused(uuid) from public, anon, authenticated;

-- Same as before, plus the pause.
create or replace function public.business_hold_customer_automation() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null and new.tenant_id is not null
     and (public.tenant_automation_paused(new.tenant_id) or public.customer_cutoffs_paused(new.tenant_id)) then
    if coalesce(new.disconnection_flag, false) and not coalesce(old.disconnection_flag, false) then
      new.disconnection_flag := old.disconnection_flag;
      new.disconnection_flagged_at := old.disconnection_flagged_at;
    end if;
    if lower(coalesce(new.installation_status, '')) = 'terminated'
       and lower(coalesce(old.installation_status, '')) <> 'terminated' then
      new.installation_status := old.installation_status;
    end if;
  end if;
  return new;
end;
$$;

-- Add one condition to the two cut-off steps of the morning run, leaving the rest of the function alone.
do $patch$
declare
  v_def text := pg_get_functiondef('public.run_billing_automation(integer)'::regprocedure);
  v_flag constant text := 'where c.disconnection_flag = false';
  v_gone constant text := 'where lower(coalesce(c.installation_status, '''')) <> ''terminated''';
  v_skip constant text := ' and not public.tenant_automation_paused(c.tenant_id) and not public.customer_cutoffs_paused(c.tenant_id)';
begin
  if position('customer_cutoffs_paused' in v_def) > 0 then return; end if;
  if (length(v_def) - length(replace(v_def, v_flag, ''))) <> length(v_flag)
     or (length(v_def) - length(replace(v_def, v_gone, ''))) <> length(v_gone) then
    raise exception 'run_billing_automation is not the expected version';
  end if;
  execute replace(replace(v_def, v_flag, v_flag || v_skip), v_gone, v_gone || v_skip);
end;
$patch$;

-- The router job exists only in the live database. A pause stops new suspensions; reconnections go on.
do $patch$
declare
  v_oid oid := to_regprocedure('billing_router.candidates(uuid,uuid)');
  v_def text;
  v_old constant text := 'and not public.tenant_automation_paused(e.tenant_id)';
begin
  if v_oid is null then return; end if;
  v_def := pg_get_functiondef(v_oid);
  if position('customer_cutoffs_paused' in v_def) > 0 then return; end if;
  if (length(v_def) - length(replace(v_def, v_old, ''))) <> length(v_old) then
    raise exception 'billing_router.candidates is not the expected version';
  end if;
  execute replace(v_def, v_old, v_old || ' and not (c.disconnection_flag and public.customer_cutoffs_paused(e.tenant_id))');
end;
$patch$;

-- For the Accounting page: the pause, and how many customers the next morning run would cut off.
create or replace function public.cutoff_status_as(p_actor uuid)
returns table (tenant_id uuid, business text, paused_until timestamptz, due_now bigint, can_change boolean)
language sql stable security definer set search_path = public as $$
  select t.id, t.name, case when t.cutoff_paused_until > now() then t.cutoff_paused_until end,
         (select count(*) from public.clients c
          where c.tenant_id = t.id and not coalesce(c.disconnection_flag, false)
            and lower(coalesce(c.installation_status, '')) <> 'terminated'
            and exists (select 1 from public.billing_balances b
                        where b.client_id = c.id and not b.closed and b.balance > 0
                          and coalesce(b.disconnect_date, b.due_date + 5) <= public.today_ph()
                                + case when (now() at time zone 'Asia/Manila')::time < '08:10' then 0 else 1 end
                          and (coalesce(b.disconnect_date, b.due_date + 5) <= public.today_ph() - 3
                               or coalesce(b.pending_review, 0) < b.balance))),
         bool_or(lower(tu.role) = 'admin')
  from public.tenant_users tu join public.tenants t on t.id = tu.tenant_id
  where tu.user_id = p_actor and lower(tu.role) in ('admin', 'accounting')
    and not public.tenant_is_locked(t.id)
  group by t.id, t.name, t.cutoff_paused_until
  order by t.name;
$$;

-- p_resume: the date cut-offs start again (its 8:10 AM run cuts off normally). Null = start again now.
create or replace function public.set_cutoff_pause_as(p_actor uuid, p_tenant uuid, p_resume date)
returns timestamptz language plpgsql security definer set search_path = public as $$
declare
  v_old timestamptz;
  v_new timestamptz;
begin
  if not exists (select 1 from public.tenant_users tu
                 where tu.user_id = p_actor and tu.tenant_id = p_tenant and lower(tu.role) = 'admin')
     or public.tenant_is_locked(p_tenant) then
    raise exception 'Only an admin can pause cut-offs.' using errcode = '42501';
  end if;
  if p_resume is not null and p_resume not between public.today_ph() + 1 and public.today_ph() + 7 then
    raise exception 'Choose a date from tomorrow up to 7 days from now.' using errcode = '22023';
  end if;
  v_new := p_resume::timestamp at time zone 'Asia/Manila';
  select t.cutoff_paused_until into v_old from public.tenants t where t.id = p_tenant for update;
  update public.tenants set cutoff_paused_until = v_new where id = p_tenant;
  insert into public.audit_log (tenant_id, changed_by_email, field_name, old_value, new_value)
  values (p_tenant, (select u.email from auth.users u where u.id = p_actor), 'automatic_cutoffs',
          case when v_old > now() then 'Paused until ' || to_char(v_old at time zone 'Asia/Manila', 'Mon FMDD, YYYY') else 'On' end,
          case when v_new is not null then 'Paused until ' || to_char(p_resume, 'Mon FMDD, YYYY') else 'On' end);
  return v_new;
end;
$$;
revoke execute on function public.cutoff_status_as(uuid), public.set_cutoff_pause_as(uuid, uuid, date) from public, anon, authenticated;
grant execute on function public.cutoff_status_as(uuid), public.set_cutoff_pause_as(uuid, uuid, date) to service_role;
