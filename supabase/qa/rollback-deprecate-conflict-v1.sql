-- Rollback de contingência exclusivamente para S1-B2 (reabilita EXECUTE da v1 para authenticated, mantendo anon revogado).
begin;
set local lock_timeout = '5s';
set local statement_timeout = '30s';

revoke all on function public.resolve_estudo_sync_conflict(text, jsonb, bigint, bigint) from public, anon;
grant execute on function public.resolve_estudo_sync_conflict(text, jsonb, bigint, bigint) to authenticated;

do $$
begin
  if has_function_privilege('anon', 'public.resolve_estudo_sync_conflict(text,jsonb,bigint,bigint)', 'EXECUTE')
     or not has_function_privilege('authenticated', 'public.resolve_estudo_sync_conflict(text,jsonb,bigint,bigint)', 'EXECUTE') then
    raise exception 'Rollback S1-B2 não confirmado';
  end if;
end $$;

commit;
