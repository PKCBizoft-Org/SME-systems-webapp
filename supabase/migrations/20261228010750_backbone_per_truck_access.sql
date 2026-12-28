-- Each truck balance belongs to its recorded technician. A backbone job lead
-- can use their own stock; an admin can authorize another truck for that job.
create table public.backbone_job_truck_access (
  tenant_id uuid not null,
  job_id uuid not null references public.backbone_jobs(id) on delete cascade,
  holder_user_id uuid not null,
  granted_by uuid not null,
  granted_at timestamptz not null default now(),
  primary key(job_id,holder_user_id)
);
create index backbone_job_truck_access_holder_idx on public.backbone_job_truck_access(tenant_id,holder_user_id);
alter table public.backbone_job_truck_access enable row level security;
revoke all on public.backbone_job_truck_access from public,anon,authenticated;

create function public.set_backbone_job_truck_access(p_job uuid,p_holder uuid,p_allowed boolean)
returns void language plpgsql security definer set search_path='' as $$
declare j public.backbone_jobs%rowtype;
begin
  select * into j from public.backbone_jobs where id=p_job for update;
  if not found or auth.uid() is null or not public.tenant_role_in(j.tenant_id,array['admin']) then
    raise exception 'Only a business admin can assign a truck to this job.';
  end if;
  if j.status in ('done','cancelled') then raise exception 'This job is already closed.'; end if;
  if p_allowed is null then raise exception 'Choose allow or remove.'; end if;
  if not exists(select 1 from public.tenant_users where tenant_id=j.tenant_id
    and user_id=p_holder and role='technician') then
    raise exception 'Choose a technician truck in this business.';
  end if;
  if p_allowed then
    if not exists(select 1 from public.truck_stock where tenant_id=j.tenant_id
      and user_id=p_holder and quantity>0) then
      raise exception 'That truck has no recorded stock.';
    end if;
    insert into public.backbone_job_truck_access(tenant_id,job_id,holder_user_id,granted_by)
      values(j.tenant_id,j.id,p_holder,auth.uid()) on conflict(job_id,holder_user_id) do nothing;
  else
    delete from public.backbone_job_truck_access where job_id=j.id and holder_user_id=p_holder;
  end if;
end $$;
revoke all on function public.set_backbone_job_truck_access(uuid,uuid,boolean) from public,anon,authenticated;
grant execute on function public.set_backbone_job_truck_access(uuid,uuid,boolean) to authenticated;

create or replace function public.set_backbone_truck_item_approval(p_tenant uuid,p_item uuid,p_approved boolean)
returns void language plpgsql security definer set search_path='' as $$
begin
  if auth.uid() is null or not public.tenant_role_in(p_tenant,array['admin']) then
    raise exception 'Only a business admin can approve truck materials.';
  end if;
  if p_approved is null then raise exception 'Choose approve or remove.'; end if;
  if p_approved then
    if not exists(select 1 from public.truck_stock s join public.inventory_items i on i.id=s.item_id
      where s.tenant_id=p_tenant and s.item_id=p_item and s.quantity>0
        and i.tenant_id=p_tenant and i.is_active and i.category in ('accessory','cable','connector')) then
      raise exception 'Choose an active, stocked consumable in this business.';
    end if;
    insert into public.backbone_truck_approved_item(tenant_id,item_id,approved_by)
      values(p_tenant,p_item,auth.uid()) on conflict(tenant_id,item_id) do nothing;
  else
    delete from public.backbone_truck_approved_item where tenant_id=p_tenant and item_id=p_item;
  end if;
end $$;

create or replace function public.backbone_truck_configuration(p_tenant uuid)
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare result jsonb;
begin
  if auth.uid() is null or not public.tenant_role_in(p_tenant,array['admin','inventory']) then
    raise exception 'Only inventory staff can view truck stock setup.';
  end if;
  select jsonb_build_object(
    'holders',coalesce((select jsonb_agg(jsonb_build_object('user_id',x.user_id,'items',x.items) order by x.user_id)
      from (select tu.user_id,count(s.item_id) as items from public.tenant_users tu
            left join public.truck_stock s on s.tenant_id=tu.tenant_id and s.user_id=tu.user_id and s.quantity>0
            where tu.tenant_id=p_tenant and tu.role='technician' group by tu.user_id) x),'[]'::jsonb),
    'items',coalesce((select jsonb_agg(jsonb_build_object('item_id',i.id,'name',i.name,
      'unit',i.unit,'category',i.category,'available',x.quantity,'approved',a.item_id is not null) order by i.name)
      from (select item_id,sum(quantity) as quantity from public.truck_stock
            where tenant_id=p_tenant and quantity>0 group by item_id) x
      join public.inventory_items i on i.id=x.item_id and i.tenant_id=p_tenant
      left join public.backbone_truck_approved_item a on a.tenant_id=p_tenant and a.item_id=i.id
      where i.is_active),'[]'::jsonb)
  ) into result;
  return result;
end $$;

create or replace function public.backbone_truck_materials(p_job uuid)
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare j public.backbone_jobs%rowtype; result jsonb;
begin
  select * into j from public.backbone_jobs where id=p_job;
  if not found or auth.uid() is null or not (
    public.tenant_role_in(j.tenant_id,array['admin','inventory']) or
    (j.technician_user_id=auth.uid() and public.tenant_role_in(j.tenant_id,array['technician']))
  ) then raise exception 'This backbone job is not available to you.'; end if;
  select jsonb_build_object(
    'sources',coalesce((select jsonb_agg(jsonb_build_object('holder_user_id',x.user_id,
      'name',coalesce(nullif(public.team_person_name(x.user_id),''),'Technician'),
      'mine',x.user_id=auth.uid()) order by x.user_id)
      from (select j.technician_user_id as user_id where j.technician_user_id is not null
            union select a.holder_user_id from public.backbone_job_truck_access a
              where a.job_id=j.id and a.tenant_id=j.tenant_id) x),'[]'::jsonb),
    'items',coalesce((select jsonb_agg(jsonb_build_object(
      'holder_user_id',s.user_id,'item_id',i.id,'name',i.name,'unit',i.unit,'available',s.quantity)
      order by s.user_id,i.name)
      from public.truck_stock s join public.inventory_items i on i.id=s.item_id
      join public.backbone_truck_approved_item a on a.tenant_id=s.tenant_id and a.item_id=s.item_id
      where s.tenant_id=j.tenant_id and s.quantity>0 and i.tenant_id=j.tenant_id
        and i.is_active and i.category in ('accessory','cable','connector')
        and (s.user_id=j.technician_user_id or exists(select 1 from public.backbone_job_truck_access acc
          where acc.job_id=j.id and acc.tenant_id=j.tenant_id and acc.holder_user_id=s.user_id))),'[]'::jsonb),
    'used',coalesce((select jsonb_agg(jsonb_build_object('id',l.id,'item_id',l.item_id,
      'name',i.name,'unit',i.unit,'qty',-l.change,'holder_user_id',l.user_id,
      'source_name',coalesce(nullif(public.team_person_name(l.user_id),''),'Technician'),
      'created_at',l.created_at) order by l.created_at)
      from public.truck_stock_log l join public.inventory_items i on i.id=l.item_id
      where l.backbone_job_id=p_job and l.tenant_id=j.tenant_id and l.kind='use'),'[]'::jsonb)
  ) into result;
  return result;
end $$;

create function public.record_backbone_truck_use(
  p_job uuid,p_holder uuid,p_item uuid,p_qty numeric,p_request uuid)
returns uuid language plpgsql security definer set search_path='' as $$
declare j public.backbone_jobs%rowtype; stock public.truck_stock%rowtype;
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
    if prior.backbone_job_id=p_job and prior.user_id=p_holder and prior.item_id=p_item and
       prior.change=-p_qty and prior.created_by=auth.uid() and prior.kind='use' then return prior.id; end if;
    raise exception 'This request ID was already used for another entry.';
  end if;
  if j.status<>'in_progress' then raise exception 'Start the job before recording materials.'; end if;
  if not exists(select 1 from public.tenant_users where tenant_id=j.tenant_id
    and user_id=p_holder and role='technician') then raise exception 'This truck is not in the business.'; end if;
  if p_holder is distinct from auth.uid() then
    perform 1 from public.backbone_job_truck_access
      where tenant_id=j.tenant_id and job_id=j.id and holder_user_id=p_holder for share;
    if not found then raise exception 'Admin must authorize this truck for the job.'; end if;
  end if;
  perform 1 from public.backbone_truck_approved_item a join public.inventory_items i
    on i.id=a.item_id and i.tenant_id=a.tenant_id
    where a.tenant_id=j.tenant_id and a.item_id=p_item and i.is_active
      and i.category in ('accessory','cable','connector') for share of a;
  if not found then raise exception 'Admin must approve this material for backbone use.'; end if;
  select * into stock from public.truck_stock where tenant_id=j.tenant_id
    and user_id=p_holder and item_id=p_item for update;
  if not found or stock.quantity<p_qty then raise exception 'Not enough recorded stock on this truck.'; end if;
  update public.truck_stock set quantity=quantity-p_qty,updated_at=now()
    where tenant_id=j.tenant_id and user_id=p_holder and item_id=p_item;
  insert into public.truck_stock_log(id,tenant_id,user_id,item_id,change,kind,backbone_job_id,created_by)
    values(p_request,j.tenant_id,p_holder,p_item,-p_qty,'use',p_job,auth.uid());
  return p_request;
end $$;
revoke all on function public.record_backbone_truck_use(uuid,uuid,uuid,numeric,uuid) from public,anon,authenticated;
grant execute on function public.record_backbone_truck_use(uuid,uuid,uuid,numeric,uuid) to authenticated;

drop function public.record_backbone_truck_use(uuid,uuid,numeric,uuid);
drop function public.configure_backbone_truck_source(uuid,uuid);
drop table public.backbone_truck_source;
