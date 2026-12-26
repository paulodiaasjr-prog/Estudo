-- ESTUDO — Etapa 2: gateway autenticado de leitura da biblioteca
-- Executar no SQL Editor do Supabase antes de publicar a versão que chama esta RPC.
-- Migração aditiva: mantém o SELECT direto temporariamente para não quebrar
-- o cliente de produção ainda em circulação. A revogação desse SELECT será
-- feita junto ao rollout do controle de planos e permissões por usuário.

create or replace function public.get_estudo_questions(
  p_limit integer default 1000,
  p_offset integer default 0
)
returns table (id text, origin text, question jsonb, updated_at timestamptz)
language plpgsql
stable
security invoker
set search_path = ''
as $$
declare
  v_limit integer := least(greatest(coalesce(p_limit, 1000), 1), 1000);
  v_offset integer := greatest(coalesce(p_offset, 0), 0);
begin
  if (select auth.uid()) is null then
    raise exception 'Autenticação obrigatória.' using errcode = '42501';
  end if;
  return query
    select q.id, q.origin, q.question, q.updated_at
    from public.estudo_bank_questions q
    order by q.updated_at asc, q.id asc
    limit v_limit offset v_offset;
end;
$$;

revoke all on function public.get_estudo_questions(integer, integer) from public;
grant execute on function public.get_estudo_questions(integer, integer) to authenticated;

-- Verificações:
-- select has_function_privilege('authenticated', 'public.get_estudo_questions(integer,integer)', 'EXECUTE');
-- O SELECT direto continua habilitado temporariamente por compatibilidade; a
-- revogação deve ocorrer apenas quando os clientes estiverem usando esta RPC.
