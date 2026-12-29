-- Asserções do candidato S2/S2c (geração durável de recuperação, leitura atômica,
-- restauração individual v2, no-row rev=0 e enforcement opcional contra RPCs legadas).
begin;

do $$
declare
  v_user_a uuid := 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  v_user_b uuid := 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  v_gen_1 uuid;
  v_gen_2 uuid;
  v_snap record;
  v_res record;
  v_conf record;
  v_rst record;
  v_ver_id uuid;
  v_failed boolean := false;
begin
  insert into auth.users(id, email) values (v_user_a, 's2c-a@example.test') on conflict (id) do nothing;
  insert into auth.users(id, email) values (v_user_b, 's2c-b@example.test') on conflict (id) do nothing;

  select recovery_generation into strict v_gen_1 from public.estudo_recovery_state where id = 1;

  -- 1) anon não pode ler estudo_recovery_state nem executar nenhuma das 4 RPCs S2c
  execute 'set local role anon';
  begin
    perform * from public.estudo_recovery_state;
    raise exception 'anon leu estudo_recovery_state';
  exception when insufficient_privilege then null;
  end;
  begin
    perform * from public.get_estudo_state_snapshot();
    raise exception 'anon executou get_estudo_state_snapshot';
  exception when insufficient_privilege then null;
  end;
  begin
    perform * from public.save_estudo_state_v2('{}'::jsonb, 0, v_gen_1);
    raise exception 'anon executou save_estudo_state_v2';
  exception when insufficient_privilege then null;
  end;
  begin
    perform * from public.resolve_estudo_sync_conflict_v3('device', '{}'::jsonb, null, 0, 0, v_gen_1);
    raise exception 'anon executou resolve_estudo_sync_conflict_v3';
  exception when insufficient_privilege then null;
  end;
  begin
    perform * from public.restore_estudo_state_version_v2(gen_random_uuid(), 0, v_gen_1);
    raise exception 'anon executou restore_estudo_state_version_v2';
  exception when insufficient_privilege then null;
  end;
  reset role;

  -- 2) authenticated lê geração via get_estudo_state_snapshot (has_state=false antes do 1º save), mas não muta estudo_recovery_state
  perform set_config('request.jwt.claim.sub', v_user_a::text, true);
  execute 'set local role authenticated';

  select * into strict v_snap from public.get_estudo_state_snapshot();
  if v_snap.has_state is not false or v_snap.data is not null or v_snap.revision <> 0 or v_snap.recovery_generation <> v_gen_1 then
    raise exception 'get_estudo_state_snapshot inicial inválido: %', v_snap;
  end if;

  begin
    update public.estudo_recovery_state set recovery_generation = gen_random_uuid() where id = 1;
    raise exception 'authenticated alterou estudo_recovery_state';
  exception when insufficient_privilege then null;
  end;

  -- 3) Grava rev 1 -> conflito v3 -> rev 2 (com par cloud/device + dados P7/P9)
  select * into strict v_res from public.save_estudo_state_v2(
    '{"schemaVersion":1,"studyEvents":[{"id":"ev-1"}],"activeExam":{"id":"mix-1","mode":"prova","questions":[{"banca":"FGV"}],"modeTransitions":[{"from":"estudo","to":"prova"}]}}'::jsonb,
    0, v_gen_1
  );
  if not v_res.ok or v_res.revision <> 1 or v_res.recovery_generation <> v_gen_1 then
    raise exception 'save_estudo_state_v2 rev 1 falhou: %', v_res;
  end if;

  select * into strict v_conf from public.resolve_estudo_sync_conflict_v3(
    'device',
    '{"schemaVersion":1,"studyEvents":[{"id":"ev-1"},{"id":"ev-2"}]}'::jsonb,
    null, 1, 1, v_gen_1
  );
  if not v_conf.ok or v_conf.revision <> 2 or v_conf.recovery_generation <> v_gen_1 then
    raise exception 'resolve_estudo_sync_conflict_v3 rev 2 falhou: %', v_conf;
  end if;

  -- Leitura atômica após rev 2 devolve exatamente estado + rev 2 + G1
  select * into strict v_snap from public.get_estudo_state_snapshot();
  if v_snap.has_state is not true or v_snap.revision <> 2 or v_snap.recovery_generation <> v_gen_1 then
    raise exception 'get_estudo_state_snapshot pós-rev2 inválido: %', v_snap;
  end if;

  select id into strict v_ver_id from public.get_estudo_state_versions(60) where source = 'cloud' limit 1;
  reset role;

  -- 4) Simula restauração de backup: rotaciona recovery_generation G1 -> G2
  update public.estudo_recovery_state
    set recovery_generation = gen_random_uuid(), restored_at = now()
  where id = 1
  returning recovery_generation into strict v_gen_2;
  if v_gen_2 = v_gen_1 then
    raise exception 'Geração não rotacionada';
  end if;

  -- 5) Com G1 obsoleta e MESMA revisão (rev 2 == rev 2): save_v2, resolve_v3 E restore_v2 devem TODOS rejeitar atomicamente com stale=true e G2!
  perform set_config('request.jwt.claim.sub', v_user_a::text, true);
  execute 'set local role authenticated';

  select * into strict v_res from public.save_estudo_state_v2('{"tamper":"save-g1"}'::jsonb, 2, v_gen_1);
  if v_res.ok or not v_res.stale or v_res.revision <> 2 or v_res.recovery_generation <> v_gen_2 then
    raise exception 'save_estudo_state_v2 deveria rejeitar colisão rev=2 com G1 obsoleta: %', v_res;
  end if;

  select * into strict v_conf from public.resolve_estudo_sync_conflict_v3('device', '{"tamper":"resolve-g1"}'::jsonb, null, 2, 2, v_gen_1);
  if v_conf.ok or not v_conf.stale or v_conf.revision <> 2 or v_conf.recovery_generation <> v_gen_2 then
    raise exception 'resolve_estudo_sync_conflict_v3 deveria rejeitar G1 obsoleta: %', v_conf;
  end if;

  select * into strict v_rst from public.restore_estudo_state_version_v2(v_ver_id, 2, v_gen_1);
  if v_rst.ok or not v_rst.stale or v_rst.revision <> 2 or v_rst.recovery_generation <> v_gen_2 then
    raise exception 'restore_estudo_state_version_v2 deveria rejeitar G1 obsoleta: %', v_rst;
  end if;

  -- 6) Com G2 atual: restore_estudo_state_version_v2 restaura com sucesso rev 2 -> rev 3 preservando P7/P9 (banca FGV + modeTransitions)!
  select * into strict v_rst from public.restore_estudo_state_version_v2(v_ver_id, 2, v_gen_2);
  if not v_rst.ok or v_rst.stale or v_rst.revision <> 3 or v_rst.recovery_generation <> v_gen_2
     or (v_rst.state_data->'activeExam'->'questions'->0->>'banca') <> 'FGV'
     or jsonb_array_length(v_rst.state_data->'activeExam'->'modeTransitions') <> 1 then
    raise exception 'restore_estudo_state_version_v2 com G2 falhou ou perdeu metadados P7/P9: %', v_rst;
  end if;

  -- 7) Isolamento cruzado: Estudante B não consegue restaurar snapshot de A via restore_estudo_state_version_v2
  perform set_config('request.jwt.claim.sub', v_user_b::text, true);
  -- Estudante B sem linha remota resolve conflito com p_expected_remote_revision=0 (recuperação pós-restore sem linha!)
  select * into strict v_conf from public.resolve_estudo_sync_conflict_v3(
    'device',
    '{"schemaVersion":1,"studyEvents":[{"id":"ev-b-recovered"}]}'::jsonb,
    null, 0, 4, v_gen_2
  );
  if not v_conf.ok or v_conf.revision <> 1 or v_conf.recovery_generation <> v_gen_2 then
    raise exception 'resolve_estudo_sync_conflict_v3 sem linha remota (rev=0) falhou: %', v_conf;
  end if;

  v_failed := false;
  begin
    perform * from public.restore_estudo_state_version_v2(v_ver_id, 1, v_gen_2);
  exception when no_data_found then
    v_failed := true;
  end;
  if not v_failed then
    raise exception 'Isolamento violado: B restaurou snapshot de A via restore_estudo_state_version_v2';
  end if;

  reset role;

  -- 8) Falha fechada de get_estudo_state_snapshot se a linha singleton de estudo_recovery_state estiver ausente (subtransação revertida)
  begin
    delete from public.estudo_recovery_state where id = 1;
    perform set_config('request.jwt.claim.sub', v_user_a::text, true);
    execute 'set local role authenticated';
    v_failed := false;
    begin
      perform * from public.get_estudo_state_snapshot();
    exception when no_data_found then
      v_failed := true;
    end;
    reset role;
    if not v_failed then
      raise exception 'get_estudo_state_snapshot deveria falhar fechado (P0002) sem linha em estudo_recovery_state';
    end if;
    raise exception '__rollback_subtx__';
  exception when others then
    if sqlerrm <> '__rollback_subtx__' then raise; end if;
  end;
end $$;

rollback;
