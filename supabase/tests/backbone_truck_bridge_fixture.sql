do $$ begin
  if not exists (select 1 from pg_roles where rolname='anon') then create role anon; end if;
  if not exists (select 1 from pg_roles where rolname='authenticated') then create role authenticated; end if;
end $$;
create schema auth;
create schema storage;
create function auth.uid() returns uuid language sql stable as $$
  select nullif(current_setting('request.jwt.claim.sub', true),'')::uuid
$$;
create table public.tenant_users(tenant_id uuid, user_id uuid, role text);
create function public.tenant_role_in(p_tenant uuid, p_roles text[])
returns boolean language sql stable as $$
  select exists(select 1 from public.tenant_users where tenant_id=p_tenant
    and user_id=auth.uid() and role=any(p_roles))
$$;
create table public.backbone_jobs(
  id uuid primary key, tenant_id uuid not null, technician_user_id uuid, status text not null,
  title text not null default 'Test backbone job', resolution text,
  before_photo_path text, after_photo_path text
);
create table storage.objects(bucket_id text not null, name text not null);
create function public.job_material_lines(p_repair uuid,p_backbone uuid)
returns jsonb language sql stable as $$ select '[]'::jsonb $$;
create function public.team_person_name(p_user uuid)
returns text language sql stable as $$ select 'Test technician'::text $$;
create function public.push_tenant_admins(p_tenant uuid,p_title text,p_body text)
returns void language plpgsql as $$ begin null; end $$;
create table public.inventory_items(
  id uuid primary key, tenant_id uuid not null, name text not null, unit text not null, category text not null,
  is_active boolean not null default true
);
create table public.truck_stock(
  tenant_id uuid not null, user_id uuid not null, item_id uuid not null,
  quantity numeric not null check(quantity>=0), updated_at timestamptz default now(),
  primary key(user_id,item_id)
);
create table public.truck_stock_log(
  id uuid primary key default gen_random_uuid(), tenant_id uuid not null, user_id uuid not null,
  item_id uuid not null, change numeric not null, kind text not null,
  created_by uuid, created_at timestamptz not null default now()
);
insert into public.tenant_users values
 ('00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000010','admin'),
 ('00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000011','technician'),
 ('00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000012','technician'),
 ('00000000-0000-0000-0000-000000000002','00000000-0000-0000-0000-000000000020','technician');
insert into public.backbone_jobs values
 ('00000000-0000-0000-0000-000000000101','00000000-0000-0000-0000-000000000001',
  '00000000-0000-0000-0000-000000000012','in_progress'),
 ('00000000-0000-0000-0000-000000000102','00000000-0000-0000-0000-000000000001',
  '00000000-0000-0000-0000-000000000011','in_progress');
insert into public.inventory_items values
 ('00000000-0000-0000-0000-000000000201','00000000-0000-0000-0000-000000000001','Test cable','m','cable',true),
 ('00000000-0000-0000-0000-000000000202','00000000-0000-0000-0000-000000000002','Other cable','m','cable',true),
 ('00000000-0000-0000-0000-000000000203','00000000-0000-0000-0000-000000000001','Test ONU','pc','router_onu',true);
insert into public.truck_stock(tenant_id,user_id,item_id,quantity) values
 ('00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000011',
  '00000000-0000-0000-0000-000000000201',20),
 ('00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000012',
  '00000000-0000-0000-0000-000000000201',5),
 ('00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000011',
  '00000000-0000-0000-0000-000000000203',1);
