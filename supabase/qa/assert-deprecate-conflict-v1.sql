-- Validação pós-correção de S1-B2 (A-09 — descontinuação da RPC legada v1).
\set ON_ERROR_STOP on
begin;

insert into auth.users values ('00000000-0000-4000-8000-000000000109');
insert into public.estudo_student_states(user_id, data, revision)
values ('00000000-0000-4000-8000-000000000109', '{"v":1}', 1);

set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-000000000109', true);

do $$
begin
  begin
    perform * from public.resolve_estudo_sync_conflict('device', '{"v":2}'::jsonb, 1, 1);
    raise exception 'authenticated conseguiu chamar RPC legada v1 após S1-B2';
  exception when insufficient_privilege then null; end;

  if not (select ok from public.resolve_estudo_sync_conflict_v2('device', '{"v":2}'::jsonb, null, 1, 1)) then
    raise exception 'resolve_estudo_sync_conflict_v2 deixou de funcionar após revogação da v1';
  end if;
end $$;

rollback;
