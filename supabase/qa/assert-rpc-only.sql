\set ON_ERROR_STOP on
begin;
insert into auth.users values ('00000000-0000-4000-8000-000000000001');
set local role authenticated;
select set_config('request.jwt.claim.sub','00000000-0000-4000-8000-000000000001',true);
do $$
begin
 if not (select ok from public.save_estudo_state('{"qa":"A"}',0)) then raise exception 'RPC save denied'; end if;
 begin
  update public.estudo_student_states set data='{"qa":"direct"}';
  raise exception 'direct update accepted';
 exception when insufficient_privilege then null; end;
 begin
  insert into public.estudo_student_states(user_id,data) values (auth.uid(),'{}');
  raise exception 'direct insert accepted';
 exception when insufficient_privilege then null; end;
 if not (select stale from public.save_estudo_state('{}',0)) then raise exception 'stale accepted'; end if;
 begin
  perform public.save_estudo_state(jsonb_build_object('qa',repeat('x',8388608)),1);
  raise exception 'oversized state accepted';
 exception when invalid_parameter_value then null; end;
 if (select revision from public.estudo_student_states) <> 1 then raise exception 'revision modified'; end if;
end $$;
rollback;
