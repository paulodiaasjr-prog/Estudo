-- Reprodução pré-correção de A-09: sob default privileges do Supabase,
-- `revoke all ... from public` NÃO remove EXECUTE concedido diretamente a `anon`.
\set ON_ERROR_STOP on
begin;

do $$
declare
  exposed_fn text;
begin
  foreach exposed_fn in array array[
    'public.is_estudo_admin()',
    'public.publish_estudo_questions(jsonb)',
    'public.get_estudo_questions(integer,integer)',
    'public.get_estudo_state_versions(integer)',
    'public.resolve_estudo_sync_conflict(text,jsonb,bigint,bigint)',
    'public.restore_estudo_state_version(uuid,bigint)'
  ] loop
    if not has_function_privilege('anon', exposed_fn, 'EXECUTE') then
      raise exception 'Exposição esperada de A-09 não reproduzida para %', exposed_fn;
    end if;
  end loop;
end $$;

set local role anon;
do $$
begin
  -- Sem revogação explícita de `anon`, is_estudo_admin() executa sem erro 42501 e retorna false.
  if public.is_estudo_admin() is distinct from false then
    raise exception 'Retorno inesperado de is_estudo_admin() como anon';
  end if;
end $$;

rollback;
