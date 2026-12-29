-- Validação completa pós-correção de S1-C (A-16 — Retenção determinística por grupo conflict_id):
-- 1) 30 pares (60 linhas) + 1 before_restore (61) -> mantém 59 linhas (1 restore + 29 pares íntegros, 0 pares divididos).
-- 2) 2º before_restore sobre 59 linhas -> mantém exatamente 60 linhas (2 restores + 29 pares íntegros, 0 pares divididos).
-- 3) Timestamps idênticos (empate total de created_at em 35 pares) -> precedência determinística por (created_at, revision, conflict_id), 60 linhas, 30 pares íntegros.
-- 4) Expiração TTL 30 dias + bloqueio de restauração de versão expirada (P0002).
-- 5) Compatibilidade de get_estudo_state_versions(60) (pares adjacentes cloud->device) e restore_estudo_state_version.
-- 6) Isolamento estrito entre contas A e B (limpeza de A jamais afeta linhas de B; B não lê nem restaura versões de A).
\set ON_ERROR_STOP on
begin;

insert into auth.users values
  ('00000000-0000-4000-8000-000000000201'),
  ('00000000-0000-4000-8000-000000000202');

insert into public.estudo_student_states(user_id, data, revision) values
  ('00000000-0000-4000-8000-000000000201', '{"owner":"A","rev":1}', 1),
  ('00000000-0000-4000-8000-000000000202', '{"owner":"B","rev":1}', 1);

-- Conta B recebe 1 par expirado e 1 par recente (jamais podem ser tocados pela retenção da Conta A).
insert into public.estudo_student_state_versions(conflict_id, user_id, source, revision, data, created_at) values
  ('00000000-0000-4000-8000-bbbbbbbb0001', '00000000-0000-4000-8000-000000000202', 'cloud', 1, '{"owner":"B"}', now() - interval '31 days'),
  ('00000000-0000-4000-8000-bbbbbbbb0001', '00000000-0000-4000-8000-000000000202', 'device', 1, '{"owner":"B"}', now() - interval '31 days'),
  ('00000000-0000-4000-8000-bbbbbbbb0002', '00000000-0000-4000-8000-000000000202', 'cloud', 2, '{"owner":"B"}', now() - interval '1 hour'),
  ('00000000-0000-4000-8000-bbbbbbbb0002', '00000000-0000-4000-8000-000000000202', 'device', 2, '{"owner":"B"}', now() - interval '1 hour');

-- Caso 1 + 4: Conta A recebe 1 par expirado (31 dias) + 30 pares recentes (60 linhas) com timestamps distintos.
insert into public.estudo_student_state_versions(id, conflict_id, user_id, source, revision, data, created_at) values
  ('00000000-0000-4000-8000-aaaaaaaa9999', '00000000-0000-4000-8000-aaaaaaaa0000', '00000000-0000-4000-8000-000000000201', 'cloud', 0, '{"expired":true}', now() - interval '31 days'),
  ('00000000-0000-4000-8000-aaaaaaaa9998', '00000000-0000-4000-8000-aaaaaaaa0000', '00000000-0000-4000-8000-000000000201', 'device', 0, '{"expired":true}', now() - interval '31 days');

do $$
declare
  i integer;
  cid uuid;
  ts timestamptz;
begin
  for i in 1..30 loop
    cid := ('00000000-0000-4000-8000-00000000' || lpad(to_hex(i), 4, '0'))::uuid;
    ts := now() - ((31 - i) * interval '1 minute');
    insert into public.estudo_student_state_versions(conflict_id, user_id, source, revision, data, created_at)
    values
      (cid, '00000000-0000-4000-8000-000000000201', 'cloud', i, jsonb_build_object('pair', i, 'src', 'cloud'), ts),
      (cid, '00000000-0000-4000-8000-000000000201', 'device', i, jsonb_build_object('pair', i, 'src', 'device'), ts);
  end loop;
end $$;

set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-000000000201', true);

-- Restauração sobre versão expirada deve falhar com no_data_found (P0002)
do $$
begin
  begin
    perform * from public.restore_estudo_state_version('00000000-0000-4000-8000-aaaaaaaa9999', 1);
    raise exception 'Restauração de versão expirada permitida';
  exception when no_data_found then null; end;
end $$;

-- 1ª restauração válida (adiciona 1 before_restore -> 61 ativos -> deve manter 59: 1 restore + 29 pares íntegros; par #1 removido por inteiro)
do $$
declare
  v_target uuid;
  v_rev bigint;
begin
  select id into strict v_target from public.get_estudo_state_versions(60) where source = 'cloud' limit 1;
  select revision into strict v_rev from public.restore_estudo_state_version(v_target, 1) where ok;
  if v_rev <> 2 then raise exception 'Revisão pós-restore esperada=2, obtida=%', v_rev; end if;
end $$;

reset role;
do $$
declare
  total_a integer;
  split_a integer;
  pair1_left integer;
  expired_left integer;
begin
  select count(*) into total_a from public.estudo_student_state_versions where user_id = '00000000-0000-4000-8000-000000000201';
  select count(*) into split_a from (
    select conflict_id from public.estudo_student_state_versions
    where user_id = '00000000-0000-4000-8000-000000000201' and source in ('cloud', 'device')
    group by conflict_id having count(*) <> 2
  ) s;
  select count(*) into pair1_left from public.estudo_student_state_versions
  where user_id = '00000000-0000-4000-8000-000000000201'
    and conflict_id = '00000000-0000-4000-8000-000000000001';
  select count(*) into expired_left from public.estudo_student_state_versions
  where user_id = '00000000-0000-4000-8000-000000000201'
    and conflict_id = '00000000-0000-4000-8000-aaaaaaaa0000';

  if total_a <> 59 then raise exception 'Caso 1 falhou: esperado 59 linhas (1 restore + 29 pares), obtido %', total_a; end if;
  if split_a <> 0 then raise exception 'Caso 1 falhou: % pares divididos', split_a; end if;
  if pair1_left <> 0 then raise exception 'Caso 1 falhou: par mais antigo (#1) deveria sair por inteiro, restaram %', pair1_left; end if;
  if expired_left <> 0 then raise exception 'Caso 4 falhou: par expirado permaneceu (%)', expired_left; end if;
end $$;

-- Caso 2: 2ª restauração sobre 59 linhas -> 60 linhas exatas (2 restores + 29 pares íntegros, 0 divididos)
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-000000000201', true);
do $$
declare
  v_target uuid;
  v_rev bigint;
begin
  select id into strict v_target from public.get_estudo_state_versions(60) where source = 'device' limit 1;
  select revision into strict v_rev from public.restore_estudo_state_version(v_target, 2) where ok;
  if v_rev <> 3 then raise exception 'Revisão pós-2º-restore esperada=3, obtida=%', v_rev; end if;
end $$;

reset role;
do $$
declare
  total_a integer;
  split_a integer;
begin
  select count(*) into total_a from public.estudo_student_state_versions where user_id = '00000000-0000-4000-8000-000000000201';
  select count(*) into split_a from (
    select conflict_id from public.estudo_student_state_versions
    where user_id = '00000000-0000-4000-8000-000000000201' and source in ('cloud', 'device')
    group by conflict_id having count(*) <> 2
  ) s;
  if total_a <> 60 or split_a <> 0 then
    raise exception 'Caso 2 falhou: total=%, split=%', total_a, split_a;
  end if;
end $$;

-- Caso 3: Empate total de timestamps (35 pares com EXATAMENTE o mesmo created_at) + novo resolve_estudo_sync_conflict_v2
delete from public.estudo_student_state_versions where user_id = '00000000-0000-4000-8000-000000000201';
do $$
declare
  i integer;
  cid uuid;
  tied_ts timestamptz := now() - interval '5 minutes';
begin
  for i in 1..35 loop
    cid := ('00000000-0000-4000-8000-11111111' || lpad(to_hex(i), 4, '0'))::uuid;
    -- Revisões empatadas em grupos de 5 para exercitar também o 3º nível de desempate (conflict_id desc)
    insert into public.estudo_student_state_versions(conflict_id, user_id, source, revision, data, created_at)
    values
      (cid, '00000000-0000-4000-8000-000000000201', 'cloud', (i - 1) / 5 + 1, jsonb_build_object('tied', i, 'src', 'cloud'), tied_ts),
      (cid, '00000000-0000-4000-8000-000000000201', 'device', (i - 1) / 5 + 1, jsonb_build_object('tied', i, 'src', 'device'), tied_ts);
  end loop;
end $$;

set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-000000000201', true);
do $$
declare
  v_new_cid uuid;
  ordered_ok boolean;
begin
  select conflict_id into strict v_new_cid
  from public.resolve_estudo_sync_conflict_v2('device', '{"owner":"A","after_tie":true}', null, 3, 3)
  where ok;

  -- Caso 5: get_estudo_state_versions(60) retorna 60 linhas com pares adjacentes (cloud antes de device)
  with rows as (
    select row_number() over () as rn, conflict_id, source
    from public.get_estudo_state_versions(60)
  )
  select count(*) = 60
     and bool_and(case when rn % 2 = 1 then source = 'cloud' else source = 'device' end)
     and (select count(*) from rows r1 join rows r2 on r2.rn = r1.rn + 1 where r1.rn % 2 = 1 and r1.conflict_id = r2.conflict_id) = 30
  into ordered_ok
  from rows;

  if not ordered_ok then
    raise exception 'Caso 5 falhou: get_estudo_state_versions(60) não preservou pares adjacentes cloud->device';
  end if;
end $$;

reset role;
do $$
declare
  total_a integer;
  split_a integer;
  low_kept integer;
  high_kept integer;
  total_b integer;
begin
  select count(*) into total_a from public.estudo_student_state_versions where user_id = '00000000-0000-4000-8000-000000000201';
  select count(*) into split_a from (
    select conflict_id from public.estudo_student_state_versions
    where user_id = '00000000-0000-4000-8000-000000000201'
    group by conflict_id having count(*) <> 2
  ) s;
  -- Dos 35 empatados + 1 novo (total 36 pares), os 6 pares de menor precedência (i=1..6) devem sair por inteiro e i=7..35 + novo ficam
  select count(*) into low_kept from public.estudo_student_state_versions
  where user_id = '00000000-0000-4000-8000-000000000201'
    and conflict_id in (
      '00000000-0000-4000-8000-111111110001','00000000-0000-4000-8000-111111110002',
      '00000000-0000-4000-8000-111111110003','00000000-0000-4000-8000-111111110004',
      '00000000-0000-4000-8000-111111110005','00000000-0000-4000-8000-111111110006'
    );
  select count(*) into high_kept from public.estudo_student_state_versions
  where user_id = '00000000-0000-4000-8000-000000000201'
    and conflict_id = '00000000-0000-4000-8000-111111110007';
  select count(*) into total_b from public.estudo_student_state_versions where user_id = '00000000-0000-4000-8000-000000000202';

  if total_a <> 60 or split_a <> 0 then raise exception 'Caso 3 falhou: total=%, split=%', total_a, split_a; end if;
  if low_kept <> 0 or high_kept <> 2 then raise exception 'Caso 3 precedência determinística falhou: low_kept=%, high_kept=%', low_kept, high_kept; end if;
  if total_b <> 4 then raise exception 'Caso 6 isolamento falhou: linhas de B alteradas (total_b=%)', total_b; end if;
end $$;

-- Caso 6b: Conta B não lê nem consegue restaurar versão da Conta A
do $$
declare
  a_ver_id uuid;
begin
  select id into strict a_ver_id from public.estudo_student_state_versions
  where user_id = '00000000-0000-4000-8000-000000000201' limit 1;
  perform set_config('qa.a_ver_id', a_ver_id::text, true);
end $$;

set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-000000000202', true);
do $$
declare
  b_count integer;
  a_ver_id uuid := current_setting('qa.a_ver_id')::uuid;
begin
  select count(*) into b_count from public.get_estudo_state_versions(60);
  if b_count <> 2 then raise exception 'Conta B deveria enxergar apenas seus 2 snapshots ativos, viu %', b_count; end if;
  begin
    perform * from public.restore_estudo_state_version(a_ver_id, 1);
    raise exception 'Conta B conseguiu restaurar snapshot da Conta A';
  exception when no_data_found then null; end;
end $$;

rollback;
