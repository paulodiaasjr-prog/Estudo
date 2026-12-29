-- Validação pós-correção de S1-B1 (A-09):
-- 1) Catálogo: anon e public sem EXECUTE nas 8 RPCs; authenticated com EXECUTE nas 7 ativas.
-- 2) Testes negativos reais como role `anon` (42501 insufficient_privilege na camada de permissão).
-- 3) Testes positivos como `authenticated` (estudante e admin) preservando isolamento e guards.
\set ON_ERROR_STOP on
begin;

insert into auth.users values
  ('00000000-0000-4000-8000-000000000101'),
  ('00000000-0000-4000-8000-000000000102');
insert into public.estudo_admins(user_id) values ('00000000-0000-4000-8000-000000000102');

-- 1) Catálogo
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
      raise exception 'anon/public ainda possui EXECUTE em %', sig;
    end if;
  end loop;
end $$;

-- 2) Testes negativos reais como `anon` (todas as 8 RPCs devem falhar com insufficient_privilege)
set local role anon;
do $$
begin
  begin perform public.is_estudo_admin(); raise exception 'anon executou is_estudo_admin'; exception when insufficient_privilege then null; end;
  begin perform * from public.save_estudo_state('{}'::jsonb, 0); raise exception 'anon executou save_estudo_state'; exception when insufficient_privilege then null; end;
  begin perform public.publish_estudo_questions('[]'::jsonb); raise exception 'anon executou publish_estudo_questions'; exception when insufficient_privilege then null; end;
  begin perform * from public.get_estudo_questions(10, 0); raise exception 'anon executou get_estudo_questions'; exception when insufficient_privilege then null; end;
  begin perform * from public.get_estudo_state_versions(10); raise exception 'anon executou get_estudo_state_versions'; exception when insufficient_privilege then null; end;
  begin perform * from public.resolve_estudo_sync_conflict('device', '{}'::jsonb, 0, 0); raise exception 'anon executou resolve v1'; exception when insufficient_privilege then null; end;
  begin perform * from public.resolve_estudo_sync_conflict_v2('device', '{}'::jsonb, null, 0, 0); raise exception 'anon executou resolve v2'; exception when insufficient_privilege then null; end;
  begin perform * from public.restore_estudo_state_version(gen_random_uuid(), 0); raise exception 'anon executou restore'; exception when insufficient_privilege then null; end;
end $$;

-- 3) Testes positivos e negativos como estudante autenticado (não-admin)
reset role;
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-000000000101', true);
do $$
declare
  v_ver_id uuid;
begin
  if public.is_estudo_admin() is distinct from false then raise exception 'estudante visto como admin'; end if;
  if not (select ok from public.save_estudo_state('{"a":1}'::jsonb, 0)) then raise exception 'estudante não salvou estado'; end if;
  perform * from public.get_estudo_questions(10, 0);
  if not (select ok from public.resolve_estudo_sync_conflict_v2('device', '{"a":2}'::jsonb, null, 1, 1)) then
    raise exception 'estudante não resolveu conflito v2';
  end if;
  select id into strict v_ver_id from public.get_estudo_state_versions(10) limit 1;
  if not (select ok from public.restore_estudo_state_version(v_ver_id, 2)) then
    raise exception 'estudante não restaurou versão';
  end if;
  begin
    perform public.publish_estudo_questions('[{"bankId":"qa-s1-q0","origin":"Orig S1","enunciado":"Enunciado S1","gabarito":"A","alternativas":{"A":"A","B":"B","C":"C","D":"D","E":"E"}}]'::jsonb);
    raise exception 'estudante não-admin publicou questões';
  exception when insufficient_privilege then null; end;
end $$;

-- 4) Teste positivo como administrador autenticado
reset role;
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-000000000102', true);
do $$
declare
  published integer;
begin
  if public.is_estudo_admin() is distinct from true then raise exception 'admin não reconhecido'; end if;
  select public.publish_estudo_questions('[{"bankId":"qa-s1-q1","origin":"Orig S1","enunciado":"Enunciado S1","gabarito":"A","alternativas":{"A":"A","B":"B","C":"C","D":"D","E":"E"}}]'::jsonb) into published;
  if published <> 1 then raise exception 'admin não publicou questão esperada (%)', published; end if;
end $$;

rollback;
