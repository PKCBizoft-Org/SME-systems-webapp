-- HR Phase 1, part 2: cash advances (bale).
-- Regular staff only; a person's open advances (requested + approved + released, minus what
-- finalized payrolls already took) may not pass advance_max_pct % of the MONTHLY rate (PKC: 30).
-- Repaid by payroll deductions (payroll_advance_deductions, filled by the payroll build).

create table if not exists public.cash_advances (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  amount numeric(12,2) not null check (amount > 0),
  reason text not null check (char_length(btrim(reason)) between 1 and 300),
  installments integer not null check (installments between 1 and 12),
  status text not null default 'requested'
    check (status in ('requested', 'approved', 'rejected', 'released', 'paid_off', 'cancelled')),
  requested_by uuid,
  requested_at timestamptz not null default now(),
  decided_by uuid,
  decided_at timestamptz,
  reject_reason text,
  released_by uuid,
  released_at timestamptz
);
create index if not exists cash_advances_user_idx on public.cash_advances (tenant_id, user_id, status);
alter table public.cash_advances enable row level security;
drop policy if exists cash_advances_read on public.cash_advances;
create policy cash_advances_read on public.cash_advances for select to authenticated
  using (user_id = (select auth.uid()) or public.hr_is_manager(tenant_id));
revoke insert, update, delete, truncate on public.cash_advances from anon, authenticated;
grant select on public.cash_advances to authenticated;

-- One row per advance per payroll line. finalized = the run was finalized (counts toward the balance).
-- run_id / line_id get their foreign keys in the payroll migration.
create table if not exists public.payroll_advance_deductions (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  advance_id uuid not null references public.cash_advances(id) on delete cascade,
  run_id uuid,
  line_id uuid,
  amount numeric(12,2) not null check (amount > 0),
  finalized boolean not null default false
);
create index if not exists payroll_advance_deductions_adv_idx on public.payroll_advance_deductions (advance_id) where finalized;
alter table public.payroll_advance_deductions enable row level security;
drop policy if exists payroll_advance_deductions_read on public.payroll_advance_deductions;
create policy payroll_advance_deductions_read on public.payroll_advance_deductions for select to authenticated
  using (public.hr_is_manager(tenant_id)
         or (finalized and exists (select 1 from public.cash_advances a where a.id = advance_id and a.user_id = (select auth.uid()))));
revoke insert, update, delete, truncate on public.payroll_advance_deductions from anon, authenticated;
grant select on public.payroll_advance_deductions to authenticated;

-- ------------------------------------------------------------------ helpers
create or replace function public.hr_advance_balance(p_advance uuid)
returns numeric
language sql stable security definer set search_path = public as $$
  select a.amount - coalesce((select sum(d.amount) from public.payroll_advance_deductions d
                              where d.advance_id = a.id and d.finalized), 0)
  from public.cash_advances a where a.id = p_advance;
$$;

-- What one payroll takes: an equal share, the last one takes whatever is left.
create or replace function public.hr_installment_due(p_advance uuid)
returns numeric
language sql stable security definer set search_path = public as $$
  select case
    when (select count(*) from public.payroll_advance_deductions d where d.advance_id = a.id and d.finalized) >= a.installments - 1
      then public.hr_advance_balance(a.id)
    else least(public.hr_advance_balance(a.id), round(a.amount / a.installments, 2))
  end
  from public.cash_advances a where a.id = p_advance;
$$;

create or replace function public.hr_advance_room(p_tenant uuid, p_user uuid)
returns numeric
language plpgsql stable security definer set search_path = public as $$
declare
  v_rate numeric;
  v_pct numeric;
  v_open numeric;
begin
  if not (p_user = auth.uid() or public.hr_is_manager(p_tenant) or current_user in ('service_role', 'postgres', 'supabase_admin')) then
    raise exception 'You cannot see that.';
  end if;
  select monthly_rate into v_rate from public.staff_pay where tenant_id = p_tenant and user_id = p_user;
  select coalesce(s.advance_max_pct, 30) into v_pct from public.hr_settings s where s.tenant_id = p_tenant;
  v_pct := coalesce(v_pct, 30);
  select coalesce(sum(public.hr_advance_balance(a.id)), 0) into v_open
  from public.cash_advances a
  where a.tenant_id = p_tenant and a.user_id = p_user and a.status in ('requested', 'approved', 'released');
  return greatest(0, round(coalesce(v_rate, 0) * v_pct / 100, 2) - v_open);
end;
$$;

-- Shared checks for a new advance. Returns the installments to use.
create or replace function public.hr_check_new_advance(p_tenant uuid, p_user uuid, p_amount numeric, p_reason text, p_installments int)
returns integer
language plpgsql stable security definer set search_path = public as $$
declare
  v_status text;
  v_room numeric;
  v_n integer := p_installments;
begin
  select employment_status into v_status from public.staff_pay where tenant_id = p_tenant and user_id = p_user;
  if v_status is distinct from 'regular' then
    raise exception 'Cash advances are for Regular staff only.';
  end if;
  if p_amount is null or p_amount <= 0 or p_amount <> round(p_amount, 2) then
    raise exception 'Enter a valid amount (up to 2 decimals).';
  end if;
  if nullif(btrim(coalesce(p_reason, '')), '') is null then
    raise exception 'Say what the cash advance is for.';
  end if;
  v_room := public.hr_advance_room(p_tenant, p_user);
  if p_amount > v_room then
    raise exception 'That is more than the cash advance limit. You can still ask for PHP %.', to_char(v_room, 'FM999,999,990.00');
  end if;
  if v_n is null then
    select s.advance_default_installments into v_n from public.hr_settings s where s.tenant_id = p_tenant;
    v_n := coalesce(v_n, 2);
  end if;
  if v_n < 1 or v_n > 12 then
    raise exception 'Choose 1 to 12 paydays to repay.';
  end if;
  return v_n;
end;
$$;

create or replace function public.hr_audit(p_tenant uuid, p_field text, p_old text, p_new text)
returns void
language plpgsql security definer set search_path = public as $$
declare v_email text;
begin
  select email into v_email from auth.users where id = auth.uid();
  insert into public.audit_log (tenant_id, changed_by_email, field_name, old_value, new_value)
  values (p_tenant, coalesce(v_email, 'Unknown'), p_field, p_old, p_new);
end;
$$;

create or replace function public.hr_push(p_user uuid, p_title text, p_body text)
returns void
language plpgsql security definer set search_path = public as $$
begin
  perform public.team_push(p_user, p_title, p_body);
exception when others then
  null; -- a failed push never undoes the action
end;
$$;

-- ------------------------------------------------------------------ actions
create or replace function public.hr_request_advance(p_tenant uuid, p_amount numeric, p_reason text, p_installments int default null)
returns uuid
language plpgsql security definer set search_path = public as $$
declare
  v_n integer;
  v_id uuid;
  m record;
begin
  if not public.hr_is_staff(p_tenant) then
    raise exception 'You are not staff of this business.';
  end if;
  v_n := public.hr_check_new_advance(p_tenant, auth.uid(), p_amount, p_reason, p_installments);
  insert into public.cash_advances (tenant_id, user_id, amount, reason, installments, status, requested_by)
  values (p_tenant, auth.uid(), p_amount, btrim(p_reason), v_n, 'requested', auth.uid())
  returning id into v_id;
  perform public.hr_audit(p_tenant, 'advance_requested', null, v_id::text || ' / ' || p_amount::text);
  for m in select tu.user_id from public.tenant_users tu where tu.tenant_id = p_tenant and tu.role in ('admin', 'accounting') loop
    perform public.hr_push(m.user_id, 'Cash advance request',
      format('PHP %s requested: %s', to_char(p_amount, 'FM999,999,990.00'), btrim(p_reason)));
  end loop;
  return v_id;
end;
$$;

create or replace function public.hr_create_advance(p_tenant uuid, p_user uuid, p_amount numeric, p_reason text, p_installments int default null)
returns uuid
language plpgsql security definer set search_path = public as $$
declare
  v_n integer;
  v_id uuid;
begin
  if not public.hr_is_manager(p_tenant) then
    raise exception 'Only accounting or admin staff can add a cash advance.';
  end if;
  v_n := public.hr_check_new_advance(p_tenant, p_user, p_amount, p_reason, p_installments);
  insert into public.cash_advances (tenant_id, user_id, amount, reason, installments, status, requested_by, decided_by, decided_at)
  values (p_tenant, p_user, p_amount, btrim(p_reason), v_n, 'approved', auth.uid(), auth.uid(), now())
  returning id into v_id;
  perform public.hr_audit(p_tenant, 'advance_approved', null, v_id::text || ' / ' || p_amount::text || ' (added by accounting)');
  return v_id;
end;
$$;

create or replace function public.hr_decide_advance(p_advance uuid, p_approve boolean, p_reason text default null)
returns void
language plpgsql security definer set search_path = public as $$
declare a public.cash_advances%rowtype;
begin
  select * into a from public.cash_advances where id = p_advance for update;
  if not found then raise exception 'Cash advance not found.'; end if;
  if not public.hr_is_manager(a.tenant_id) then
    raise exception 'Only accounting or admin staff can approve cash advances.';
  end if;
  if a.status <> 'requested' then raise exception 'This cash advance is already %.', a.status; end if;
  if not p_approve and nullif(btrim(coalesce(p_reason, '')), '') is null then
    raise exception 'Give a reason for rejecting it.';
  end if;
  update public.cash_advances
  set status = case when p_approve then 'approved' else 'rejected' end,
      decided_by = auth.uid(), decided_at = now(),
      reject_reason = case when p_approve then null else btrim(p_reason) end
  where id = a.id;
  perform public.hr_audit(a.tenant_id, case when p_approve then 'advance_approved' else 'advance_rejected' end,
                          'requested', a.id::text || coalesce(' / ' || btrim(p_reason), ''));
  perform public.hr_push(a.user_id,
    case when p_approve then 'Cash advance approved' else 'Cash advance not approved' end,
    case when p_approve then format('Your PHP %s cash advance was approved.', to_char(a.amount, 'FM999,999,990.00'))
         else format('Your PHP %s cash advance was not approved: %s', to_char(a.amount, 'FM999,999,990.00'), btrim(p_reason)) end);
end;
$$;

create or replace function public.hr_release_advance(p_advance uuid)
returns void
language plpgsql security definer set search_path = public as $$
declare a public.cash_advances%rowtype;
begin
  select * into a from public.cash_advances where id = p_advance for update;
  if not found then raise exception 'Cash advance not found.'; end if;
  if not public.hr_is_manager(a.tenant_id) then
    raise exception 'Only accounting or admin staff can release cash advances.';
  end if;
  if a.status <> 'approved' then raise exception 'Only an approved cash advance can be released (this one is %).', a.status; end if;
  update public.cash_advances set status = 'released', released_by = auth.uid(), released_at = now() where id = a.id;
  perform public.hr_audit(a.tenant_id, 'advance_released', 'approved', a.id::text || ' / ' || a.amount::text);
  perform public.hr_push(a.user_id, 'Cash advance released',
    format('PHP %s was released to you. It comes off your next %s payday(s).', to_char(a.amount, 'FM999,999,990.00'), a.installments));
end;
$$;

create or replace function public.hr_cancel_advance(p_advance uuid)
returns void
language plpgsql security definer set search_path = public as $$
declare a public.cash_advances%rowtype;
begin
  select * into a from public.cash_advances where id = p_advance for update;
  if not found then raise exception 'Cash advance not found.'; end if;
  if not (a.user_id = auth.uid() or public.hr_is_manager(a.tenant_id)) then
    raise exception 'You cannot cancel this cash advance.';
  end if;
  if a.status = 'released' and public.hr_is_manager(a.tenant_id)
     and not exists (select 1 from public.payroll_advance_deductions d where d.advance_id = a.id and d.finalized) then
    null; -- entered by mistake: no payslip has taken any of it yet
  elsif a.status not in ('requested', 'approved') then
    raise exception 'This cash advance is already % and cannot be cancelled.', a.status;
  end if;
  update public.cash_advances set status = 'cancelled' where id = a.id;
  perform public.hr_audit(a.tenant_id, 'advance_cancelled', a.status, a.id::text);
end;
$$;

-- ------------------------------------------------------------------ gating + grants
insert into public.feature_routes (route, feature) values
  ('/cash_advances', 'hr'), ('/payroll_advance_deductions', 'hr'),
  ('/rpc/hr_request_advance', 'hr'), ('/rpc/hr_create_advance', 'hr'), ('/rpc/hr_decide_advance', 'hr'),
  ('/rpc/hr_release_advance', 'hr'), ('/rpc/hr_cancel_advance', 'hr'), ('/rpc/hr_advance_room', 'hr'),
  ('/rpc/hr_advance_balance', 'hr')
on conflict (route) do update set feature = excluded.feature;

revoke execute on function public.hr_advance_balance(uuid), public.hr_installment_due(uuid), public.hr_advance_room(uuid, uuid),
  public.hr_check_new_advance(uuid, uuid, numeric, text, int), public.hr_audit(uuid, text, text, text), public.hr_push(uuid, text, text),
  public.hr_request_advance(uuid, numeric, text, int), public.hr_create_advance(uuid, uuid, numeric, text, int),
  public.hr_decide_advance(uuid, boolean, text), public.hr_release_advance(uuid), public.hr_cancel_advance(uuid)
  from public, anon, authenticated;
grant execute on function public.hr_advance_balance(uuid), public.hr_advance_room(uuid, uuid),
  public.hr_request_advance(uuid, numeric, text, int), public.hr_create_advance(uuid, uuid, numeric, text, int),
  public.hr_decide_advance(uuid, boolean, text), public.hr_release_advance(uuid), public.hr_cancel_advance(uuid)
  to authenticated;
grant execute on function public.hr_advance_balance(uuid), public.hr_installment_due(uuid), public.hr_advance_room(uuid, uuid),
  public.hr_check_new_advance(uuid, uuid, numeric, text, int), public.hr_audit(uuid, text, text, text), public.hr_push(uuid, text, text),
  public.hr_request_advance(uuid, numeric, text, int), public.hr_create_advance(uuid, uuid, numeric, text, int),
  public.hr_decide_advance(uuid, boolean, text), public.hr_release_advance(uuid), public.hr_cancel_advance(uuid)
  to service_role;
