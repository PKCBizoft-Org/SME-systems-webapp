do $$
declare delegated_job uuid:='00000000-0000-0000-0000-000000000101';
  own_job uuid:='00000000-0000-0000-0000-000000000102';
  cable uuid:='00000000-0000-0000-0000-000000000201';
  jorix uuid:='00000000-0000-0000-0000-000000000011';
  gerson uuid:='00000000-0000-0000-0000-000000000012';
  req uuid:='00000000-0000-0000-0000-000000000301';
  data jsonb; qty numeric; n integer;
begin
  perform set_config('request.jwt.claim.sub','00000000-0000-0000-0000-000000000010',true);
  data:=public.backbone_truck_configuration('00000000-0000-0000-0000-000000000001');
  if jsonb_array_length(data->'holders')<>2 then raise exception 'Separate trucks not listed'; end if;
  begin
    perform public.set_backbone_truck_item_approval('00000000-0000-0000-0000-000000000001',
      '00000000-0000-0000-0000-000000000203',true);
    raise exception 'ONU approved as consumable';
  exception when others then if sqlerrm='ONU approved as consumable' then raise; end if; end;

  perform set_config('request.jwt.claim.sub',jorix::text,true);
  data:=public.backbone_truck_materials(own_job);
  if jsonb_array_length(data->'sources')<>1 or jsonb_array_length(data->'items')<>0 then
    raise exception 'Unapproved items exposed on own job'; end if;
  begin
    perform public.record_backbone_truck_use(own_job,jorix,cable,2,req);
    raise exception 'Unapproved item consumed';
  exception when others then if sqlerrm='Unapproved item consumed' then raise; end if; end;

  perform set_config('request.jwt.claim.sub','00000000-0000-0000-0000-000000000010',true);
  perform public.set_backbone_truck_item_approval('00000000-0000-0000-0000-000000000001',cable,true);
  perform set_config('request.jwt.claim.sub',jorix::text,true);
  data:=public.backbone_truck_materials(own_job);
  if jsonb_array_length(data->'items')<>1 or (data->'items'->0->>'available')::numeric<>20 then
    raise exception 'Jorix cannot see his approved truck stock'; end if;
  perform public.record_backbone_truck_use(own_job,jorix,cable,2,req);
  perform public.record_backbone_truck_use(own_job,jorix,cable,2,req);
  select quantity into qty from public.truck_stock where user_id=jorix and item_id=cable;
  if qty<>18 then raise exception 'Own truck double debit or wrong balance'; end if;
  begin
    perform public.record_backbone_truck_use(own_job,gerson,cable,1,gen_random_uuid());
    raise exception 'Other truck consumed without access';
  exception when others then if sqlerrm='Other truck consumed without access' then raise; end if; end;
  begin
    perform public.record_backbone_truck_use(own_job,jorix,cable,3,req);
    raise exception 'Changed replay accepted';
  exception when others then if sqlerrm='Changed replay accepted' then raise; end if; end;

  perform set_config('request.jwt.claim.sub',gerson::text,true);
  data:=public.backbone_truck_materials(delegated_job);
  if jsonb_array_length(data->'sources')<>1 or jsonb_array_length(data->'items')<>1 or
     (data->'items'->0->>'holder_user_id')<>gerson::text then
    raise exception 'Gerson sees another truck before authorization'; end if;
  begin
    perform public.record_backbone_truck_use(delegated_job,jorix,cable,3,gen_random_uuid());
    raise exception 'Cross-truck use accepted without admin';
  exception when others then if sqlerrm='Cross-truck use accepted without admin' then raise; end if; end;
  perform set_config('request.jwt.claim.sub','00000000-0000-0000-0000-000000000010',true);
  perform public.set_backbone_job_truck_access(delegated_job,jorix,true);
  perform set_config('request.jwt.claim.sub',gerson::text,true);
  data:=public.backbone_truck_materials(delegated_job);
  if jsonb_array_length(data->'sources')<>2 or jsonb_array_length(data->'items')<>2 then
    raise exception 'Authorized truck not available on job'; end if;
  perform public.record_backbone_truck_use(delegated_job,jorix,cable,3,
    '00000000-0000-0000-0000-000000000302');
  select quantity into qty from public.truck_stock where user_id=jorix and item_id=cable;
  select count(*) into n from public.truck_stock_log where backbone_job_id=delegated_job;
  if qty<>15 or n<>1 then raise exception 'Delegated use did not debit Jorix truck once'; end if;
  perform set_config('request.jwt.claim.sub','00000000-0000-0000-0000-000000000010',true);
  perform public.set_backbone_job_truck_access(delegated_job,jorix,false);
  perform set_config('request.jwt.claim.sub',gerson::text,true);
  data:=public.backbone_truck_materials(delegated_job);
  if jsonb_array_length(data->'sources')<>1 or jsonb_array_length(data->'used')<>1 then
    raise exception 'Access revocation changed historical receipt'; end if;
  begin
    perform public.record_backbone_truck_use(delegated_job,jorix,cable,1,gen_random_uuid());
    raise exception 'Revoked truck still usable';
  exception when others then if sqlerrm='Revoked truck still usable' then raise; end if; end;
  begin
    perform public.record_backbone_truck_use(delegated_job,gerson,cable,99,gen_random_uuid());
    raise exception 'Overdraw accepted';
  exception when others then if sqlerrm='Overdraw accepted' then raise; end if; end;

  perform set_config('request.jwt.claim.sub','00000000-0000-0000-0000-000000000020',true);
  begin
    data:=public.backbone_truck_materials(own_job);
    raise exception 'Other tenant viewed job';
  exception when others then if sqlerrm='Other tenant viewed job' then raise; end if; end;

  perform set_config('request.jwt.claim.sub',jorix::text,true);
  begin
    perform public.backbone_job_finish(own_job,'Repaired test fiber',
      '00000000-0000-0000-0000-000000000001/00000000-0000-0000-0000-000000000102/before-test.jpg',
      '00000000-0000-0000-0000-000000000001/00000000-0000-0000-0000-000000000102/after-test.jpg');
    raise exception 'Missing photos accepted';
  exception when others then if sqlerrm='Missing photos accepted' then raise; end if; end;
  insert into storage.objects values
    ('backbone-photos','00000000-0000-0000-0000-000000000001/00000000-0000-0000-0000-000000000102/before-test.jpg'),
    ('backbone-photos','00000000-0000-0000-0000-000000000001/00000000-0000-0000-0000-000000000102/after-test.jpg');
  perform public.backbone_job_finish(own_job,'Repaired test fiber',
    '00000000-0000-0000-0000-000000000001/00000000-0000-0000-0000-000000000102/before-test.jpg',
    '00000000-0000-0000-0000-000000000001/00000000-0000-0000-0000-000000000102/after-test.jpg');
  if (select status from public.backbone_jobs where id=own_job)<>'done' then
    raise exception 'Own-truck backbone job did not finish'; end if;
  begin
    perform public.record_backbone_truck_use(own_job,jorix,cable,1,gen_random_uuid());
    raise exception 'Closed job accepted new use';
  exception when others then if sqlerrm='Closed job accepted new use' then raise; end if; end;
  raise notice 'Own truck, delegated truck, permissions, retries, photos and completion passed';
end $$;
