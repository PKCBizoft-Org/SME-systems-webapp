-- Bridge the existing person-keyed truck ledger to backbone jobs. A business
-- admin explicitly identifies which legacy balance represents the shared truck.
-- This does not move or create stock, and can be retired after location stock
-- is reconciled and activated.
create table public.backbone_truck_source (
  tenant_id uuid primary key,
  holder_user_id uuid not null,
  updated_by uuid not null,
  updated_at timestamptz not null default now()
);
alter table public.backbone_truck_source enable row level security;
revoke all on public.backbone_truck_source from public, anon, authenticated;

alter table public.truck_stock_log
  add column backbone_job_id uuid references public.backbone_jobs(id) on delete set null;
create index truck_stock_log_backbone_job_idx on public.truck_stock_log(backbone_job_id)
  where backbone_job_id is not null;

create function public.configure_backbone_truck_source(p_tenant uuid, p_holder uuid)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if auth.uid() is null or not public.tenant_role_in(p_tenant, array['admin']) then
    raise exception 'Only a business admin can choose the truck stock record.';
  end if;
  if not exists (select 1 from public.tenant_users
                 where tenant_id = p_tenant and user_id = p_holder and role = 'technician') then
    raise exception 'Choose a technician in this business.';
  end if;
  if not exists (select 1 from public.truck_stock
                 where tenant_id = p_tenant and user_id = p_holder and quantity > 0) then
    raise exception 'That technician has no recorded truck stock.';
  end if;
  insert into public.backbone_truck_source(tenant_id, holder_user_id, updated_by)
  values(p_tenant, p_holder, auth.uid())
  on conflict(tenant_id) do update set holder_user_id = excluded.holder_user_id,
    updated_by = excluded.updated_by, updated_at = now();
end $$;

create function public.backbone_truck_configuration(p_tenant uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare result jsonb;
begin
  if auth.uid() is null or not public.tenant_role_in(p_tenant, array['admin','inventory']) then
    raise exception 'Only inventory staff can view the truck stock setup.';
  end if;
  select jsonb_build_object(
    'holder_user_id',(select holder_user_id from public.backbone_truck_source where tenant_id=p_tenant),
    'holders',coalesce((select jsonb_agg(jsonb_build_object('user_id',x.user_id,'items',x.items) order by x.user_id)
      from (select user_id,count(*) as items from public.truck_stock
            where tenant_id=p_tenant and quantity>0 group by user_id) x), '[]'::jsonb)
  ) into result;
  return result;
end $$;

create function public.backbone_truck_materials(p_job uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare j public.backbone_jobs%rowtype; holder uuid; result jsonb;
begin
  select * into j from public.backbone_jobs where id = p_job;
  if not found or auth.uid() is null or not (
    public.tenant_role_in(j.tenant_id, array['admin','inventory']) or
    (j.technician_user_id = auth.uid() and public.tenant_role_in(j.tenant_id, array['technician']))
  ) then raise exception 'This backbone job is not available to you.'; end if;
  select holder_user_id into holder from public.backbone_truck_source where tenant_id = j.tenant_id;
  select jsonb_build_object(
    'configured', holder is not null,
    'items', coalesce((select jsonb_agg(jsonb_build_object(
      'item_id',i.id,'name',i.name,'unit',i.unit,'available',s.quantity) order by i.name)
      from public.truck_stock s join public.inventory_items i on i.id=s.item_id
      where s.tenant_id=j.tenant_id and s.user_id=holder and s.quantity>0 and
        i.tenant_id=j.tenant_id and i.is_active), '[]'::jsonb),
    'used', coalesce((select jsonb_agg(jsonb_build_object(
      'id',l.id,'item_id',l.item_id,'name',i.name,'unit',i.unit,
      'qty',-l.change,'created_at',l.created_at) order by l.created_at)
      from public.truck_stock_log l join public.inventory_items i on i.id=l.item_id
      where l.backbone_job_id=p_job and l.tenant_id=j.tenant_id and l.kind='use'), '[]'::jsonb)
  ) into result;
  return result;
end $$;

create function public.record_backbone_truck_use(
  p_job uuid, p_item uuid, p_qty numeric, p_request uuid)
returns uuid language plpgsql security definer set search_path = '' as $$
declare j public.backbone_jobs%rowtype; holder uuid; stock public.truck_stock%rowtype;
  prior public.truck_stock_log%rowtype;
begin
  if p_request is null or p_qty is null or p_qty <= 0 or p_qty > 1000000 or
     scale(p_qty) > 2 then raise exception 'Enter a valid material quantity.'; end if;
  select * into j from public.backbone_jobs where id=p_job for update;
  if not found or auth.uid() is null or j.technician_user_id is distinct from auth.uid() or
     not public.tenant_role_in(j.tenant_id, array['technician']) then
    raise exception 'This backbone job is not assigned to you.';
  end if;
  select * into prior from public.truck_stock_log where id=p_request;
  if found then
    if prior.backbone_job_id=p_job and prior.item_id=p_item and prior.change=-p_qty and
       prior.created_by=auth.uid() and prior.kind='use' then return prior.id; end if;
    raise exception 'This request ID was already used for another entry.';
  end if;
  if j.status <> 'in_progress' then raise exception 'Start the job before recording materials.'; end if;
  select holder_user_id into holder from public.backbone_truck_source where tenant_id=j.tenant_id;
  if holder is null then raise exception 'Admin must link the shared truck stock record first.'; end if;
  if not exists (select 1 from public.inventory_items where id=p_item and tenant_id=j.tenant_id and is_active) then
    raise exception 'That material is not available to this business.'; end if;
  select * into stock from public.truck_stock
  where tenant_id=j.tenant_id and user_id=holder and item_id=p_item for update;
  if not found or stock.quantity < p_qty then raise exception 'Not enough recorded stock on the truck.'; end if;
  update public.truck_stock set quantity=quantity-p_qty, updated_at=now()
  where tenant_id=j.tenant_id and user_id=holder and item_id=p_item;
  insert into public.truck_stock_log
    (id,tenant_id,user_id,item_id,change,kind,backbone_job_id,created_by)
  values(p_request,j.tenant_id,holder,p_item,-p_qty,'use',p_job,auth.uid());
  return p_request;
end $$;

revoke all on function public.configure_backbone_truck_source(uuid,uuid),
  public.backbone_truck_configuration(uuid),public.backbone_truck_materials(uuid),
  public.record_backbone_truck_use(uuid,uuid,numeric,uuid)
  from public,anon,authenticated;
grant execute on function public.configure_backbone_truck_source(uuid,uuid),
  public.backbone_truck_configuration(uuid),public.backbone_truck_materials(uuid),
  public.record_backbone_truck_use(uuid,uuid,numeric,uuid)
  to authenticated;

-- The previous completion check accepted any two strings beginning with the
-- tenant ID. Require the two actual uploaded job photos before completion.
create or replace function public.backbone_job_finish(
  p_job uuid, p_resolution text, p_before text, p_after text)
returns void language plpgsql security definer set search_path = public as $$
declare j public.backbone_jobs%rowtype;
begin
  select * into j from public.backbone_jobs where id=p_job for update;
  if j.id is null or j.technician_user_id is distinct from auth.uid() then
    raise exception 'This job is not assigned to you.';
  end if;
  if j.status in ('done','cancelled') then raise exception 'This job is already closed.'; end if;
  if coalesce(btrim(p_resolution),'')='' then raise exception 'Write what you did.'; end if;
  if p_before is null or p_after is null or p_before=p_after or
     p_before not like j.tenant_id::text||'/'||j.id::text||'/before-%' or
     p_after not like j.tenant_id::text||'/'||j.id::text||'/after-%' or
     not exists(select 1 from storage.objects where bucket_id='backbone-photos' and name=p_before) or
     not exists(select 1 from storage.objects where bucket_id='backbone-photos' and name=p_after) then
    raise exception 'Add the before and after photos.';
  end if;
  if exists(select 1 from jsonb_array_elements(public.job_material_lines(null,p_job)) l
            where l->>'used' is null) then
    raise exception 'Declare the materials you used first.';
  end if;
  update public.backbone_jobs set status='done',resolution=btrim(p_resolution),
    before_photo_path=p_before,after_photo_path=p_after where id=p_job;
  perform public.push_tenant_admins(j.tenant_id,'Backbone job done',
    format('%s finished: %s',coalesce(nullif(public.team_person_name(auth.uid()),''),'A technician'),j.title));
end $$;

