-- The legacy truck balance includes tools and customer devices. Only items
-- approved by an admin may be consumed on an infrastructure job.
create table public.backbone_truck_approved_item (
  tenant_id uuid not null,
  item_id uuid not null references public.inventory_items(id) on delete cascade,
  approved_by uuid not null,
  approved_at timestamptz not null default now(),
  primary key(tenant_id,item_id)
);
alter table public.backbone_truck_approved_item enable row level security;
revoke all on public.backbone_truck_approved_item from public,anon,authenticated;

create function public.set_backbone_truck_item_approval(p_tenant uuid,p_item uuid,p_approved boolean)
returns void language plpgsql security definer set search_path='' as $$
declare holder uuid;
begin
  if auth.uid() is null or not public.tenant_role_in(p_tenant,array['admin']) then
    raise exception 'Only a business admin can approve truck materials.';
  end if;
  if p_approved is null then raise exception 'Choose approve or remove.'; end if;
  select holder_user_id into holder from public.backbone_truck_source where tenant_id=p_tenant;
  if holder is null then raise exception 'Link the service truck stock record first.'; end if;
  if p_approved then
    if not exists(select 1 from public.truck_stock s join public.inventory_items i on i.id=s.item_id
      where s.tenant_id=p_tenant and s.user_id=holder and s.item_id=p_item and s.quantity>0
        and i.tenant_id=p_tenant and i.is_active and i.category in ('accessory','cable','connector')) then
      raise exception 'Choose an active, stocked consumable from the linked truck.';
    end if;
    insert into public.backbone_truck_approved_item(tenant_id,item_id,approved_by)
    values(p_tenant,p_item,auth.uid()) on conflict(tenant_id,item_id) do nothing;
  else
    delete from public.backbone_truck_approved_item where tenant_id=p_tenant and item_id=p_item;
  end if;
end $$;
revoke all on function public.set_backbone_truck_item_approval(uuid,uuid,boolean) from public,anon,authenticated;
grant execute on function public.set_backbone_truck_item_approval(uuid,uuid,boolean) to authenticated;

create or replace function public.configure_backbone_truck_source(p_tenant uuid,p_holder uuid)
returns void language plpgsql security definer set search_path='' as $$
declare previous_holder uuid;
begin
  if auth.uid() is null or not public.tenant_role_in(p_tenant,array['admin']) then
    raise exception 'Only a business admin can choose the truck stock record.';
  end if;
  if not exists(select 1 from public.tenant_users
    where tenant_id=p_tenant and user_id=p_holder and role='technician') then
    raise exception 'Choose a technician in this business.';
  end if;
  if not exists(select 1 from public.truck_stock
    where tenant_id=p_tenant and user_id=p_holder and quantity>0) then
    raise exception 'That technician has no recorded truck stock.';
  end if;
  select holder_user_id into previous_holder from public.backbone_truck_source
    where tenant_id=p_tenant for update;
  if previous_holder is distinct from p_holder then
    delete from public.backbone_truck_approved_item where tenant_id=p_tenant;
  end if;
  insert into public.backbone_truck_source(tenant_id,holder_user_id,updated_by)
    values(p_tenant,p_holder,auth.uid())
    on conflict(tenant_id) do update set holder_user_id=excluded.holder_user_id,
      updated_by=excluded.updated_by,updated_at=now();
end $$;

create or replace function public.backbone_truck_configuration(p_tenant uuid)
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare holder uuid; result jsonb;
begin
  if auth.uid() is null or not public.tenant_role_in(p_tenant,array['admin','inventory']) then
    raise exception 'Only inventory staff can view the truck stock setup.';
  end if;
  select holder_user_id into holder from public.backbone_truck_source where tenant_id=p_tenant;
  select jsonb_build_object(
    'holder_user_id',holder,
    'holders',coalesce((select jsonb_agg(jsonb_build_object('user_id',x.user_id,'items',x.items) order by x.user_id)
      from (select user_id,count(*) as items from public.truck_stock where tenant_id=p_tenant and quantity>0 group by user_id) x),'[]'::jsonb),
    'items',coalesce((select jsonb_agg(jsonb_build_object('item_id',i.id,'name',i.name,'unit',i.unit,
      'category',i.category,'available',s.quantity,'approved',a.item_id is not null) order by i.name)
      from public.truck_stock s join public.inventory_items i on i.id=s.item_id and i.tenant_id=s.tenant_id
      left join public.backbone_truck_approved_item a on a.tenant_id=s.tenant_id and a.item_id=s.item_id
      where s.tenant_id=p_tenant and s.user_id=holder and s.quantity>0 and i.is_active),'[]'::jsonb)
  ) into result;
  return result;
end $$;

create or replace function public.backbone_truck_materials(p_job uuid)
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare j public.backbone_jobs%rowtype; holder uuid; result jsonb;
begin
  select * into j from public.backbone_jobs where id=p_job;
  if not found or auth.uid() is null or not (
    public.tenant_role_in(j.tenant_id,array['admin','inventory']) or
    (j.technician_user_id=auth.uid() and public.tenant_role_in(j.tenant_id,array['technician']))
  ) then raise exception 'This backbone job is not available to you.'; end if;
  select holder_user_id into holder from public.backbone_truck_source where tenant_id=j.tenant_id;
  select jsonb_build_object(
    'configured',holder is not null,
    'items',coalesce((select jsonb_agg(jsonb_build_object(
      'item_id',i.id,'name',i.name,'unit',i.unit,'available',s.quantity) order by i.name)
      from public.truck_stock s join public.inventory_items i on i.id=s.item_id
      join public.backbone_truck_approved_item a on a.tenant_id=s.tenant_id and a.item_id=s.item_id
      where s.tenant_id=j.tenant_id and s.user_id=holder and s.quantity>0 and
        i.tenant_id=j.tenant_id and i.is_active and i.category in ('accessory','cable','connector')),'[]'::jsonb),
    'used',coalesce((select jsonb_agg(jsonb_build_object(
      'id',l.id,'item_id',l.item_id,'name',i.name,'unit',i.unit,
      'qty',-l.change,'created_at',l.created_at) order by l.created_at)
      from public.truck_stock_log l join public.inventory_items i on i.id=l.item_id
      where l.backbone_job_id=p_job and l.tenant_id=j.tenant_id and l.kind='use'),'[]'::jsonb)
  ) into result;
  return result;
end $$;

create or replace function public.record_backbone_truck_use(
  p_job uuid,p_item uuid,p_qty numeric,p_request uuid)
returns uuid language plpgsql security definer set search_path='' as $$
declare j public.backbone_jobs%rowtype; holder uuid; stock public.truck_stock%rowtype;
  prior public.truck_stock_log%rowtype;
begin
  if p_request is null or p_qty is null or p_qty<=0 or p_qty>1000000 or scale(p_qty)>2 then
    raise exception 'Enter a valid material quantity.'; end if;
  select * into j from public.backbone_jobs where id=p_job for update;
  if not found or auth.uid() is null or j.technician_user_id is distinct from auth.uid() or
     not public.tenant_role_in(j.tenant_id,array['technician']) then
    raise exception 'This backbone job is not assigned to you.';
  end if;
  select * into prior from public.truck_stock_log where id=p_request;
  if found then
    if prior.backbone_job_id=p_job and prior.item_id=p_item and prior.change=-p_qty and
       prior.created_by=auth.uid() and prior.kind='use' then return prior.id; end if;
    raise exception 'This request ID was already used for another entry.';
  end if;
  if j.status<>'in_progress' then raise exception 'Start the job before recording materials.'; end if;
  select holder_user_id into holder from public.backbone_truck_source where tenant_id=j.tenant_id for share;
  if holder is null then raise exception 'Admin must link the shared truck stock record first.'; end if;
  if not exists(select 1 from public.backbone_truck_approved_item a join public.inventory_items i
    on i.id=a.item_id and i.tenant_id=a.tenant_id
    where a.tenant_id=j.tenant_id and a.item_id=p_item and i.is_active
      and i.category in ('accessory','cable','connector')) then
    raise exception 'Admin must approve this truck material for backbone use.';
  end if;
  select * into stock from public.truck_stock
    where tenant_id=j.tenant_id and user_id=holder and item_id=p_item for update;
  if not found or stock.quantity<p_qty then raise exception 'Not enough recorded stock on the truck.'; end if;
  update public.truck_stock set quantity=quantity-p_qty,updated_at=now()
    where tenant_id=j.tenant_id and user_id=holder and item_id=p_item;
  insert into public.truck_stock_log(id,tenant_id,user_id,item_id,change,kind,backbone_job_id,created_by)
    values(p_request,j.tenant_id,holder,p_item,-p_qty,'use',p_job,auth.uid());
  return p_request;
end $$;

