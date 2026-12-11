-- Delete with history (PKC 2026-12-11). Every delete keeps the whole row in
-- deleted_records with who / when / why; the row itself leaves every normal view and
-- every total. Admins delete anything (the server checks their admin password first and
-- passes p_admin_checked); other staff only their own entries from the last 24 hours,
-- and never money that was remitted, receipted, approved or paid out. Admins can restore.
-- Called only by the server (service role).

create table if not exists public.deleted_records (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  table_name text not null,
  record_id uuid not null,
  label text,
  snapshot jsonb not null,
  related jsonb not null default '[]'::jsonb,
  reason text not null check (reason in ('test', 'mistake', 'duplicate', 'other')),
  note text,
  deleted_by uuid,
  deleted_by_email text,
  deleted_by_role text,
  deleted_at timestamptz not null default now(),
  restored_at timestamptz,
  restored_by_email text
);
create index if not exists deleted_records_tenant_time on public.deleted_records (tenant_id, deleted_at desc);

alter table public.deleted_records enable row level security;
revoke all on public.deleted_records from anon, authenticated;
grant select on public.deleted_records to authenticated;
drop policy if exists deleted_records_read on public.deleted_records;
create policy deleted_records_read on public.deleted_records for select to authenticated
  using (exists (select 1 from public.tenant_users tu
                 where tu.user_id = auth.uid() and tu.tenant_id = deleted_records.tenant_id
                   and tu.role in ('admin', 'accounting')));

-- Put a saved row back exactly as it was, without running the table's own triggers
-- (no repeat SMS, push, plan activation or install job).
create or replace function public.deleted_records_reinsert(p_table text, p_snap jsonb)
returns void language plpgsql security definer set search_path to 'public' as $$
begin
  execute format('alter table public.%I disable trigger user', p_table);
  execute format('insert into public.%I select * from jsonb_populate_record(null::public.%I, $1)', p_table, p_table)
    using p_snap;
  execute format('alter table public.%I enable trigger user', p_table);
end;
$$;

-- Re-compute what a bill's payments decide: its status and the customer's disconnection flag.
create or replace function public.deleted_records_recompute(p_bill uuid, p_client uuid)
returns void language plpgsql security definer set search_path to 'public' as $$
begin
  if p_bill is not null and exists (select 1 from public.billing where id = p_bill) then
    perform public.recalculate_billing_status(p_bill);
  end if;
  if p_client is not null and to_regprocedure('public.refresh_disconnection_flag(uuid)') is not null then
    execute 'select public.refresh_disconnection_flag($1)' using p_client;
  end if;
end;
$$;

create or replace function public.delete_record_as(
  p_actor uuid, p_table text, p_id uuid, p_reason text, p_note text, p_admin_checked boolean default false)
returns jsonb language plpgsql security definer set search_path to 'public' as $$
declare
  v_reason text := lower(btrim(coalesce(p_reason, '')));
  v_note text := nullif(btrim(coalesce(p_note, '')), '');
  snap jsonb;
  v_tenant uuid;
  v_role text;
  v_email text;
  v_owner text;          -- column holding who made the entry
  v_recent boolean;      -- made in the last 24 hours
  v_admin_only text;     -- why only an admin may delete it (null = staff may)
  v_label text;
  v_related jsonb := '[]'::jsonb;
  v_log uuid;
  v_n integer;
begin
  if v_reason not in ('test', 'mistake', 'duplicate', 'other') or (v_reason = 'other' and v_note is null) then
    raise exception 'Choose a reason (and write a note for Other).';
  end if;
  if p_table not in ('payments', 'payment_submissions', 'expenses', 'cash_movements',
                     'collector_remittances', 'collection_visits', 'staff_referral_rewards', 'billing') then
    raise exception 'This kind of record cannot be deleted here.';
  end if;

  execute format('select to_jsonb(t) from public.%I t where id = $1 for update', p_table) into snap using p_id;
  if snap is null then raise exception 'Not found.'; end if;
  v_tenant := (snap->>'tenant_id')::uuid;
  select tu.role into v_role from public.tenant_users tu
   where tu.user_id = p_actor and tu.tenant_id = v_tenant
   order by (tu.role = 'admin') desc limit 1;
  if v_role is null then raise exception 'Not found.'; end if;
  select email into v_email from auth.users where id = p_actor;

  case p_table
    when 'payments' then
      v_owner := 'recorded_by';
      v_recent := (snap->>'payment_date')::date >= (now() at time zone 'Asia/Manila')::date - 1;
      v_admin_only := case when coalesce(snap->>'receipt_number', '') <> '' then 'it already has a receipt number' end;
      v_label := concat_ws(' ', 'Payment PHP', snap->>'amount_paid', snap->>'payment_method', snap->>'payment_date', snap->>'receipt_number');
    when 'payment_submissions' then
      if snap->>'status' = 'Verified' or snap->>'payment_id' is not null then
        raise exception 'This proof is already approved. Delete its payment instead.';
      end if;
      v_owner := 'collected_by';
      v_recent := (snap->>'created_at')::timestamptz > now() - interval '24 hours';
      v_admin_only := case when snap->>'remittance_id' is not null then 'it was already remitted' end;
      v_label := concat_ws(' ', 'Payment proof PHP', snap->>'amount_claimed', snap->>'payment_method', snap->>'status', snap->>'reference_number');
    when 'expenses' then
      v_owner := 'created_by';
      v_recent := (snap->>'created_at')::timestamptz > now() - interval '24 hours';
      v_label := concat_ws(' ', 'Expense PHP', snap->>'amount', snap->>'category', snap->>'description');
    when 'cash_movements' then
      v_owner := 'created_by';
      v_recent := (snap->>'created_at')::timestamptz > now() - interval '24 hours';
      v_label := concat_ws(' ', 'Cash', snap->>'kind', 'PHP', snap->>'change', snap->>'note');
    when 'collector_remittances' then
      v_owner := 'collector_id';
      v_recent := false;
      v_admin_only := 'it is a remittance';
      v_label := concat_ws(' ', 'Remittance PHP', snap->>'amount', '(' || coalesce(snap->>'payments', '0') || ' payments)', snap->>'status');
    when 'collection_visits' then
      v_owner := 'collector_id';
      v_recent := (snap->>'created_at')::timestamptz > now() - interval '24 hours';
      v_label := concat_ws(' ', 'Visit', snap->>'outcome', snap->>'note');
    when 'staff_referral_rewards' then
      v_owner := 'staff_user_id';
      v_recent := false;
      v_admin_only := 'it is a reward';
      v_label := concat_ws(' ', 'Staff referral reward PHP', snap->>'amount', snap->>'status');
    when 'billing' then
      v_owner := 'tenant_id';
      v_recent := false;
      v_admin_only := 'it is a bill';
      select count(*) into v_n from public.payments where billing_id = p_id;
      v_n := v_n + (select count(*) from public.payment_submissions where billing_id = p_id);
      if v_n > 0 then
        raise exception 'This bill has % payment record(s). Delete those first, or use Waive.', v_n;
      end if;
      v_label := concat_ws(' ', 'Bill', snap->>'bill_id', 'PHP', coalesce(snap->>'final_amount', snap->>'amount_due'), 'due', snap->>'due_date');
  end case;

  if p_admin_checked then
    if v_role <> 'admin' then raise exception 'Only an admin can use the admin delete.'; end if;
  else
    if v_admin_only is not null then
      raise exception 'Only an admin can delete this (%).', v_admin_only;
    end if;
    if snap->>v_owner is distinct from p_actor::text or not coalesce(v_recent, false) then
      raise exception 'You can only delete entries you made yourself in the last 24 hours. Ask an admin.';
    end if;
  end if;

  -- Rows that hang on this one.
  if p_table = 'payments' then
    select coalesce(jsonb_agg(to_jsonb(s)), '[]'::jsonb) into v_related
      from public.payment_submissions s where s.payment_id = p_id;
    delete from public.payment_submissions where payment_id = p_id;
  elsif p_table = 'collector_remittances' then
    select coalesce(jsonb_agg(s.id), '[]'::jsonb) into v_related
      from public.payment_submissions s where s.remittance_id = p_id;
    alter table public.payment_submissions disable trigger user;
    update public.payment_submissions set remittance_id = null where remittance_id = p_id;
    alter table public.payment_submissions enable trigger user;
  elsif p_table = 'billing' and to_regclass('public.collection_visits') is not null then
    execute 'select coalesce(jsonb_agg(v.id), ''[]''::jsonb) from public.collection_visits v where v.billing_id = $1'
      into v_related using p_id;
  end if;

  execute format('delete from public.%I where id = $1', p_table) using p_id;

  if p_table in ('payments', 'payment_submissions', 'billing') then
    perform public.deleted_records_recompute(case when p_table = 'billing' then null else (snap->>'billing_id')::uuid end,
                                             (snap->>'client_id')::uuid);
  end if;

  insert into public.deleted_records (tenant_id, table_name, record_id, label, snapshot, related, reason, note,
                                      deleted_by, deleted_by_email, deleted_by_role)
  values (v_tenant, p_table, p_id, btrim(v_label), snap, v_related, v_reason, v_note,
          p_actor, coalesce(v_email, 'Unknown'), v_role)
  returning id into v_log;

  if snap->>'client_id' is not null then
    insert into public.audit_log (tenant_id, client_id, changed_by_email, field_name, old_value, new_value)
    values (v_tenant, (snap->>'client_id')::uuid, coalesce(v_email, 'Unknown'), 'record_deleted',
            btrim(v_label), 'Deleted: ' || v_reason || coalesce(' - ' || v_note, ''));
  end if;

  return jsonb_build_object('deleted_id', v_log, 'label', btrim(v_label));
end;
$$;

create or replace function public.restore_record_as(p_actor uuid, p_deleted uuid)
returns jsonb language plpgsql security definer set search_path to 'public' as $$
declare
  d public.deleted_records%rowtype;
  v_email text;
  r jsonb;
begin
  select * into d from public.deleted_records where id = p_deleted for update;
  if not found then raise exception 'Not found.'; end if;
  if not exists (select 1 from public.tenant_users tu where tu.user_id = p_actor and tu.tenant_id = d.tenant_id and tu.role = 'admin') then
    raise exception 'Only an admin can restore.';
  end if;
  if d.restored_at is not null then raise exception 'Already restored.'; end if;
  select email into v_email from auth.users where id = p_actor;

  perform public.deleted_records_reinsert(d.table_name, d.snapshot);

  if d.table_name = 'payments' then
    for r in select * from jsonb_array_elements(d.related) loop
      perform public.deleted_records_reinsert('payment_submissions', r);
    end loop;
  elsif d.table_name = 'collector_remittances' then
    alter table public.payment_submissions disable trigger user;
    update public.payment_submissions set remittance_id = d.record_id
     where id in (select (x #>> '{}')::uuid from jsonb_array_elements(d.related) x);
    alter table public.payment_submissions enable trigger user;
  elsif d.table_name = 'billing' and jsonb_array_length(d.related) > 0 then
    execute 'update public.collection_visits set billing_id = $1 where id in (select (x #>> ''{}'')::uuid from jsonb_array_elements($2) x)'
      using d.record_id, d.related;
  end if;

  if d.table_name in ('payments', 'payment_submissions', 'billing') then
    perform public.deleted_records_recompute(case when d.table_name = 'billing' then d.record_id else (d.snapshot->>'billing_id')::uuid end,
                                             (d.snapshot->>'client_id')::uuid);
  end if;

  update public.deleted_records set restored_at = now(), restored_by_email = coalesce(v_email, 'Unknown') where id = d.id;
  if d.snapshot->>'client_id' is not null then
    insert into public.audit_log (tenant_id, client_id, changed_by_email, field_name, old_value, new_value)
    values (d.tenant_id, (d.snapshot->>'client_id')::uuid, coalesce(v_email, 'Unknown'), 'record_restored', d.label, 'Restored');
  end if;
  return jsonb_build_object('ok', true, 'table', d.table_name, 'record_id', d.record_id);
end;
$$;

revoke all on function public.deleted_records_reinsert(text, jsonb) from public, anon, authenticated;
revoke all on function public.deleted_records_recompute(uuid, uuid) from public, anon, authenticated;
revoke all on function public.delete_record_as(uuid, text, uuid, text, text, boolean) from public, anon, authenticated;
revoke all on function public.restore_record_as(uuid, uuid) from public, anon, authenticated;
grant execute on function public.delete_record_as(uuid, text, uuid, text, text, boolean) to service_role;
grant execute on function public.restore_record_as(uuid, uuid) to service_role;

-- Cash-on-hand entries for deposits, withdrawals and corrections now carry their id,
-- so the Money page can offer Delete on them.
do $$
declare src text;
begin
  if to_regprocedure('public.cash_on_hand(uuid, integer)') is not null then
    src := pg_get_functiondef('public.cash_on_hand(uuid, integer)'::regprocedure);
    if position('''id'', m.id' in src) = 0 then
      execute replace(src, '''change'', m.change, ''text''', '''id'', m.id, ''change'', m.change, ''text''');
    end if;
  end if;
end;
$$;
