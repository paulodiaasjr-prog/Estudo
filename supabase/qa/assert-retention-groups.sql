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

-- Caso 7: TTL misto no mesmo conflict_id (cloud=31d, device=29d) — retenção, listagem adjacente, restauração da metade 31d e contagem no teto de 60
reset role;
delete from public.estudo_student_state_versions where user_id = '00000000-0000-4000-8000-000000000201';
update public.estudo_student_states set revision = 10, data = '{"owner":"A","rev":10}' where user_id = '00000000-0000-4000-8000-000000000201';
insert into public.estudo_student_state_versions(id, conflict_id, user_id, source, revision, data, created_at) values
  -- Par totalmente expirado (ambos 31d -> deve expirar atomicamente)
  ('00000000-0000-4000-8000-dddd00000001', '00000000-0000-4000-8000-dddddddd0000', '00000000-0000-4000-8000-000000000201', 'cloud', 8, '{"expired":true}', now() - interval '31 days'),
  ('00000000-0000-4000-8000-dddd00000002', '00000000-0000-4000-8000-dddddddd0000', '00000000-0000-4000-8000-000000000201', 'device', 8, '{"expired":true}', now() - interval '31 days'),
  -- Par intermediário (29d 12h) para testar adjacência do par misto acima dele
  ('00000000-0000-4000-8000-dddd00000003', '00000000-0000-4000-8000-dddddddd0002', '00000000-0000-4000-8000-000000000201', 'cloud', 9, '{"mid":"cloud"}', now() - interval '29 days 12 hours'),
  ('00000000-0000-4000-8000-dddd00000004', '00000000-0000-4000-8000-dddddddd0002', '00000000-0000-4000-8000-000000000201', 'device', 9, '{"mid":"device"}', now() - interval '29 days 12 hours'),
  -- Par em TTL misto: cloud=31d, device=29d (grupo ativo com group_created_at = 29d)
  ('00000000-0000-4000-8000-dddd00000005', '00000000-0000-4000-8000-dddddddd0001', '00000000-0000-4000-8000-000000000201', 'cloud', 10, '{"mixed":"cloud_31d"}', now() - interval '31 days'),
  ('00000000-0000-4000-8000-dddd00000006', '00000000-0000-4000-8000-dddddddd0001', '00000000-0000-4000-8000-000000000201', 'device', 10, '{"mixed":"device_29d"}', now() - interval '29 days');

set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-000000000201', true);
do $$
declare
  listed_ok boolean;
  v_rev bigint;
  v_data jsonb;
begin
  -- Listagem devolve 4 linhas (par misto adjacente cloud->device seguido do par 29d12h; par 31d/31d oculto)
  with rows as (
    select row_number() over () as rn, conflict_id, source
    from public.get_estudo_state_versions(60)
  )
  select count(*) = 4
     and bool_and(case
       when rn = 1 then conflict_id = '00000000-0000-4000-8000-dddddddd0001' and source = 'cloud'
       when rn = 2 then conflict_id = '00000000-0000-4000-8000-dddddddd0001' and source = 'device'
       when rn = 3 then conflict_id = '00000000-0000-4000-8000-dddddddd0002' and source = 'cloud'
       when rn = 4 then conflict_id = '00000000-0000-4000-8000-dddddddd0002' and source = 'device'
       else false end)
  into listed_ok
  from rows;
  if not listed_ok then
    raise exception 'Caso 7 falhou: listagem não preservou par misto (31d/29d) adjacente cloud->device';
  end if;

  -- Restauração da metade cloud (31d) do par misto deve funcionar e preservar o par inteiro após a limpeza
  select revision, state_data into strict v_rev, v_data
  from public.restore_estudo_state_version('00000000-0000-4000-8000-dddd00000005', 10)
  where ok;
  if v_rev <> 11 or v_data <> '{"mixed":"cloud_31d"}'::jsonb then
    raise exception 'Caso 7 falhou: restauração de cloud (31d) do par misto devolveu rev=% data=%', v_rev, v_data;
  end if;

  -- Escrita via resolve_estudo_sync_conflict_v2 também preserva o par misto inteiro
  if not (select ok from public.resolve_estudo_sync_conflict_v2('device', '{"owner":"A","rev":12}', null, 11, 11)) then
    raise exception 'Caso 7 falhou: resolve_estudo_sync_conflict_v2 falhou';
  end if;
end $$;

reset role;
do $$
declare
  mixed_left integer;
  expired_left integer;
begin
  select count(*) into mixed_left from public.estudo_student_state_versions
  where user_id = '00000000-0000-4000-8000-000000000201'
    and conflict_id = '00000000-0000-4000-8000-dddddddd0001';
  select count(*) into expired_left from public.estudo_student_state_versions
  where user_id = '00000000-0000-4000-8000-000000000201'
    and conflict_id = '00000000-0000-4000-8000-dddddddd0000';
  if mixed_left <> 2 then
    raise exception 'Caso 7 falhou: par misto (31d/29d) deveria permanecer com 2 linhas, restaram %', mixed_left;
  end if;
  if expired_left <> 0 then
    raise exception 'Caso 7 falhou: par totalmente expirado (31d/31d) deveria sair inteiro, restaram %', expired_left;
  end if;
end $$;

-- Conta B não pode restaurar nem ler a metade 31d do par misto de Conta A
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-000000000202', true);
do $$
begin
  begin
    perform * from public.restore_estudo_state_version('00000000-0000-4000-8000-dddd00000005', 1);
    raise exception 'Caso 7 isolamento falhou: Conta B restaurou par misto da Conta A';
  exception when no_data_found then null; end;
end $$;

-- Caso 7b: Par em TTL misto conta como group_size=2 no teto de 60 e sai por inteiro ao ser deslocado (61 -> 59)
reset role;
delete from public.estudo_student_state_versions where user_id = '00000000-0000-4000-8000-000000000201';
update public.estudo_student_states set revision = 15, data = '{"owner":"A","rev":15}' where user_id = '00000000-0000-4000-8000-000000000201';
insert into public.estudo_student_state_versions(id, conflict_id, user_id, source, revision, data, created_at) values
  ('00000000-0000-4000-8000-dddd00000015', '00000000-0000-4000-8000-dddddddd0011', '00000000-0000-4000-8000-000000000201', 'cloud', 1, '{"mixed_cap":"cloud"}', now() - interval '31 days'),
  ('00000000-0000-4000-8000-dddd00000016', '00000000-0000-4000-8000-dddddddd0011', '00000000-0000-4000-8000-000000000201', 'device', 1, '{"mixed_cap":"device"}', now() - interval '29 days');
do $$
declare
  i integer;
  cid uuid;
begin
  for i in 1..29 loop
    cid := ('00000000-0000-4000-8000-33333333' || lpad(to_hex(i), 4, '0'))::uuid;
    insert into public.estudo_student_state_versions(conflict_id, user_id, source, revision, data, created_at) values
      (cid, '00000000-0000-4000-8000-000000000201', 'cloud', 10 + i, '{}', now() - ((30 - i) * interval '1 minute')),
      (cid, '00000000-0000-4000-8000-000000000201', 'device', 10 + i, '{}', now() - ((30 - i) * interval '1 minute'));
  end loop;
end $$;

set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-000000000201', true);
do $$
declare
  v_target uuid;
begin
  select id into strict v_target from public.get_estudo_state_versions(60) where source = 'cloud' limit 1;
  if not (select ok from public.restore_estudo_state_version(v_target, 15)) then
    raise exception 'Caso 7b falhou em restore_estudo_state_version';
  end if;
end $$;

reset role;
do $$
declare
  total_a integer;
  mixed_left integer;
  split_a integer;
begin
  select count(*) into total_a from public.estudo_student_state_versions where user_id = '00000000-0000-4000-8000-000000000201';
  select count(*) into mixed_left from public.estudo_student_state_versions
  where user_id = '00000000-0000-4000-8000-000000000201'
    and conflict_id = '00000000-0000-4000-8000-dddddddd0011';
  select count(*) into split_a from (
    select conflict_id from public.estudo_student_state_versions
    where user_id = '00000000-0000-4000-8000-000000000201' and source in ('cloud', 'device')
    group by conflict_id having count(*) <> 2
  ) s;
  if total_a <> 59 or mixed_left <> 0 or split_a <> 0 then
    raise exception 'Caso 7b falhou: total=%, mixed_left=%, split=%', total_a, mixed_left, split_a;
  end if;
end $$;

-- Caso 8: Limites ímpares em get_estudo_state_versions(p_limit) (0 pares divididos e respeito estrito a <= p_limit)
reset role;
delete from public.estudo_student_state_versions where user_id = '00000000-0000-4000-8000-000000000201';
insert into public.estudo_student_state_versions(conflict_id, user_id, source, revision, data, created_at) values
  ('00000000-0000-4000-8000-eeee00000001', '00000000-0000-4000-8000-000000000201', 'cloud', 1, '{}', now() - interval '3 minutes'),
  ('00000000-0000-4000-8000-eeee00000001', '00000000-0000-4000-8000-000000000201', 'device', 1, '{}', now() - interval '3 minutes'),
  ('00000000-0000-4000-8000-eeee00000002', '00000000-0000-4000-8000-000000000201', 'cloud', 2, '{}', now() - interval '2 minutes'),
  ('00000000-0000-4000-8000-eeee00000002', '00000000-0000-4000-8000-000000000201', 'device', 2, '{}', now() - interval '2 minutes'),
  ('00000000-0000-4000-8000-eeee00000003', '00000000-0000-4000-8000-000000000201', 'cloud', 3, '{}', now() - interval '1 minute'),
  ('00000000-0000-4000-8000-eeee00000003', '00000000-0000-4000-8000-000000000201', 'device', 3, '{}', now() - interval '1 minute');

set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-000000000201', true);
do $$
declare
  c1 integer;
  c3 integer;
  c5 integer;
  split3 integer;
begin
  select count(*) into c1 from public.get_estudo_state_versions(1);
  select count(*) into c3 from public.get_estudo_state_versions(3);
  select count(*) into c5 from public.get_estudo_state_versions(5);
  select count(*) into split3 from (
    select conflict_id from public.get_estudo_state_versions(3) group by conflict_id having count(*) <> 2
  ) s;
  if c1 <> 0 or c3 <> 2 or c5 <> 4 or split3 <> 0 then
    raise exception 'Caso 8 (pares no topo) falhou: c1=%, c3=%, c5=%, split3=%', c1, c3, c5, split3;
  end if;
end $$;

-- Com um before_restore (1 linha) no topo: p_limit=1 devolve 1 linha; p_limit=3 devolve 3 linhas (1 restore + 1 par completo)
reset role;
insert into public.estudo_student_state_versions(conflict_id, user_id, source, revision, data, created_at)
values ('00000000-0000-4000-8000-eeee00000004', '00000000-0000-4000-8000-000000000201', 'before_restore', 4, '{}', now());

set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-000000000201', true);
do $$
declare
  c1 integer;
  c3 integer;
begin
  select count(*) into c1 from public.get_estudo_state_versions(1);
  select count(*) into c3 from public.get_estudo_state_versions(3);
  if c1 <> 1 or c3 <> 3 then
    raise exception 'Caso 8 (restore no topo) falhou: c1=%, c3=%', c1, c3;
  end if;
end $$;

-- Caso 9: Snapshots legados já órfãos são preservados (listáveis e restauráveis), sem limpeza retroativa destrutiva
reset role;
delete from public.estudo_student_state_versions where user_id = '00000000-0000-4000-8000-000000000201';
update public.estudo_student_states set revision = 20, data = '{"owner":"A","rev":20}' where user_id = '00000000-0000-4000-8000-000000000201';
insert into public.estudo_student_state_versions(id, conflict_id, user_id, source, revision, data, created_at) values
  -- Snapshot legado órfão (apenas cloud, 5 dias atrás)
  ('00000000-0000-4000-8000-ffff00000001', '00000000-0000-4000-8000-ffffffff0001', '00000000-0000-4000-8000-000000000201', 'cloud', 5, '{"legacy_orphan":true}', now() - interval '5 days');

-- + 29 pares íntegros recentes (total = 1 órfão + 58 = 59 linhas)
do $$
declare
  i integer;
  cid uuid;
begin
  for i in 1..29 loop
    cid := ('00000000-0000-4000-8000-22222222' || lpad(to_hex(i), 4, '0'))::uuid;
    insert into public.estudo_student_state_versions(conflict_id, user_id, source, revision, data, created_at) values
      (cid, '00000000-0000-4000-8000-000000000201', 'cloud', 20 + i, '{}', now() - ((30 - i) * interval '1 hour')),
      (cid, '00000000-0000-4000-8000-000000000201', 'device', 20 + i, '{}', now() - ((30 - i) * interval '1 hour'));
  end loop;
end $$;

set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-000000000201', true);
do $$
declare
  orphan_listed integer;
  v_rev bigint;
  v_data jsonb;
begin
  select count(*) into orphan_listed from public.get_estudo_state_versions(60)
  where id = '00000000-0000-4000-8000-ffff00000001';
  if orphan_listed <> 1 then
    raise exception 'Caso 9 falhou: snapshot legado órfão não apareceu na listagem (%)', orphan_listed;
  end if;

  -- Restauração do snapshot legado órfão deve funcionar (adiciona 1 before_restore -> 60 linhas exatas; órfão preservado!)
  select revision, state_data into strict v_rev, v_data
  from public.restore_estudo_state_version('00000000-0000-4000-8000-ffff00000001', 20)
  where ok;
  if v_rev <> 21 or v_data <> '{"legacy_orphan":true}'::jsonb then
    raise exception 'Caso 9 falhou: restauração do legado órfão devolveu rev=% data=%', v_rev, v_data;
  end if;
end $$;

reset role;
do $$
declare
  total_a integer;
  orphan_left integer;
  intact_split integer;
begin
  select count(*) into total_a from public.estudo_student_state_versions where user_id = '00000000-0000-4000-8000-000000000201';
  select count(*) into orphan_left from public.estudo_student_state_versions where id = '00000000-0000-4000-8000-ffff00000001';
  select count(*) into intact_split from (
    select conflict_id from public.estudo_student_state_versions
    where user_id = '00000000-0000-4000-8000-000000000201'
      and source in ('cloud', 'device')
      and conflict_id <> '00000000-0000-4000-8000-ffffffff0001'
    group by conflict_id having count(*) <> 2
  ) s;
  if total_a <> 60 or orphan_left <> 1 or intact_split <> 0 then
    raise exception 'Caso 9 falhou pós-restore: total=%, orphan_left=%, intact_split=%', total_a, orphan_left, intact_split;
  end if;
end $$;

rollback;
