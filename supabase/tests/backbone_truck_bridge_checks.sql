do $$
declare job uuid:='00000000-0000-0000-0000-000000000101';
  v_item uuid:='00000000-0000-0000-0000-000000000201';
  req uuid:='00000000-0000-0000-0000-000000000301';
  qty numeric; n int; data jsonb;
begin
  perform set_config('request.jwt.claim.sub','00000000-0000-0000-0000-000000000010',true);
  perform public.configure_backbone_truck_source('00000000-0000-0000-0000-000000000001',
    '00000000-0000-0000-0000-000000000011');
  data:=public.backbone_truck_configuration('00000000-0000-0000-0000-000000000001');
  if data->>'holder_user_id' <> '00000000-0000-0000-0000-000000000011' then
    raise exception 'Admin configuration failed'; end if;

  begin
    perform public.set_backbone_truck_item_approval('00000000-0000-0000-0000-000000000001',
      '00000000-0000-0000-0000-000000000203',true);
    raise exception 'ONU was approved as consumable';
  exception when others then
    if sqlerrm='ONU was approved as consumable' then raise; end if;
  end;

  perform set_config('request.jwt.claim.sub','00000000-0000-0000-0000-000000000012',true);
  data:=public.backbone_truck_materials(job);
  if (data->>'configured')::boolean is not true or jsonb_array_length(data->'items')<>0 then
    raise exception 'Unapproved items were shown to technician'; end if;
  begin
    perform public.record_backbone_truck_use(job,v_item,3,req);
    raise exception 'Unapproved item was consumed';
  exception when others then
    if sqlerrm='Unapproved item was consumed' then raise; end if;
  end;
  perform set_config('request.jwt.claim.sub','00000000-0000-0000-0000-000000000010',true);
  perform public.set_backbone_truck_item_approval('00000000-0000-0000-0000-000000000001',v_item,true);
  perform set_config('request.jwt.claim.sub','00000000-0000-0000-0000-000000000012',true);
  data:=public.backbone_truck_materials(job);
  if (data->'items'->0->>'available')::numeric<>20 or jsonb_array_length(data->'items')<>1 then
    raise exception 'Rotating technician cannot see approved truck material'; end if;
  perform public.record_backbone_truck_use(job,v_item,3,req);
  perform public.record_backbone_truck_use(job,v_item,3,req);
  select quantity into qty from public.truck_stock where item_id=v_item;
  select count(*) into n from public.truck_stock_log where backbone_job_id=job;
  if qty<>17 or n<>1 then raise exception 'Consumption or retry was not atomic'; end if;
  data:=public.backbone_truck_materials(job);
  if (data->'used'->0->>'qty')::numeric<>3 then raise exception 'Job receipt missing'; end if;

  begin
    perform public.record_backbone_truck_use(job,v_item,4,req);
    raise exception 'Changed replay accepted';
  exception when others then
    if sqlerrm='Changed replay accepted' then raise; end if;
  end;
  begin
    perform public.record_backbone_truck_use(job,v_item,99,gen_random_uuid());
    raise exception 'Overdraw accepted';
  exception when others then
    if sqlerrm='Overdraw accepted' then raise; end if;
  end;
  perform set_config('request.jwt.claim.sub','00000000-0000-0000-0000-000000000011',true);
  begin
    perform public.record_backbone_truck_use(job,v_item,1,gen_random_uuid());
    raise exception 'Unassigned technician accepted';
  exception when others then
    if sqlerrm='Unassigned technician accepted' then raise; end if;
  end;
  perform set_config('request.jwt.claim.sub','00000000-0000-0000-0000-000000000020',true);
  begin
    data:=public.backbone_truck_materials(job);
    raise exception 'Other tenant could view job';
  exception when others then
    if sqlerrm='Other tenant could view job' then raise; end if;
  end;
  perform set_config('request.jwt.claim.sub','00000000-0000-0000-0000-000000000012',true);
  begin
    perform public.backbone_job_finish(job,'Repaired test fiber',
      '00000000-0000-0000-0000-000000000001/00000000-0000-0000-0000-000000000101/before-test.jpg',
      '00000000-0000-0000-0000-000000000001/00000000-0000-0000-0000-000000000101/after-test.jpg');
    raise exception 'Missing photos accepted';
  exception when others then
    if sqlerrm='Missing photos accepted' then raise; end if;
  end;
  insert into storage.objects values
    ('backbone-photos','00000000-0000-0000-0000-000000000001/00000000-0000-0000-0000-000000000101/before-test.jpg'),
    ('backbone-photos','00000000-0000-0000-0000-000000000001/00000000-0000-0000-0000-000000000101/after-test.jpg');
  perform public.backbone_job_finish(job,'Repaired test fiber',
    '00000000-0000-0000-0000-000000000001/00000000-0000-0000-0000-000000000101/before-test.jpg',
    '00000000-0000-0000-0000-000000000001/00000000-0000-0000-0000-000000000101/after-test.jpg');
  if (select status from public.backbone_jobs where id=job)<>'done' then
    raise exception 'Job did not finish'; end if;
  begin
    perform public.record_backbone_truck_use(job,v_item,1,gen_random_uuid());
    raise exception 'Closed job accepted material';
  exception when others then
    if sqlerrm='Closed job accepted material' then raise; end if;
  end;
  raise notice 'Backbone truck bridge checks passed';
end $$;

