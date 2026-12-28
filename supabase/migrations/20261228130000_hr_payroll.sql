-- HR Phase 1, part 4: semi-monthly payroll (1st-15th paid on the 15th, 16th-last day paid on
-- the 30th / last day of February), built in the database from attendance, cash advances and
-- tool charges. A draft can be adjusted and rebuilt; a finalized payroll is frozen.
-- Rules: docs/superpowers/specs/2026-12-13-hr-phase1-design.md section 4.

create or replace function public.hr_period_for(p_day date)
returns table (period_start date, period_end date, pay_date date)
language sql immutable as $$
  select
    case when extract(day from p_day) <= 15 then date_trunc('month', p_day)::date
         else (date_trunc('month', p_day) + interval '15 days')::date end,
    case when extract(day from p_day) <= 15 then (date_trunc('month', p_day) + interval '14 days')::date
         else (date_trunc('month', p_day) + interval '1 month' - interval '1 day')::date end,
    case when extract(day from p_day) <= 15 then (date_trunc('month', p_day) + interval '14 days')::date
         else least((date_trunc('month', p_day) + interval '29 days')::date,
                    (date_trunc('month', p_day) + interval '1 month' - interval '1 day')::date) end;
$$;

create table if not exists public.payroll_runs (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  period_start date not null,
  period_end date not null,
  pay_date date not null,
  status text not null default 'draft' check (status in ('draft', 'finalized', 'paid')),
  built_at timestamptz,
  assumed_from date,
  not_set_up uuid[] not null default '{}',
  created_by uuid,
  created_at timestamptz not null default now(),
  finalized_by uuid, finalized_at timestamptz,
  paid_by uuid, paid_at timestamptz,
  unique (tenant_id, period_start)
);

create table if not exists public.payroll_lines (
  id uuid primary key default gen_random_uuid(),
  run_id uuid not null references public.payroll_runs(id) on delete cascade,
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  monthly_rate numeric(12,2) not null default 0,
  daily_rate numeric(12,2) not null default 0,
  base numeric(12,2) not null default 0,
  not_employed_days integer not null default 0,
  not_employed_amount numeric(12,2) not null default 0,
  absent_days numeric(6,2) not null default 0,
  absent_dates date[] not null default '{}',
  absent_override numeric(6,2),
  absent_override_note text,
  absent_amount numeric(12,2) not null default 0,
  late_minutes integer not null default 0,
  late_days jsonb not null default '[]',
  late_amount numeric(12,2) not null default 0,
  undertime_minutes integer not null default 0,
  undertime_amount numeric(12,2) not null default 0,
  no_timeout_dates date[] not null default '{}',
  correction_amount numeric(12,2) not null default 0,
  correction_note text,
  advance_deduction numeric(12,2) not null default 0,
  tool_deduction numeric(12,2) not null default 0,
  earnings numeric(12,2) not null default 0,
  other_deductions numeric(12,2) not null default 0,
  gross numeric(12,2) not null default 0,
  net numeric(12,2) not null default 0,
  flags text[] not null default '{}',
  unique (run_id, user_id)
);

create table if not exists public.payroll_adjustments (
  id uuid primary key default gen_random_uuid(),
  run_id uuid not null references public.payroll_runs(id) on delete cascade,
  line_id uuid not null references public.payroll_lines(id) on delete cascade,
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  user_id uuid not null,
  kind text not null check (kind in ('earning', 'deduction')),
  label text not null check (char_length(btrim(label)) between 1 and 80),
  amount numeric(12,2) not null check (amount > 0),
  note text,
  source text not null default 'manual' check (source in ('manual', 'carry')),
  created_by uuid,
  created_at timestamptz not null default now()
);

alter table public.payroll_advance_deductions
  drop constraint if exists payroll_advance_deductions_run_fk,
  add constraint payroll_advance_deductions_run_fk foreign key (run_id) references public.payroll_runs(id) on delete cascade,
  drop constraint if exists payroll_advance_deductions_line_fk,
  add constraint payroll_advance_deductions_line_fk foreign key (line_id) references public.payroll_lines(id) on delete cascade;
alter table public.payroll_tool_deductions
  drop constraint if exists payroll_tool_deductions_run_fk,
  add constraint payroll_tool_deductions_run_fk foreign key (run_id) references public.payroll_runs(id) on delete cascade,
  drop constraint if exists payroll_tool_deductions_line_fk,
  add constraint payroll_tool_deductions_line_fk foreign key (line_id) references public.payroll_lines(id) on delete cascade;

-- Staff see only their own lines of finalized / paid payrolls, never a draft.
create or replace function public.hr_run_released(p_run uuid)
returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.payroll_runs r where r.id = p_run and r.status in ('finalized', 'paid'));
$$;

alter table public.payroll_runs enable row level security;
alter table public.payroll_lines enable row level security;
alter table public.payroll_adjustments enable row level security;
drop policy if exists payroll_runs_read on public.payroll_runs;
create policy payroll_runs_read on public.payroll_runs for select to authenticated
  using (public.hr_is_manager(tenant_id)
         or (status in ('finalized', 'paid')
             and exists (select 1 from public.payroll_lines l where l.run_id = payroll_runs.id and l.user_id = (select auth.uid()))));
drop policy if exists payroll_lines_read on public.payroll_lines;
create policy payroll_lines_read on public.payroll_lines for select to authenticated
  using (public.hr_is_manager(tenant_id) or (user_id = (select auth.uid()) and public.hr_run_released(run_id)));
drop policy if exists payroll_adjustments_read on public.payroll_adjustments;
create policy payroll_adjustments_read on public.payroll_adjustments for select to authenticated
  using (public.hr_is_manager(tenant_id) or (user_id = (select auth.uid()) and public.hr_run_released(run_id)));
revoke insert, update, delete, truncate on public.payroll_runs, public.payroll_lines, public.payroll_adjustments from anon, authenticated;
grant select on public.payroll_runs, public.payroll_lines, public.payroll_adjustments to authenticated;

-- ------------------------------------------------------------------ attendance summary
-- One person over p_from..p_to. Days after p_upto are not reached yet and count as present.
create or replace function public.hr_attendance_summary(
  p_tenant uuid, p_user uuid, p_from date, p_to date, p_upto date,
  p_rest smallint, p_hired date, p_left date, p_exempt boolean,
  out not_employed integer, out absent date[], out late_minutes integer, out late_days jsonb,
  out under_minutes integer, out no_timeout date[], out workdays integer)
language plpgsql stable security definer set search_path = public as $$
declare
  st public.hr_settings%rowtype;
  v_start time;
  d date;
  v_dow integer;
  v_in timestamptz;
  v_out timestamptz;
  v_has_in boolean;
  m integer;
  swaps date[] := '{}';
  s date;
  a date;
begin
  not_employed := 0; absent := '{}'; late_minutes := 0; late_days := '[]'; under_minutes := 0; no_timeout := '{}'; workdays := 0;
  select * into st from public.hr_settings where tenant_id = p_tenant;
  if not found then
    st.workdays := '{0,1,2,3,4,5,6}'; st.work_end := '17:00'; st.late_grace_minutes := 0;
    st.deduct_late := true; st.deduct_undertime := false;
  end if;
  select coalesce(t.work_start, '08:00') into v_start from public.tenants t where t.id = p_tenant;
  v_start := coalesce(v_start, '08:00');

  for d in select g::date from generate_series(p_from, p_to, interval '1 day') g loop
    v_dow := extract(dow from d)::int;
    continue when not (v_dow = any (st.workdays));
    continue when exists (select 1 from public.hr_holidays h where h.tenant_id = p_tenant and h.day = d);
    if v_dow <> p_rest then workdays := workdays + 1; end if;
    if (p_hired is not null and d < p_hired) or (p_left is not null and d > p_left) then
      if v_dow <> p_rest then not_employed := not_employed + 1; end if;
      continue;
    end if;
    continue when d > p_upto;
    continue when p_exempt;

    select min(l.at) filter (where l.kind = 'in'), max(l.at) filter (where l.kind = 'out'), bool_or(l.kind = 'in')
      into v_in, v_out, v_has_in
    from public.attendance_logs l
    where l.tenant_id = p_tenant and l.user_id = p_user and l.work_day = d;

    if v_dow = p_rest then
      if coalesce(v_has_in, false) then swaps := swaps || d; end if;
      continue;
    end if;
    if not coalesce(v_has_in, false) then
      absent := absent || d;
      continue;
    end if;
    if st.deduct_late then
      m := floor(extract(epoch from ((v_in at time zone 'Asia/Manila')::time - v_start)) / 60)::int - st.late_grace_minutes;
      if m > 0 then
        late_minutes := late_minutes + m;
        late_days := late_days || jsonb_build_array(jsonb_build_object('day', d, 'minutes', m));
      end if;
    end if;
    if v_out is null then
      no_timeout := no_timeout || d;
    elsif st.deduct_undertime then
      m := floor(extract(epoch from (st.work_end - (v_out at time zone 'Asia/Manila')::time)) / 60)::int;
      if m > 0 then under_minutes := under_minutes + m; end if;
    end if;
  end loop;

  -- Worked the rest day: it replaces one absence in the same Monday-Sunday week.
  foreach s in array swaps loop
    a := (select x from unnest(absent) x where date_trunc('week', x) = date_trunc('week', s) order by x limit 1);
    if a is not null then absent := array_remove(absent, a); end if;
  end loop;
end;
$$;

-- ------------------------------------------------------------------ build
create or replace function public.hr_build_run(p_run uuid)
returns void
language plpgsql security definer set search_path = public as $$
declare
  r public.payroll_runs%rowtype;
  prev public.payroll_runs%rowtype;
  pl public.payroll_lines%rowtype;
  sp record;
  sm record;
  cm record;
  ch record;
  v_annual integer;
  v_today date := public.today_ph();
  v_upto date;
  v_line uuid;
  v_override numeric;
  v_daily numeric; v_base numeric; v_ne numeric; v_abs_days numeric; v_abs numeric;
  v_late numeric; v_under numeric; v_corr numeric; v_corr_note text;
  v_earn numeric; v_other numeric; v_pre numeric; v_rem numeric; v_take numeric;
  v_tool numeric; v_adv numeric; v_flags text[]; v_short text;
begin
  select * into r from public.payroll_runs where id = p_run for update;
  if not found then raise exception 'Payroll not found.'; end if;
  if not public.hr_is_manager(r.tenant_id) then raise exception 'Only accounting or admin staff can run payroll.'; end if;
  if r.status <> 'draft' then raise exception 'Only a draft payroll can be rebuilt.'; end if;

  select coalesce(s.annual_workdays, 313) into v_annual from public.hr_settings s where s.tenant_id = r.tenant_id;
  v_annual := coalesce(v_annual, 313);
  v_upto := least(r.period_end, v_today - 1); -- today is not over yet: it counts as present
  select * into prev from public.payroll_runs
  where tenant_id = r.tenant_id and period_end = r.period_start - 1 and status in ('finalized', 'paid');

  delete from public.payroll_advance_deductions where run_id = r.id;
  delete from public.payroll_tool_deductions where run_id = r.id;
  delete from public.payroll_adjustments where run_id = r.id and source = 'carry';
  delete from public.payroll_lines l where l.run_id = r.id and not exists (
    select 1 from public.staff_pay p
    join public.tenant_users tu on tu.tenant_id = p.tenant_id and tu.user_id = p.user_id and tu.role <> 'customer'
    where p.tenant_id = r.tenant_id and p.user_id = l.user_id and p.payroll_included and p.monthly_rate > 0);

  update public.payroll_runs set built_at = now(), not_set_up = coalesce((
    select array_agg(tu.user_id order by tu.user_id) from public.tenant_users tu
    where tu.tenant_id = r.tenant_id and tu.role <> 'customer'
      and not exists (select 1 from public.staff_pay p where p.tenant_id = r.tenant_id and p.user_id = tu.user_id
                        and (p.monthly_rate > 0 or not p.payroll_included))), '{}')
  where id = r.id;

  for sp in
    select p.*, up.date_hired from public.staff_pay p
    join public.tenant_users tu on tu.tenant_id = p.tenant_id and tu.user_id = p.user_id and tu.role <> 'customer'
    left join public.user_profiles up on up.user_id = p.user_id
    where p.tenant_id = r.tenant_id and p.payroll_included and p.monthly_rate > 0
  loop
    v_daily := round(sp.monthly_rate * 12 / v_annual, 2);
    v_base := round(sp.monthly_rate / 2, 2);
    select * into sm from public.hr_attendance_summary(r.tenant_id, sp.user_id, r.period_start, r.period_end, v_upto,
                                                       sp.rest_day, sp.date_hired, sp.date_left, sp.attendance_exempt);
    -- Not employed on any workday of this cutoff (left before it, or hired after it): no line.
    if sm.workdays > 0 and sm.not_employed >= sm.workdays then
      delete from public.payroll_lines where run_id = r.id and user_id = sp.user_id;
      continue;
    end if;

    insert into public.payroll_lines (run_id, tenant_id, user_id) values (r.id, r.tenant_id, sp.user_id)
    on conflict (run_id, user_id) do nothing;
    select id, absent_override into v_line, v_override from public.payroll_lines where run_id = r.id and user_id = sp.user_id;

    -- Correction for days the previous payroll counted as present before they happened.
    v_corr := 0; v_corr_note := null;
    pl := null;
    if prev.id is not null then
      select * into pl from public.payroll_lines where run_id = prev.id and user_id = sp.user_id;
    end if;
    if prev.assumed_from is not null and pl.id is not null then
      select * into cm from public.hr_attendance_summary(r.tenant_id, sp.user_id, prev.assumed_from, prev.period_end,
                                                         least(prev.period_end, v_today - 1), sp.rest_day, sp.date_hired,
                                                         sp.date_left, sp.attendance_exempt);
      v_corr := round(cardinality(cm.absent) * pl.daily_rate + pl.daily_rate / 480 * (cm.late_minutes + cm.under_minutes), 2);
      if v_corr > 0 then
        v_corr_note := 'Previous payroll, days after it was finalized:'
          || case when cardinality(cm.absent) > 0 then ' absent ' || array_to_string(cm.absent, ', ') else '' end
          || case when cm.late_minutes > 0 then ' late ' || cm.late_minutes || ' min' else '' end
          || case when cm.under_minutes > 0 then ' undertime ' || cm.under_minutes || ' min' else '' end;
      end if;
    end if;
    -- Shortfall of the previous payroll comes off this one.
    if pl.id is not null then
      v_short := (select substring(f from 'shortfall:(.*)') from unnest(pl.flags) f where f like 'shortfall:%' limit 1);
      if v_short is not null then
        insert into public.payroll_adjustments (run_id, line_id, tenant_id, user_id, kind, label, amount, source)
        values (r.id, v_line, r.tenant_id, sp.user_id, 'deduction', 'Short from the previous payroll', v_short::numeric, 'carry');
      end if;
    end if;

    select coalesce(sum(amount) filter (where kind = 'earning'), 0), coalesce(sum(amount) filter (where kind = 'deduction'), 0)
      into v_earn, v_other
    from public.payroll_adjustments where line_id = v_line;

    v_ne := round(sm.not_employed * v_daily, 2);
    v_abs_days := coalesce(v_override, cardinality(sm.absent));
    v_abs := round(v_abs_days * v_daily, 2);
    -- Absences and days not employed never take more than the half-month salary: no day worked
    -- means nothing earned, not a debt carried to the next payroll.
    v_ne := least(v_ne, v_base);
    if v_abs_days + sm.not_employed >= sm.workdays then v_abs := v_base - v_ne; end if;
    v_abs := least(v_abs, v_base - v_ne);
    v_late := round(v_daily / 480 * sm.late_minutes, 2);
    v_under := round(v_daily / 480 * sm.under_minutes, 2);
    v_pre := v_base + v_earn - v_ne - v_abs - v_late - v_under - v_corr - v_other;
    v_flags := case when cardinality(sm.no_timeout) > 0 then array['no_timeout'] else '{}'::text[] end;
    v_tool := 0; v_adv := 0;

    if v_pre < 0 then
      v_flags := v_flags || ('shortfall:' || (-v_pre)::numeric(12,2)::text);
      v_rem := 0;
    else
      v_rem := v_pre;
      for ch in select c.id from public.tool_charges c
                where c.tenant_id = r.tenant_id and c.user_id = sp.user_id and public.hr_tool_charge_balance(c.id) > 0
                order by c.created_at loop
        v_take := least(public.hr_tool_charge_due(ch.id), v_rem);
        if v_take > 0 then
          insert into public.payroll_tool_deductions (tenant_id, charge_id, run_id, line_id, amount)
          values (r.tenant_id, ch.id, r.id, v_line, v_take);
          v_tool := v_tool + v_take; v_rem := v_rem - v_take;
        end if;
      end loop;
      for ch in select a.id from public.cash_advances a
                where a.tenant_id = r.tenant_id and a.user_id = sp.user_id and a.status = 'released'
                  and public.hr_advance_balance(a.id) > 0
                order by a.released_at loop
        v_take := least(public.hr_installment_due(ch.id), v_rem);
        if v_take > 0 then
          insert into public.payroll_advance_deductions (tenant_id, advance_id, run_id, line_id, amount)
          values (r.tenant_id, ch.id, r.id, v_line, v_take);
          v_adv := v_adv + v_take; v_rem := v_rem - v_take;
        end if;
      end loop;
    end if;

    update public.payroll_lines set
      monthly_rate = sp.monthly_rate, daily_rate = v_daily, base = v_base,
      not_employed_days = sm.not_employed, not_employed_amount = v_ne,
      absent_days = v_abs_days, absent_dates = sm.absent, absent_amount = v_abs,
      late_minutes = sm.late_minutes, late_days = sm.late_days, late_amount = v_late,
      undertime_minutes = sm.under_minutes, undertime_amount = v_under,
      no_timeout_dates = sm.no_timeout,
      correction_amount = v_corr, correction_note = v_corr_note,
      advance_deduction = v_adv, tool_deduction = v_tool,
      earnings = v_earn, other_deductions = v_other,
      gross = v_base + v_earn, net = v_rem, flags = v_flags
    where id = v_line;
  end loop;
end;
$$;

-- ------------------------------------------------------------------ actions
create or replace function public.hr_create_run(p_tenant uuid, p_period_start date)
returns uuid
language plpgsql security definer set search_path = public as $$
declare
  p record;
  v_id uuid;
begin
  if not public.hr_is_manager(p_tenant) then raise exception 'Only accounting or admin staff can run payroll.'; end if;
  if p_period_start is null or extract(day from p_period_start) not in (1, 16) then
    raise exception 'A payroll starts on the 1st or the 16th.';
  end if;
  select id into v_id from public.payroll_runs where tenant_id = p_tenant and period_start = p_period_start;
  if v_id is not null then return v_id; end if;
  select * into p from public.hr_period_for(p_period_start);
  insert into public.payroll_runs (tenant_id, period_start, period_end, pay_date, created_by)
  values (p_tenant, p.period_start, p.period_end, p.pay_date, auth.uid())
  on conflict (tenant_id, period_start) do nothing
  returning id into v_id;
  if v_id is null then
    select id into v_id from public.payroll_runs where tenant_id = p_tenant and period_start = p_period_start;
    return v_id;
  end if;
  perform public.hr_build_run(v_id);
  perform public.hr_audit(p_tenant, 'payroll_built', null, p.period_start::text || ' to ' || p.period_end::text);
  return v_id;
end;
$$;

create or replace function public.hr_draft_line(p_line uuid)
returns public.payroll_lines
language plpgsql security definer set search_path = public as $$
declare l public.payroll_lines%rowtype;
begin
  select * into l from public.payroll_lines where id = p_line;
  if not found then raise exception 'Payroll line not found.'; end if;
  if not public.hr_is_manager(l.tenant_id) then raise exception 'Only accounting or admin staff can change payroll.'; end if;
  if (select status from public.payroll_runs where id = l.run_id) <> 'draft' then
    raise exception 'Only a draft payroll can be changed. Corrections go in the next payroll.';
  end if;
  return l;
end;
$$;

create or replace function public.hr_set_absent_override(p_line uuid, p_days numeric, p_note text)
returns void
language plpgsql security definer set search_path = public as $$
declare l public.payroll_lines%rowtype;
begin
  l := public.hr_draft_line(p_line);
  if p_days is not null then
    if p_days < 0 or p_days > 16 or p_days * 2 <> round(p_days * 2) then raise exception 'Enter whole or half days.'; end if;
    if nullif(btrim(coalesce(p_note, '')), '') is null then raise exception 'Add a note saying why.'; end if;
  end if;
  update public.payroll_lines set absent_override = p_days,
         absent_override_note = case when p_days is null then null else btrim(p_note) end
  where id = l.id;
  perform public.hr_audit(l.tenant_id, 'payroll_absence_override', l.absent_days::text,
                          coalesce(p_days::text, 'cleared') || coalesce(' / ' || btrim(p_note), ''));
  perform public.hr_build_run(l.run_id);
end;
$$;

create or replace function public.hr_add_adjustment(p_line uuid, p_kind text, p_label text, p_amount numeric, p_note text default null)
returns uuid
language plpgsql security definer set search_path = public as $$
declare
  l public.payroll_lines%rowtype;
  v_id uuid;
begin
  l := public.hr_draft_line(p_line);
  if p_kind not in ('earning', 'deduction') then raise exception 'Choose earning or deduction.'; end if;
  if nullif(btrim(coalesce(p_label, '')), '') is null then raise exception 'Say what it is for.'; end if;
  if p_amount is null or p_amount <= 0 or p_amount <> round(p_amount, 2) then raise exception 'Enter a valid amount (up to 2 decimals).'; end if;
  insert into public.payroll_adjustments (run_id, line_id, tenant_id, user_id, kind, label, amount, note, created_by)
  values (l.run_id, l.id, l.tenant_id, l.user_id, p_kind, btrim(p_label), p_amount, nullif(btrim(coalesce(p_note, '')), ''), auth.uid())
  returning id into v_id;
  perform public.hr_build_run(l.run_id);
  return v_id;
end;
$$;

create or replace function public.hr_remove_adjustment(p_adjustment uuid)
returns void
language plpgsql security definer set search_path = public as $$
declare
  a public.payroll_adjustments%rowtype;
  l public.payroll_lines%rowtype;
begin
  select * into a from public.payroll_adjustments where id = p_adjustment;
  if not found then raise exception 'Not found.'; end if;
  l := public.hr_draft_line(a.line_id);
  if a.source <> 'manual' then raise exception 'This line comes from the previous payroll and cannot be removed.'; end if;
  delete from public.payroll_adjustments where id = a.id;
  perform public.hr_build_run(l.run_id);
end;
$$;

create or replace function public.hr_finalize_run(p_run uuid)
returns void
language plpgsql security definer set search_path = public as $$
declare
  r public.payroll_runs%rowtype;
  v_today date := public.today_ph();
  ln record;
begin
  select * into r from public.payroll_runs where id = p_run;
  if not found then raise exception 'Payroll not found.'; end if;
  if not public.hr_is_manager(r.tenant_id) then raise exception 'Only accounting or admin staff can finalize payroll.'; end if;
  if r.status <> 'draft' then raise exception 'This payroll is already %.', r.status; end if;
  perform public.hr_build_run(r.id); -- today's attendance, not the last build's
  update public.payroll_runs
  set status = 'finalized', finalized_by = auth.uid(), finalized_at = now(),
      assumed_from = case when v_today <= period_end then v_today end
  where id = r.id;
  update public.payroll_advance_deductions set finalized = true where run_id = r.id;
  update public.payroll_tool_deductions set finalized = true where run_id = r.id;
  update public.cash_advances a set status = 'paid_off'
  where a.status = 'released' and a.tenant_id = r.tenant_id and public.hr_advance_balance(a.id) <= 0;
  perform public.hr_audit(r.tenant_id, 'payroll_finalized', 'draft', r.period_start::text || ' to ' || r.period_end::text);
  for ln in select user_id from public.payroll_lines where run_id = r.id loop
    perform public.hr_push(ln.user_id, 'Your payslip is ready',
      format('Your payslip for %s to %s is ready in the app under My pay.', to_char(r.period_start, 'Mon FMDD'), to_char(r.period_end, 'Mon FMDD')));
  end loop;
end;
$$;

create or replace function public.hr_mark_paid(p_run uuid)
returns void
language plpgsql security definer set search_path = public as $$
declare r public.payroll_runs%rowtype;
begin
  select * into r from public.payroll_runs where id = p_run for update;
  if not found then raise exception 'Payroll not found.'; end if;
  if not public.hr_is_manager(r.tenant_id) then raise exception 'Only accounting or admin staff can change payroll.'; end if;
  if r.status <> 'finalized' then raise exception 'Only a finalized payroll can be marked paid.'; end if;
  update public.payroll_runs set status = 'paid', paid_by = auth.uid(), paid_at = now() where id = r.id;
  perform public.hr_audit(r.tenant_id, 'payroll_paid', 'finalized', r.period_start::text || ' to ' || r.period_end::text);
end;
$$;

create or replace function public.hr_delete_draft(p_run uuid, p_reason text)
returns void
language plpgsql security definer set search_path = public as $$
declare r public.payroll_runs%rowtype;
begin
  select * into r from public.payroll_runs where id = p_run for update;
  if not found then raise exception 'Payroll not found.'; end if;
  if not public.hr_is_manager(r.tenant_id) then raise exception 'Only accounting or admin staff can change payroll.'; end if;
  if r.status <> 'draft' then raise exception 'Only a draft payroll can be deleted.'; end if;
  if nullif(btrim(coalesce(p_reason, '')), '') is null then raise exception 'Give a reason for deleting it.'; end if;
  delete from public.payroll_runs where id = r.id;
  perform public.hr_audit(r.tenant_id, 'payroll_draft_deleted', r.period_start::text || ' to ' || r.period_end::text, btrim(p_reason));
end;
$$;

create or replace function public.hr_payslip(p_line uuid)
returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  l public.payroll_lines%rowtype;
  r public.payroll_runs%rowtype;
begin
  select * into l from public.payroll_lines where id = p_line;
  if not found then raise exception 'Payslip not found.'; end if;
  select * into r from public.payroll_runs where id = l.run_id;
  if not (public.hr_is_manager(l.tenant_id) or (l.user_id = auth.uid() and r.status in ('finalized', 'paid'))) then
    raise exception 'This payslip is not ready yet.';
  end if;
  return to_jsonb(l) || jsonb_build_object(
    'business', (select t.name from public.tenants t where t.id = l.tenant_id),
    'employee', (select coalesce(nullif(btrim(up.full_name), ''), u.email) from auth.users u
                 left join public.user_profiles up on up.user_id = u.id where u.id = l.user_id),
    'employee_number', (select to_jsonb(up) ->> 'employee_number' from public.user_profiles up where up.user_id = l.user_id),
    'period_start', r.period_start, 'period_end', r.period_end, 'pay_date', r.pay_date, 'status', r.status,
    'adjustments', coalesce((select jsonb_agg(jsonb_build_object('kind', a.kind, 'label', a.label, 'amount', a.amount,
                                                                 'note', a.note, 'source', a.source) order by a.created_at)
                             from public.payroll_adjustments a where a.line_id = l.id), '[]'),
    'advances', coalesce((select jsonb_agg(jsonb_build_object('reason', a.reason, 'amount', a.amount,
                                                              'balance', public.hr_advance_balance(a.id)) order by a.released_at)
                          from public.cash_advances a
                          where a.tenant_id = l.tenant_id and a.user_id = l.user_id and a.status = 'released'), '[]'));
end;
$$;

-- ------------------------------------------------------------------ gating + grants
insert into public.feature_routes (route, feature) values
  ('/payroll_runs', 'hr'), ('/payroll_lines', 'hr'), ('/payroll_adjustments', 'hr'),
  ('/rpc/hr_create_run', 'hr'), ('/rpc/hr_build_run', 'hr'), ('/rpc/hr_set_absent_override', 'hr'),
  ('/rpc/hr_add_adjustment', 'hr'), ('/rpc/hr_remove_adjustment', 'hr'), ('/rpc/hr_finalize_run', 'hr'),
  ('/rpc/hr_mark_paid', 'hr'), ('/rpc/hr_delete_draft', 'hr'), ('/rpc/hr_payslip', 'hr'), ('/rpc/hr_period_for', 'hr')
on conflict (route) do update set feature = excluded.feature;

revoke execute on function public.hr_period_for(date), public.hr_run_released(uuid),
  public.hr_attendance_summary(uuid, uuid, date, date, date, smallint, date, date, boolean),
  public.hr_build_run(uuid), public.hr_create_run(uuid, date), public.hr_draft_line(uuid),
  public.hr_set_absent_override(uuid, numeric, text), public.hr_add_adjustment(uuid, text, text, numeric, text),
  public.hr_remove_adjustment(uuid), public.hr_finalize_run(uuid), public.hr_mark_paid(uuid),
  public.hr_delete_draft(uuid, text), public.hr_payslip(uuid) from public, anon;
revoke execute on function public.hr_attendance_summary(uuid, uuid, date, date, date, smallint, date, date, boolean),
  public.hr_draft_line(uuid) from authenticated;
grant execute on function public.hr_period_for(date), public.hr_run_released(uuid),
  public.hr_build_run(uuid), public.hr_create_run(uuid, date),
  public.hr_set_absent_override(uuid, numeric, text), public.hr_add_adjustment(uuid, text, text, numeric, text),
  public.hr_remove_adjustment(uuid), public.hr_finalize_run(uuid), public.hr_mark_paid(uuid),
  public.hr_delete_draft(uuid, text), public.hr_payslip(uuid) to authenticated;
grant execute on function public.hr_period_for(date), public.hr_run_released(uuid),
  public.hr_attendance_summary(uuid, uuid, date, date, date, smallint, date, date, boolean),
  public.hr_build_run(uuid), public.hr_create_run(uuid, date), public.hr_draft_line(uuid),
  public.hr_set_absent_override(uuid, numeric, text), public.hr_add_adjustment(uuid, text, text, numeric, text),
  public.hr_remove_adjustment(uuid), public.hr_finalize_run(uuid), public.hr_mark_paid(uuid),
  public.hr_delete_draft(uuid, text), public.hr_payslip(uuid) to service_role;
