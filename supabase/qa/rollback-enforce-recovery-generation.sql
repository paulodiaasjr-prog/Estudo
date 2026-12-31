-- Rollback independente da Fase B (enforcement S2c):
-- Restaura EXECUTE para `authenticated` nas 3 RPCs legadas (mantendo PUBLIC e anon revogados conforme S1-B1),
-- permitindo reversão instantânea para compatibilidade com clientes pré-S2 sem tocar em dados ou em S1.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '30s';

revoke execute on function public.save_estudo_state(jsonb, bigint) from public, anon;
grant execute on function public.save_estudo_state(jsonb, bigint) to authenticated;

revoke execute on function public.resolve_estudo_sync_conflict_v2(text, jsonb, jsonb, bigint, bigint) from public, anon;
grant execute on function public.resolve_estudo_sync_conflict_v2(text, jsonb, jsonb, bigint, bigint) to authenticated;

revoke execute on function public.restore_estudo_state_version(uuid, bigint) from public, anon;
grant execute on function public.restore_estudo_state_version(uuid, bigint) to authenticated;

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
       or not has_function_privilege('authenticated', sig, 'EXECUTE') then
      raise exception 'Rollback S2c-enforce falhou em %', sig;
    end if;
  end loop;
end $$;

commit;
