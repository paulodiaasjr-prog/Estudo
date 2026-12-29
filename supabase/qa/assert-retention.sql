\set ON_ERROR_STOP on
begin;
insert into auth.users values ('00000000-0000-4000-8000-000000000001'),('00000000-0000-4000-8000-000000000002');
insert into public.estudo_student_states(user_id,data) values ('00000000-0000-4000-8000-000000000001','{}');
insert into public.estudo_student_state_versions(id,conflict_id,user_id,source,data,created_at)
 values ('00000000-0000-4000-8000-000000000004',gen_random_uuid(),'00000000-0000-4000-8000-000000000001','cloud','{}',now()-interval '31 days');
insert into public.estudo_student_state_versions(conflict_id,user_id,source,data,created_at)
 select gen_random_uuid(),'00000000-0000-4000-8000-000000000001','cloud','{}', now()-i*interval '1 hour' from generate_series(1,65) i;
insert into public.estudo_student_state_versions(conflict_id,user_id,source,data,created_at)
 values (gen_random_uuid(),'00000000-0000-4000-8000-000000000002','cloud','{}',now()-interval '31 days');
set local role authenticated;
select set_config('request.jwt.claim.sub','00000000-0000-4000-8000-000000000001',true);
do $$
begin
 if (select count(*) from public.get_estudo_state_versions(1000)) <> 60 then raise exception 'history limit'; end if;
 begin
  perform public.restore_estudo_state_version('00000000-0000-4000-8000-000000000004',1);
  raise exception 'expired version restored';
 exception when no_data_found then null; end;
 if not (select ok from public.resolve_estudo_sync_conflict_v2('device','{"qa":true}',null,1,1)) then raise exception 'resolve'; end if;
end $$;
reset role;
do $$
begin
 if (select count(*) from public.estudo_student_state_versions where user_id='00000000-0000-4000-8000-000000000001') <> 60 then raise exception 'retention row count'; end if;
 if exists(select 1 from public.estudo_student_state_versions where id='00000000-0000-4000-8000-000000000004') then raise exception 'expired row kept'; end if;
 if (select count(*) from public.estudo_student_state_versions where user_id='00000000-0000-4000-8000-000000000002') <> 1 then raise exception 'foreign history modified'; end if;
end $$;
rollback;
