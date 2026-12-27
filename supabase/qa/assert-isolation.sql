\set ON_ERROR_STOP on
begin;
insert into auth.users values ('00000000-0000-4000-8000-000000000001'),('00000000-0000-4000-8000-000000000002'),('00000000-0000-4000-8000-000000000003');
insert into public.estudo_admins(user_id) values ('00000000-0000-4000-8000-000000000003');
set local role authenticated;
select set_config('request.jwt.claim.sub','00000000-0000-4000-8000-000000000001',true);
do $$
begin
 if not (select ok from public.save_estudo_state('{"qa":"A"}',0)) then raise exception 'save A'; end if;
 if not (select stale from public.save_estudo_state('{"qa":"stale"}',0)) then raise exception 'stale A'; end if;
 if not (select ok from public.resolve_estudo_sync_conflict_v2('device','{"qa":"A2"}',null,1,1)) then raise exception 'resolve A'; end if;
 if (select count(*) from public.get_estudo_state_versions(60)) <> 2 then raise exception 'snapshots A'; end if;
end $$;
reset role;
select id as cloud_id from public.estudo_student_state_versions where source='cloud' \gset
set local role authenticated;
select set_config('request.jwt.claim.sub','00000000-0000-4000-8000-000000000002',true);
select set_config('qa.foreign_version', :'cloud_id', true);
do $$
begin
 if exists(select 1 from public.estudo_student_states) then raise exception 'B can read A'; end if;
 if not (select ok from public.save_estudo_state('{"qa":"B"}',0)) then raise exception 'save B'; end if;
 if (select count(*) from public.estudo_student_states) <> 1 then raise exception 'foreign state visible'; end if;
 if exists(select 1 from public.get_estudo_state_versions(60)) then raise exception 'foreign snapshot visible'; end if;
 begin
  perform public.restore_estudo_state_version(current_setting('qa.foreign_version')::uuid,1);
  raise exception 'foreign restore accepted';
 exception when no_data_found then null; end;
 begin
  perform * from public.estudo_student_state_versions;
  raise exception 'direct snapshot read accepted';
 exception when insufficient_privilege then null; end;
 begin
  perform * from public.estudo_admins;
  raise exception 'admin list visible';
 exception when insufficient_privilege then null; end;
 if public.is_estudo_admin() then raise exception 'B is admin'; end if;
 begin
  perform public.publish_estudo_questions('[]');
  raise exception 'non-admin publish accepted';
 exception when insufficient_privilege then null; end;
 begin
  update public.estudo_student_states set data='{"bad":true}' where user_id='00000000-0000-4000-8000-000000000001';
  if found then raise exception 'foreign update accepted'; end if;
 exception when insufficient_privilege then null; end;
 if (select data from public.estudo_student_states) <> '{"qa":"B"}'::jsonb then raise exception 'B state changed'; end if;
end $$;
select set_config('request.jwt.claim.sub','00000000-0000-4000-8000-000000000003',true);
do $$
begin
 if not public.is_estudo_admin() then raise exception 'admin denied'; end if;
 if public.publish_estudo_questions('[{"bankId":"qa-1","enunciado":"QA","gabarito":"A","alternativas":{"A":"a","B":"b","C":"c","D":"d","E":"e"}}]') <> 1 then raise exception 'admin publish denied'; end if;
end $$;
select set_config('request.jwt.claim.sub','00000000-0000-4000-8000-000000000001',true);
do $$
begin
 if (select count(*) from public.get_estudo_questions(10,0)) <> 1 then raise exception 'library read denied'; end if;
 if not (select ok from public.restore_estudo_state_version(current_setting('qa.foreign_version')::uuid,2)) then raise exception 'own restore denied'; end if;
 if (select data from public.estudo_student_states) <> '{"qa":"A"}'::jsonb then raise exception 'restore incorrect'; end if;
 if (select count(*) from public.get_estudo_state_versions(60)) <> 3 then raise exception 'restore history missing'; end if;
end $$;
reset role;
set local role anon;
select set_config('request.jwt.claim.sub','',true);
do $$
begin
 begin
  perform public.get_estudo_state_versions(60);
  raise exception 'anon RPC accepted';
 exception when insufficient_privilege then null; end;
 begin
  perform * from public.estudo_student_states;
  raise exception 'anon state accepted';
 exception when insufficient_privilege then null; end;
end $$;
rollback;
