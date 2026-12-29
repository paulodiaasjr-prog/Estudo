-- CANDIDATO S1-B1 (A-09 — Revogação de EXECUTE para PUBLIC e anon nas 8 RPCs).
-- NÃO altera dados, tabelas, RLS, corpos de funções nem permissões de `authenticated`.
-- Compatível com main (b8b9c6c) e qa/etapa-5.3-supabase (455bed1).
-- Mantido fora de supabase/migrations/ até aprovação específica no Bloco S2.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '30s';

do $$
declare
  sig text;
  f pg_proc%rowtype;
begin
  foreach sig in array array[
    'public.is_estudo_admin()',
    'public.save_estudo_state(jsonb,bigint)',
    'public.publish_estudo_questions(jsonb)',
    'public.get_estudo_questions(integer,integer)',
    'public.get_estudo_state_versions(integer)',
    'public.resolve_estudo_sync_conflict(text,jsonb,bigint,bigint)',
    'public.resolve_estudo_sync_conflict_v2(text,jsonb,jsonb,bigint,bigint)',
    'public.restore_estudo_state_version(uuid,bigint)'
  ] loop
    select * into strict f from pg_proc where oid = sig::regprocedure;
    if pg_get_userbyid(f.proowner) <> 'postgres'
       or f.proconfig is distinct from array['search_path=""']::text[] then
      raise exception 'Precondição divergente para % (owner=%, config=%); migração interrompida',
        sig, pg_get_userbyid(f.proowner), f.proconfig;
    end if;
  end loop;
end $$;

revoke all on function public.is_estudo_admin() from public, anon;
revoke all on function public.save_estudo_state(jsonb, bigint) from public, anon;
revoke all on function public.publish_estudo_questions(jsonb) from public, anon;
revoke all on function public.get_estudo_questions(integer, integer) from public, anon;
revoke all on function public.get_estudo_state_versions(integer) from public, anon;
revoke all on function public.resolve_estudo_sync_conflict(text, jsonb, bigint, bigint) from public, anon;
revoke all on function public.resolve_estudo_sync_conflict_v2(text, jsonb, jsonb, bigint, bigint) from public, anon;
revoke all on function public.restore_estudo_state_version(uuid, bigint) from public, anon;

-- Garante EXECUTE para `authenticated` nas 7 RPCs ativas (preserva o estado atual da v1 legada).
grant execute on function public.is_estudo_admin() to authenticated;
grant execute on function public.save_estudo_state(jsonb, bigint) to authenticated;
grant execute on function public.publish_estudo_questions(jsonb) to authenticated;
grant execute on function public.get_estudo_questions(integer, integer) to authenticated;
grant execute on function public.get_estudo_state_versions(integer) to authenticated;
grant execute on function public.resolve_estudo_sync_conflict_v2(text, jsonb, jsonb, bigint, bigint) to authenticated;
grant execute on function public.restore_estudo_state_version(uuid, bigint) to authenticated;

do $$
declare
  sig text;
begin
  foreach sig in array array[
    'public.is_estudo_admin()',
    'public.save_estudo_state(jsonb,bigint)',
    'public.publish_estudo_questions(jsonb)',
    'public.get_estudo_questions(integer,integer)',
    'public.get_estudo_state_versions(integer)',
    'public.resolve_estudo_sync_conflict(text,jsonb,bigint,bigint)',
    'public.resolve_estudo_sync_conflict_v2(text,jsonb,jsonb,bigint,bigint)',
    'public.restore_estudo_state_version(uuid,bigint)'
  ] loop
    if has_function_privilege('anon', sig, 'EXECUTE')
       or has_function_privilege('public', sig, 'EXECUTE') then
      raise exception 'Pós-condição falhou: anon/public ainda têm EXECUTE em %', sig;
    end if;
  end loop;

  foreach sig in array array[
    'public.is_estudo_admin()',
    'public.save_estudo_state(jsonb,bigint)',
    'public.publish_estudo_questions(jsonb)',
    'public.get_estudo_questions(integer,integer)',
    'public.get_estudo_state_versions(integer)',
    'public.resolve_estudo_sync_conflict_v2(text,jsonb,jsonb,bigint,bigint)',
    'public.restore_estudo_state_version(uuid,bigint)'
  ] loop
    if not has_function_privilege('authenticated', sig, 'EXECUTE') then
      raise exception 'Pós-condição falhou: authenticated perdeu EXECUTE em %', sig;
    end if;
  end loop;
end $$;

commit;
