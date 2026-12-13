-- HR Phase 1, part 3: field tools (fusion splicer, cleaver, power meter, OTDR, ladder...).
-- Stockman (inventory role) or admin signs a tool out to one technician at a time and takes it
-- back. Damaged / lost returns are incidents; PKC may charge them to payroll, but only with the
-- employee's written consent and a photo of it (Labor Code: no deduction without consent).

create or replace function public.hr_is_tool_manager(p_tenant uuid)
returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.tenant_users tu
                 where tu.user_id = auth.uid() and tu.tenant_id = p_tenant and tu.role in ('admin', 'inventory', 'stockman'));
$$;

create table if not exists public.tools (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  name text not null check (char_length(btrim(name)) between 1 and 80),
  inventory_item_id uuid references public.inventory_items(id) on delete set null,
  tag_code text not null check (char_length(btrim(tag_code)) between 1 and 64),
  serial text,
  status text not null default 'available' check (status in ('available', 'out', 'damaged', 'lost', 'retired')),
  holder_user_id uuid references auth.users(id) on delete set null,
  notes text,
  created_at timestamptz not null default now(),
  unique (tenant_id, tag_code)
);
alter table public.tools enable row level security;
drop policy if exists tools_read on public.tools;
create policy tools_read on public.tools for select to authenticated using (public.hr_is_staff(tenant_id));
drop policy if exists tools_insert on public.tools;
create policy tools_insert on public.tools for insert to authenticated
  with check (public.hr_is_tool_manager(tenant_id) and status = 'available' and holder_user_id is null);
drop policy if exists tools_update on public.tools;
create policy tools_update on public.tools for update to authenticated
  using (public.hr_is_tool_manager(tenant_id)) with check (public.hr_is_tool_manager(tenant_id));
revoke insert, update, delete, truncate on public.tools from anon, authenticated;
grant select on public.tools to authenticated;
grant insert (tenant_id, name, inventory_item_id, tag_code, serial, notes) on public.tools to authenticated;
-- Status and holder change only through the functions below.
grant update (name, inventory_item_id, tag_code, serial, notes) on public.tools to authenticated;

create table if not exists public.tool_checkouts (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  tool_id uuid not null references public.tools(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  out_at timestamptz not null default now(),
  out_by uuid,
  due_at timestamptz,
  returned_at timestamptz,
  returned_to uuid,
  return_condition text check (return_condition in ('good', 'damaged', 'lost')),
  return_note text,
  return_photo_path text,
  explanation text,
  explanation_at timestamptz
);
create unique index if not exists tool_checkouts_one_open on public.tool_checkouts (tool_id) where returned_at is null;
alter table public.tool_checkouts enable row level security;
drop policy if exists tool_checkouts_read on public.tool_checkouts;
create policy tool_checkouts_read on public.tool_checkouts for select to authenticated
  using (user_id = (select auth.uid()) or public.hr_is_tool_manager(tenant_id) or public.hr_is_manager(tenant_id));
revoke insert, update, delete, truncate on public.tool_checkouts from anon, authenticated;
grant select on public.tool_checkouts to authenticated;

create table if not exists public.tool_charges (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  checkout_id uuid not null references public.tool_checkouts(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  amount numeric(12,2) not null check (amount > 0),
  installments integer not null check (installments between 1 and 12),
  consent boolean not null check (consent),
  consent_photo_path text not null,
  created_by uuid,
  created_at timestamptz not null default now(),
  cancelled_at timestamptz,
  cancelled_by uuid,
  cancel_reason text
);
-- One live charge per incident (a cancelled one can be replaced).
create unique index if not exists tool_charges_one_per_checkout on public.tool_charges (checkout_id) where cancelled_at is null;
alter table public.tool_charges enable row level security;
drop policy if exists tool_charges_read on public.tool_charges;
create policy tool_charges_read on public.tool_charges for select to authenticated
  using (user_id = (select auth.uid()) or public.hr_is_manager(tenant_id));
revoke insert, update, delete, truncate on public.tool_charges from anon, authenticated;
grant select on public.tool_charges to authenticated;

-- Filled by the payroll build, like payroll_advance_deductions (FKs to runs/lines in the payroll migration).
create table if not exists public.payroll_tool_deductions (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  charge_id uuid not null references public.tool_charges(id) on delete cascade,
  run_id uuid,
  line_id uuid,
  amount numeric(12,2) not null check (amount > 0),
  finalized boolean not null default false
);
alter table public.payroll_tool_deductions enable row level security;
drop policy if exists payroll_tool_deductions_read on public.payroll_tool_deductions;
create policy payroll_tool_deductions_read on public.payroll_tool_deductions for select to authenticated
  using (public.hr_is_manager(tenant_id)
         or (finalized and exists (select 1 from public.tool_charges c where c.id = charge_id and c.user_id = (select auth.uid()))));
revoke insert, update, delete, truncate on public.payroll_tool_deductions from anon, authenticated;
grant select on public.payroll_tool_deductions to authenticated;

-- Photos: return photos and signed-consent photos, <tenant id>/<kind>/<file>.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('hr-files', 'hr-files', false, 8388608, array['image/jpeg', 'image/png', 'image/webp'])
on conflict (id) do nothing;
drop policy if exists hr_files_insert on storage.objects;
create policy hr_files_insert on storage.objects for insert to authenticated
  with check (bucket_id = 'hr-files' and exists (
    select 1 from public.tenant_users tu
    where tu.user_id = (select auth.uid()) and tu.tenant_id::text = (storage.foldername(name))[1] and tu.role <> 'customer'));
drop policy if exists hr_files_select on storage.objects;
create policy hr_files_select on storage.objects for select to authenticated
  using (bucket_id = 'hr-files' and (
    owner = (select auth.uid())
    or exists (select 1 from public.tenant_users tu
               where tu.user_id = (select auth.uid()) and tu.tenant_id::text = (storage.foldername(name))[1]
                 and tu.role in ('admin', 'accounting', 'inventory', 'stockman'))));

-- ------------------------------------------------------------------ functions
create or replace function public.hr_tool_sign_out(p_tool uuid, p_user uuid, p_mode text, p_until date default null)
returns uuid
language plpgsql security definer set search_path = public as $$
declare
  tl public.tools%rowtype;
  v_end time;
  v_due timestamptz;
  v_id uuid;
begin
  select * into tl from public.tools where id = p_tool for update;
  if not found then raise exception 'Tool not found.'; end if;
  if not public.hr_is_tool_manager(tl.tenant_id) then
    raise exception 'Only the Stockman or an admin can sign tools out.';
  end if;
  if tl.status = 'out' then raise exception 'This tool is already out. Take it back first.'; end if;
  if tl.status <> 'available' then raise exception 'This tool is % and cannot be signed out.', tl.status; end if;
  if not exists (select 1 from public.tenant_users tu where tu.user_id = p_user and tu.tenant_id = tl.tenant_id and tu.role <> 'customer') then
    raise exception 'That person is not staff of this business.';
  end if;
  select coalesce(s.work_end, '17:00') into v_end from public.hr_settings s where s.tenant_id = tl.tenant_id;
  v_end := coalesce(v_end, '17:00');
  if p_mode = 'today' then
    v_due := (public.today_ph() + v_end) at time zone 'Asia/Manila';
  elsif p_mode = 'until' then
    if p_until is null or p_until < public.today_ph() then
      raise exception 'Choose a return date from today or later.';
    end if;
    v_due := (p_until + v_end) at time zone 'Asia/Manila';
  elsif p_mode = 'keep' then
    v_due := null;
  else
    raise exception 'Choose: back today, back by a date, or keeps it.';
  end if;
  insert into public.tool_checkouts (tenant_id, tool_id, user_id, out_by, due_at)
  values (tl.tenant_id, tl.id, p_user, auth.uid(), v_due)
  returning id into v_id;
  update public.tools set status = 'out', holder_user_id = p_user where id = tl.id;
  return v_id;
end;
$$;

create or replace function public.hr_tool_return(p_tool uuid, p_condition text, p_note text default null, p_photo_path text default null)
returns void
language plpgsql security definer set search_path = public as $$
declare
  tl public.tools%rowtype;
  co public.tool_checkouts%rowtype;
begin
  select * into tl from public.tools where id = p_tool for update;
  if not found then raise exception 'Tool not found.'; end if;
  if not public.hr_is_tool_manager(tl.tenant_id) then
    raise exception 'Only the Stockman or an admin can take tools back.';
  end if;
  select * into co from public.tool_checkouts where tool_id = tl.id and returned_at is null for update;
  if not found then raise exception 'This tool is not out.'; end if;
  if p_condition not in ('good', 'damaged', 'lost') then raise exception 'Choose good, damaged or lost.'; end if;
  if p_condition <> 'good' and nullif(btrim(coalesce(p_note, '')), '') is null and p_photo_path is null then
    raise exception 'Add a photo or a note for a damaged or lost tool.';
  end if;
  if p_photo_path is not null and p_photo_path not like tl.tenant_id::text || '/%' then
    raise exception 'That photo is not valid.';
  end if;
  update public.tool_checkouts
  set returned_at = now(), returned_to = auth.uid(), return_condition = p_condition,
      return_note = nullif(btrim(coalesce(p_note, '')), ''), return_photo_path = p_photo_path
  where id = co.id;
  update public.tools
  set status = case p_condition when 'good' then 'available' else p_condition end, holder_user_id = null
  where id = tl.id;
  if p_condition <> 'good' then
    perform public.hr_audit(tl.tenant_id, 'tool_incident', tl.tag_code, p_condition || coalesce(' / ' || btrim(p_note), ''));
    perform public.hr_push(co.user_id, 'Tool incident',
      format('%s (%s) was returned %s. Please write what happened in the app under My tools.', tl.name, tl.tag_code, p_condition));
  end if;
end;
$$;

create or replace function public.hr_tool_explain(p_checkout uuid, p_text text)
returns void
language plpgsql security definer set search_path = public as $$
declare co public.tool_checkouts%rowtype;
begin
  select * into co from public.tool_checkouts where id = p_checkout for update;
  if not found then raise exception 'Not found.'; end if;
  if co.user_id is distinct from auth.uid() then
    raise exception 'Only the technician who had the tool can explain.';
  end if;
  if co.return_condition not in ('damaged', 'lost') then raise exception 'Only a damaged or lost tool needs an explanation.'; end if;
  if nullif(btrim(coalesce(p_text, '')), '') is null then raise exception 'Write what happened.'; end if;
  update public.tool_checkouts set explanation = left(btrim(p_text), 1000), explanation_at = now() where id = co.id;
end;
$$;

create or replace function public.hr_tool_charge(p_checkout uuid, p_amount numeric, p_installments int, p_consent boolean, p_consent_photo text)
returns uuid
language plpgsql security definer set search_path = public as $$
declare
  co public.tool_checkouts%rowtype;
  v_id uuid;
begin
  select * into co from public.tool_checkouts where id = p_checkout;
  if not found then raise exception 'Not found.'; end if;
  if not public.hr_is_manager(co.tenant_id) then
    raise exception 'Only accounting or admin staff can charge a tool to payroll.';
  end if;
  if co.return_condition is null or co.return_condition not in ('damaged', 'lost') then
    raise exception 'Only a damaged or lost tool can be charged.';
  end if;
  if p_consent is not true then
    raise exception 'The employee must have agreed in writing before any pay deduction.';
  end if;
  if p_consent_photo is null or p_consent_photo not like co.tenant_id::text || '/%' then
    raise exception 'Attach a photo of the signed agreement.';
  end if;
  if p_amount is null or p_amount <= 0 or p_amount <> round(p_amount, 2) then
    raise exception 'Enter a valid amount (up to 2 decimals).';
  end if;
  if p_installments is null or p_installments < 1 or p_installments > 12 then
    raise exception 'Choose 1 to 12 paydays.';
  end if;
  perform 1 from public.tool_checkouts where id = co.id for update;
  if exists (select 1 from public.tool_charges c where c.checkout_id = co.id and c.cancelled_at is null) then
    raise exception 'This incident is already charged. Cancel that charge first to change it.';
  end if;
  insert into public.tool_charges (tenant_id, checkout_id, user_id, amount, installments, consent, consent_photo_path, created_by)
  values (co.tenant_id, co.id, co.user_id, p_amount, p_installments, true, p_consent_photo, auth.uid())
  returning id into v_id;
  perform public.hr_audit(co.tenant_id, 'tool_charged', co.id::text, p_amount::text || ' over ' || p_installments || ' payday(s)');
  return v_id;
end;
$$;

create or replace function public.hr_tool_charge_balance(p_charge uuid)
returns numeric
language sql stable security definer set search_path = public as $$
  select case when c.cancelled_at is not null then 0
    else c.amount - coalesce((select sum(d.amount) from public.payroll_tool_deductions d
                              where d.charge_id = c.id and d.finalized), 0) end
  from public.tool_charges c where c.id = p_charge;
$$;

-- Cancel a charge entered by mistake: nothing more comes off pay. Amounts already taken
-- on finalized payslips stay (give them back as an earning on the next payroll if needed).
create or replace function public.hr_cancel_tool_charge(p_charge uuid, p_reason text)
returns void
language plpgsql security definer set search_path = public as $$
declare c public.tool_charges%rowtype;
begin
  select * into c from public.tool_charges where id = p_charge for update;
  if not found then raise exception 'Charge not found.'; end if;
  if not public.hr_is_manager(c.tenant_id) then raise exception 'Only accounting or admin staff can cancel a tool charge.'; end if;
  if c.cancelled_at is not null then raise exception 'This charge is already cancelled.'; end if;
  if nullif(trim(coalesce(p_reason, '')), '') is null then raise exception 'Give a reason for cancelling the charge.'; end if;
  update public.tool_charges set cancelled_at = now(), cancelled_by = auth.uid(), cancel_reason = trim(p_reason) where id = c.id;
  perform public.hr_audit(c.tenant_id, 'tool_charge_cancelled', c.amount::text, trim(p_reason));
end;
$$;

create or replace function public.hr_tool_charge_due(p_charge uuid)
returns numeric
language sql stable security definer set search_path = public as $$
  select case
    when (select count(*) from public.payroll_tool_deductions d where d.charge_id = c.id and d.finalized) >= c.installments - 1
      then public.hr_tool_charge_balance(c.id)
    else least(public.hr_tool_charge_balance(c.id), round(c.amount / c.installments, 2))
  end
  from public.tool_charges c where c.id = p_charge;
$$;

-- Retire / mark lost or found again; never while the tool is out.
create or replace function public.hr_tool_set_status(p_tool uuid, p_status text)
returns void
language plpgsql security definer set search_path = public as $$
declare tl public.tools%rowtype;
begin
  select * into tl from public.tools where id = p_tool for update;
  if not found then raise exception 'Tool not found.'; end if;
  if not public.hr_is_tool_manager(tl.tenant_id) then raise exception 'Only the Stockman or an admin can change a tool.'; end if;
  if tl.status = 'out' then raise exception 'Take the tool back first.'; end if;
  if p_status not in ('available', 'damaged', 'lost', 'retired') then raise exception 'Unknown status.'; end if;
  update public.tools set status = p_status where id = tl.id;
end;
$$;

create or replace function public.hr_overdue_tools(p_tenant uuid)
returns table (tool_id uuid, name text, tag_code text, holder_name text, due_at timestamptz)
language plpgsql stable security definer set search_path = public as $$
begin
  if not (public.hr_is_tool_manager(p_tenant) or public.hr_is_manager(p_tenant)
          or current_user in ('service_role', 'postgres', 'supabase_admin')) then
    raise exception 'You cannot see that.';
  end if;
  return query
    select t.id, t.name, t.tag_code,
           coalesce(nullif(btrim(up.full_name), ''), u.email)::text, c.due_at
    from public.tool_checkouts c
    join public.tools t on t.id = c.tool_id
    left join public.user_profiles up on up.user_id = c.user_id
    left join auth.users u on u.id = c.user_id
    where c.tenant_id = p_tenant and c.returned_at is null and c.due_at is not null and c.due_at < now()
    order by c.due_at;
end;
$$;

-- ------------------------------------------------------------------ gating + grants
insert into public.feature_routes (route, feature) values
  ('/tools', 'hr'), ('/tool_checkouts', 'hr'), ('/tool_charges', 'hr'), ('/payroll_tool_deductions', 'hr'),
  ('/rpc/hr_tool_sign_out', 'hr'), ('/rpc/hr_tool_return', 'hr'), ('/rpc/hr_tool_explain', 'hr'),
  ('/rpc/hr_tool_charge', 'hr'), ('/rpc/hr_tool_charge_balance', 'hr'), ('/rpc/hr_tool_set_status', 'hr'),
  ('/rpc/hr_overdue_tools', 'hr'), ('/rpc/hr_cancel_tool_charge', 'hr')
on conflict (route) do update set feature = excluded.feature;

revoke execute on function public.hr_is_tool_manager(uuid), public.hr_tool_sign_out(uuid, uuid, text, date),
  public.hr_tool_return(uuid, text, text, text), public.hr_tool_explain(uuid, text),
  public.hr_tool_charge(uuid, numeric, int, boolean, text), public.hr_tool_charge_balance(uuid), public.hr_tool_charge_due(uuid),
  public.hr_tool_set_status(uuid, text), public.hr_overdue_tools(uuid), public.hr_cancel_tool_charge(uuid, text) from public, anon;
grant execute on function public.hr_is_tool_manager(uuid), public.hr_tool_sign_out(uuid, uuid, text, date),
  public.hr_tool_return(uuid, text, text, text), public.hr_tool_explain(uuid, text),
  public.hr_tool_charge(uuid, numeric, int, boolean, text), public.hr_tool_charge_balance(uuid),
  public.hr_tool_set_status(uuid, text), public.hr_overdue_tools(uuid), public.hr_cancel_tool_charge(uuid, text) to authenticated, service_role;
revoke execute on function public.hr_tool_charge_due(uuid) from authenticated;
grant execute on function public.hr_tool_charge_due(uuid) to service_role;
