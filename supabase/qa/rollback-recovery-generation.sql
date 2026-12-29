-- Rollback independente exclusivamente para o candidato S2/S2c (geração durável de recuperação).
-- Garante reativação de EXECUTE para authenticated nas 3 RPCs legadas (caso o enforcement S2c estivesse ativo,
-- mantendo PUBLIC/anon revogados conforme S1-B1) e remove apenas os objetos aditivos de S2/S2c,
-- preservando integralmente as 4 tabelas e 8 RPCs da baseline / Bloco S1.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '30s';

revoke execute on function public.save_estudo_state(jsonb, bigint) from public, anon;
grant execute on function public.save_estudo_state(jsonb, bigint) to authenticated;
revoke execute on function public.resolve_estudo_sync_conflict_v2(text, jsonb, jsonb, bigint, bigint) from public, anon;
grant execute on function public.resolve_estudo_sync_conflict_v2(text, jsonb, jsonb, bigint, bigint) to authenticated;
revoke execute on function public.restore_estudo_state_version(uuid, bigint) from public, anon;
grant execute on function public.restore_estudo_state_version(uuid, bigint) to authenticated;

drop function if exists public.restore_estudo_state_version_v2(uuid, bigint, uuid);
drop function if exists public.resolve_estudo_sync_conflict_v3(text, jsonb, jsonb, bigint, bigint, uuid);
drop function if exists public.save_estudo_state_v2(jsonb, bigint, uuid);
drop function if exists public.get_estudo_state_snapshot();
drop table if exists public.estudo_recovery_state;

do $$
begin
  if to_regclass('public.estudo_recovery_state') is not null
     or to_regprocedure('public.get_estudo_state_snapshot()') is not null
     or to_regprocedure('public.save_estudo_state_v2(jsonb,bigint,uuid)') is not null
     or to_regprocedure('public.resolve_estudo_sync_conflict_v3(text,jsonb,jsonb,bigint,bigint,uuid)') is not null
     or to_regprocedure('public.restore_estudo_state_version_v2(uuid,bigint,uuid)') is not null then
    raise exception 'Rollback S2/S2c deixou objetos residuais';
  end if;
end $$;

commit;
