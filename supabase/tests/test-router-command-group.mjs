import { createDb, asUser, msg } from './lib.mjs';
import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
const {db, failures} = await createDb();
console.log('Snapshot load issues:', failures.length);
if (failures.length) console.log(failures.slice(0,5));
try {
 // The snapshot policy loader stops at a missing auxiliary table.
 // Supply service visibility for this focused commands_insert policy test.
 await db.exec("create policy test_service_visibility on public.client_services for select to authenticated using (true);");
 await db.exec("create or replace function public.has_permission(uuid,text) returns boolean language sql stable as 'select true'; create or replace function public.is_tenant_admin(uuid) returns boolean language sql stable as 'select true'; create or replace function public.tenant_has_feature(uuid,text) returns boolean language sql stable as 'select true'; set check_function_bodies=off;");
 for (const name of ['20261217120000_router_gateway_catchup.sql','20261210180000_router_sync_readonly.sql','20261218120000_router_group_code_model.sql','20261218130000_client_services_backfill.sql','20261219100000_sync_client_service_from_clients.sql']) {
  try {
   await db.exec(await readFile(new URL('../migrations/'+name,import.meta.url),'utf8'));
   console.log('Applied',name);
  } catch(e) {throw Error('Blocked '+name+': '+msg(e));}
 }
 const migrationText = name => readFile(new URL('../migrations/'+name,import.meta.url),'utf8');
 const extract = (sql, name) => {
  const start=sql.indexOf('create or replace function public.'+name+'(');
  if(start<0) throw Error('Missing '+name);
  const end=sql.indexOf('\n$$;',start);
  if(end<0) throw Error('Missing function terminator '+name);
  return sql.slice(start,end+4);
 };
 const roles=await migrationText('20261011115000_role_permissions.sql');
 const lock=await migrationText('20261211100000_business_lock_enforcement.sql');
 const plans=await migrationText('20261212090000_business_plans.sql');
 const follow=await migrationText('20261212110000_plan_followups.sql');
 await db.exec(roles.slice(0,roles.indexOf('-- Everything an admin can switch')));
 await db.exec(extract(roles,'permission_defaults'));
 // Network permission catalog and lock state are reconstructed for this fixture.
 await db.exec("create or replace function public.permission_catalog() returns text[] language sql immutable as $$ select array['clients','network']::text[] $$; create or replace function public.tenant_is_locked(uuid) returns boolean language sql stable as $$ select false $$;");
 await db.exec(extract(lock,'has_permission'));
 await db.exec(plans.slice(0,plans.indexOf('-- Each line')));
 await db.exec(extract(follow,'tenant_has_feature'));
 // The live-only password helper/column are absent from the repository snapshot.
 await db.exec("alter table public.device_commands add column if not exists password text; create or replace function public.ensure_pppoe_password(uuid) returns text language sql as 'select ''test-only''::text';");
 const fix = await readFile(new URL('../migrations/20261220235900_queue_router_command_group_fix.sql', import.meta.url),'utf8');
 await db.exec(fix.replace(/^\uFEFF/,''));
 const id = n => '00000000-0000-0000-0000-'+String(n).padStart(12,'0');
 await db.exec(`set session_replication_role=replica;
 insert into public.tenants(id,name) values ('${id(10)}','Synthetic test');
 insert into public.tenant_users(user_id,tenant_id,role) values ('${id(99)}','${id(10)}','admin');
 insert into public.network_devices(id,tenant_id,name,device_type) values ('${id(20)}','${id(10)}','test','mikrotik');
 insert into public.plan_profile_map(device_id,plan_id,group_code,profile_name) values
 ('${id(20)}','${id(30)}','G1','G1-P750'),('${id(20)}','${id(30)}','G2','G2-P750');
 insert into public.client_services(id,tenant_id,client_id,device_id,plan_id,group_code,pppoe_name) values
 ('${id(1)}','${id(10)}','${id(40)}','${id(20)}','${id(30)}','G1','test1'),
 ('${id(2)}','${id(10)}','${id(41)}','${id(20)}','${id(30)}','G2','test2');
 set session_replication_role=origin;`);
 let checks=0;
 for (const [n,g] of [[1,'G1'],[2,'G2']]) {
  for (const action of ['create','change_profile','reconnect','suspend','disconnect']) {
   const commandId = await asUser(db,id(99),async()=> (await db.query('select public.queue_router_command($1,$2) as id',[id(n),action])).rows[0].id);
   const row=(await db.query('select desired_profile,password from public.device_commands where id=$1',[commandId])).rows[0];
   assert.equal(row.desired_profile,action==='suspend'?'Reminder':action==='disconnect'?null:g+'-P750');
   assert.equal(row.password,action==='create'?'test-only':null);
   await db.exec('delete from public.device_commands');
   checks++;
  }
 }
 const directInsert = (profile) => asUser(db,id(99),()=>db.query(
  'insert into public.device_commands(tenant_id,device_id,client_service_id,username,action,desired_profile,created_by) values ($1,$2,$3,$4,$5,$6,$7)',
  [id(10),id(20),id(2),'test2','create',profile,id(99)]
 ));
 await assert.rejects(()=>directInsert('G1-P750'),/row-level security/);
 await directInsert('G2-P750');
 await db.exec('delete from public.device_commands');
 checks+=2;
 await db.exec(`delete from public.plan_profile_map where group_code='G2';`);
 await assert.rejects(()=>asUser(db,id(99),()=>db.query('select public.queue_router_command($1,$2)',[id(2),'create'])),/no profile/);
 checks++;
 await assert.rejects(()=>asUser(db,id(98),()=>db.query('select public.queue_router_command($1,$2)',[id(1),'create'])),/Only network staff/);
 checks++;
 await db.exec(`update public.tenants set plan_key='starter', feature_overrides='{"router":false}'::jsonb where id='${id(10)}';`);
 await assert.rejects(()=>asUser(db,id(99),()=>db.query('select public.queue_router_command($1,$2)',[id(1),'create'])),/feature_not_in_plan/);
 checks++;
 console.log('Repository snapshot + gateway migrations:',checks,'functional checks passed (repository permission and feature functions, synthetic catalog/lock/password helpers).');
} finally {await db.close();}
