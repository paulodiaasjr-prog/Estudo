-- Reprodução pré-correção da ressalva residual de A-16 (TTL misto de 30 dias no mesmo conflict_id):
-- Comprova que, antes da correção por grupo coerente (baseline e candidato S1-C inicial 11c0d47),
-- um par com o mesmo conflict_id tendo `cloud` a 31 dias e `device` a 29 dias:
--   1) é dividido na listagem (`get_estudo_state_versions` devolve apenas `device`, omitindo `cloud`);
--   2) falha na restauração de `cloud` com `no_data_found` (P0002);
--   3) tem `cloud` apagado na retenção de escrita (`resolve_estudo_sync_conflict_v2`), deixando `device` órfão.
\set ON_ERROR_STOP on
begin;

insert into auth.users values ('00000000-0000-4000-8000-000000000251');
insert into public.estudo_student_states(user_id, data, revision)
values ('00000000-0000-4000-8000-000000000251', '{"rev":1}', 1);

insert into public.estudo_student_state_versions(id, conflict_id, user_id, source, revision, data, created_at)
values
  ('00000000-0000-4000-8000-cccc00000001', '00000000-0000-4000-8000-cccccccc0001', '00000000-0000-4000-8000-000000000251', 'cloud', 1, '{"src":"cloud","age":"31d"}', now() - interval '31 days'),
  ('00000000-0000-4000-8000-cccc00000002', '00000000-0000-4000-8000-cccccccc0001', '00000000-0000-4000-8000-000000000251', 'device', 1, '{"src":"device","age":"29d"}', now() - interval '29 days');

set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-000000000251', true);

do $$
declare
  listed_count integer;
begin
  -- 1) Listagem devolve apenas 1 linha (metade do par)
  select count(*) into listed_count
  from public.get_estudo_state_versions(60)
  where conflict_id = '00000000-0000-4000-8000-cccccccc0001';
  if listed_count <> 1 then
    raise exception 'Esperada reprodução de divisão na listagem (1 linha), obtido %', listed_count;
  end if;

  -- 2) Restauração da metade de 31 dias falha com P0002
  begin
    perform * from public.restore_estudo_state_version('00000000-0000-4000-8000-cccc00000001', 1);
    raise exception 'Esperada rejeição P0002 na restauração de cloud (31d) antes da correção';
  exception when no_data_found then null; end;

  -- 3) Escrita dispara limpeza e divide o par no banco
  if not (select ok from public.resolve_estudo_sync_conflict_v2('device', '{"rev":2}', null, 1, 1)) then
    raise exception 'Falha em resolve_estudo_sync_conflict_v2 na reprodução';
  end if;
end $$;

reset role;
do $$
declare
  remaining_in_group integer;
  remaining_source text;
begin
  select count(*), min(source) into remaining_in_group, remaining_source
  from public.estudo_student_state_versions
  where user_id = '00000000-0000-4000-8000-000000000251'
    and conflict_id = '00000000-0000-4000-8000-cccccccc0001';
  if remaining_in_group <> 1 or remaining_source <> 'device' then
    raise exception 'Esperado par dividido com apenas device órfão (1/device), obtido %/%', remaining_in_group, remaining_source;
  end if;
end $$;

rollback;
