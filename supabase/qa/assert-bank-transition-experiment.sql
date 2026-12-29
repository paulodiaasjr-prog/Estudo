-- Experimento controlado em transação revertida para A-22 (estudo_bank_questions):
-- 1) Comprova que revogar SELECT diretamente em `estudo_bank_questions` quebra NÃO APENAS main (b8b9c6c),
--    mas também `get_estudo_questions()` (SECURITY INVOKER) e `DELETE ... WHERE` administrativo em qa!
-- 2) Comprova a alternativa segura para a Fase 2 (SOMENTE após aposentar main):
--    promover `get_estudo_questions` para SECURITY DEFINER e restringir a policy SELECT da tabela
--    a `public.is_estudo_admin()`, bloqueando leitura direta por estudantes sem quebrar admin DELETE/publish.
-- Esta transação termina com ROLLBACK e NÃO altera a schema QA nem o ambiente hospedado.
\set ON_ERROR_STOP on
begin;

insert into auth.users values
  ('00000000-0000-4000-8000-000000000301'),
  ('00000000-0000-4000-8000-000000000302');
insert into public.estudo_admins(user_id) values ('00000000-0000-4000-8000-000000000302');
insert into public.estudo_bank_questions(id, origin, question) values
  ('qa-a22-q1', 'Material A22', '{"enunciado":"Q1"}'::jsonb),
  ('qa-a22-q2', 'Material A22', '{"enunciado":"Q2"}'::jsonb);

-- Experimento 1: prova por que `revoke select on estudo_bank_questions from authenticated` ingênuo quebra QA + admin
savepoint sp_naive;
revoke select on public.estudo_bank_questions from authenticated;

set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-000000000301', true);
do $$
begin
  begin
    perform * from public.get_estudo_questions(10, 0);
    raise exception 'get_estudo_questions SECURITY INVOKER deveria falhar sem SELECT em estudo_bank_questions';
  exception when insufficient_privilege then null; end;
end $$;

reset role;
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-000000000302', true);
do $$
begin
  begin
    delete from public.estudo_bank_questions where id = 'qa-a22-q1';
    raise exception 'DELETE administrativo WHERE id deveria falhar sem SELECT em estudo_bank_questions';
  exception when insufficient_privilege then null; end;
end $$;

reset role;
rollback to savepoint sp_naive;

-- Experimento 2: Alternativa A segura para Fase 2 (pós-aposentadoria de main):
-- get_estudo_questions como SECURITY DEFINER + policy SELECT restrita a is_estudo_admin().
alter function public.get_estudo_questions(integer, integer) security definer;
drop policy if exists "Authenticated users read shared question library" on public.estudo_bank_questions;
create policy "Admins read shared question library directly"
  on public.estudo_bank_questions for select to authenticated
  using (public.is_estudo_admin());

-- Estudante autenticado: leitura direta na tabela retorna 0 linhas; RPC get_estudo_questions retorna as 2 questões!
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-000000000301', true);
do $$
declare
  direct_rows integer;
  rpc_rows integer;
begin
  select count(*) into direct_rows from public.estudo_bank_questions;
  select count(*) into rpc_rows from public.get_estudo_questions(10, 0);
  if direct_rows <> 0 then raise exception 'Estudante leu % linhas diretamente da tabela na Alternativa A', direct_rows; end if;
  if rpc_rows <> 2 then raise exception 'Estudante deveria ler 2 linhas via RPC na Alternativa A, leu %', rpc_rows; end if;
end $$;

-- Administrador autenticado: publish_estudo_questions e DELETE ... WHERE id/origin seguem 100% funcionais!
reset role;
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-000000000302', true);
do $$
declare
  pub integer;
  rem integer;
begin
  select public.publish_estudo_questions('[{"bankId":"qa-a22-q3","origin":"Material A22","enunciado":"Enunciado Q3","gabarito":"B","alternativas":{"A":"A","B":"B","C":"C","D":"D","E":"E"}}]'::jsonb) into pub;
  if pub <> 1 then raise exception 'Admin falhou em publish_estudo_questions (%)', pub; end if;
  delete from public.estudo_bank_questions where id = 'qa-a22-q1';
  delete from public.estudo_bank_questions where origin = 'Material A22';
  select count(*) into rem from public.estudo_bank_questions;
  if rem <> 0 then raise exception 'Admin DELETE não removeu questões na Alternativa A (restaram %)', rem; end if;
end $$;

-- Anon segue bloqueado na tabela e na RPC
reset role;
set local role anon;
do $$
begin
  begin perform * from public.estudo_bank_questions; raise exception 'anon leu estudo_bank_questions'; exception when insufficient_privilege then null; end;
  begin perform * from public.get_estudo_questions(10, 0); raise exception 'anon chamou get_estudo_questions'; exception when insufficient_privilege then null; end;
end $$;

reset role;
rollback;
