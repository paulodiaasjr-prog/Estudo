-- CANDIDATO S1-B2 (A-09 — Revogação controlada da RPC legada v1 resolve_estudo_sync_conflict).
-- Separado de S1-B1 por ter dependência de ciclo de vida de clientes antigos:
-- nenhum cliente em main (b8b9c6c), integration/* ou qa/etapa-5.3-supabase (455bed1) chama a v1.
-- Mantém o corpo da função no catálogo para permitir rollback imediato sem perda de dados.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '30s';

do $$
declare
  f_v1 pg_proc%rowtype;
  f_v2 pg_proc%rowtype;
begin
  select * into strict f_v1 from pg_proc
  where oid = 'public.resolve_estudo_sync_conflict(text,jsonb,bigint,bigint)'::regprocedure;
  select * into strict f_v2 from pg_proc
  where oid = 'public.resolve_estudo_sync_conflict_v2(text,jsonb,jsonb,bigint,bigint)'::regprocedure;

  if pg_get_userbyid(f_v1.proowner) <> 'postgres'
     or f_v1.proconfig is distinct from array['search_path=""']::text[]
     or not f_v2.prosecdef
     or not has_function_privilege('authenticated', f_v2.oid, 'EXECUTE') then
    raise exception 'Precondição divergente para descontinuação da v1; migração interrompida';
  end if;
end $$;

revoke all on function public.resolve_estudo_sync_conflict(text, jsonb, bigint, bigint)
  from public, anon, authenticated;

do $$
begin
  if has_function_privilege('anon', 'public.resolve_estudo_sync_conflict(text,jsonb,bigint,bigint)', 'EXECUTE')
     or has_function_privilege('authenticated', 'public.resolve_estudo_sync_conflict(text,jsonb,bigint,bigint)', 'EXECUTE')
     or has_function_privilege('public', 'public.resolve_estudo_sync_conflict(text,jsonb,bigint,bigint)', 'EXECUTE')
     or not has_function_privilege('authenticated', 'public.resolve_estudo_sync_conflict_v2(text,jsonb,jsonb,bigint,bigint)', 'EXECUTE') then
    raise exception 'Pós-condição da revogação da v1 falhou; migração revertida';
  end if;
end $$;

commit;
