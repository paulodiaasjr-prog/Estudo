-- CANDIDATO MODULAR S2c (Fase B — Enforcement pós-rollout do frontend).
-- Revoga EXECUTE de `authenticated` (mantendo PUBLIC/anon revogados) nas 3 RPCs legadas de mutação
-- que não validam `recovery_generation`, impedindo que abas antigas ou clientes legados contornem
-- a proteção de geração após restauração de backup.
-- Os corpos das 3 RPCs são preservados intactos para rollback instantâneo sem perda de compatibilidade.
-- Pré-requisito obrigatório: `candidate-recovery-generation.sql` já aplicado E frontend S2c publicado.
-- Mantido fora de supabase/migrations/ até aprovação específica e autorização de Paulo Dias.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '30s';

-- Pré-condição: bloqueia enforcement se alguma das 4 RPCs S2c ou estudo_recovery_state estiver ausente
do $$
declare
  sig text;
begin
  if to_regclass('public.estudo_recovery_state') is null then
    raise exception 'Pré-condição S2c-enforce falhou: estudo_recovery_state ausente';
  end if;
  foreach sig in array array[
    'public.get_estudo_state_snapshot()',
    'public.save_estudo_state_v2(jsonb,bigint,uuid)',
    'public.resolve_estudo_sync_conflict_v3(text,jsonb,jsonb,bigint,bigint,uuid)',
    'public.restore_estudo_state_version_v2(uuid,bigint,uuid)'
  ] loop
    if to_regprocedure(sig) is null or not has_function_privilege('authenticated', sig, 'EXECUTE') then
      raise exception 'Pré-condição S2c-enforce falhou: % indisponível para authenticated', sig;
    end if;
  end loop;
end $$;

revoke execute on function public.save_estudo_state(jsonb, bigint) from public, anon, authenticated;
revoke execute on function public.resolve_estudo_sync_conflict_v2(text, jsonb, jsonb, bigint, bigint) from public, anon, authenticated;
revoke execute on function public.restore_estudo_state_version(uuid, bigint) from public, anon, authenticated;

do $$
declare
  sig text;
begin
  foreach sig in array array[
    'public.save_estudo_state(jsonb,bigint)',
    'public.resolve_estudo_sync_conflict_v2(text,jsonb,jsonb,bigint,bigint)',
    'public.restore_estudo_state_version(uuid,bigint)'
  ] loop
    if has_function_privilege('public', sig, 'EXECUTE')
       or has_function_privilege('anon', sig, 'EXECUTE')
       or has_function_privilege('authenticated', sig, 'EXECUTE') then
      raise exception 'Pós-condição S2c-enforce falhou: % ainda executável', sig;
    end if;
  end loop;
end $$;

commit;
