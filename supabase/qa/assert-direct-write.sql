\set ON_ERROR_STOP on
begin;
insert into auth.users values ('00000000-0000-4000-8000-000000000001');
set local role authenticated;
select set_config('request.jwt.claim.sub','00000000-0000-4000-8000-000000000001',true);
select * from public.save_estudo_state('{"qa":"A"}',0);
do $$
begin
 update public.estudo_student_states set data='{"qa":"direct"}', revision=1;
 if not found then raise exception 'expected existing bypass not reproduced'; end if;
 if (select data from public.estudo_student_states) <> '{"qa":"direct"}'::jsonb then raise exception 'bypass not reproduced'; end if;
end $$;
rollback;
