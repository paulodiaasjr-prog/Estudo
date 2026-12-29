-- Validação positiva e negativa de candidate-recovery-generation.sql (Bloco S2b):
-- 1) anon sem privilégios na tabela e nas 2 novas RPCs; authenticated somente SELECT na tabela.
-- 2) save_estudo_state_v2 e resolve_estudo_sync_conflict_v3 rejeitam atomicamente escritas com
--    geração pré-restore (G1 <> G2) MESMO quando o número de revisão coincide (rev 2 == rev 2).
\set ON_ERROR_STOP on
begin;

insert into auth.users values ('00000000-0000-4000-8000-000000000401');

-- 1) anon bloqueado
set local role anon;
do $$
begin
  begin perform * from public.estudo_recovery_state; raise exception 'anon leu estudo_recovery_state'; exception when insufficient_privilege then null; end;
  begin perform * from public.save_estudo_state_v2('{}'::jsonb, 0, gen_random_uuid()); raise exception 'anon executou save_estudo_state_v2'; exception when insufficient_privilege then null; end;
  begin perform * from public.resolve_estudo_sync_conflict_v3('device', '{}'::jsonb, null, 0, 0, gen_random_uuid()); raise exception 'anon executou resolve_estudo_sync_conflict_v3'; exception when insufficient_privilege then null; end;
end $$;

-- 2) authenticated não pode alterar estudo_recovery_state, mas lê G1 e salva normalmente
reset role;
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-000000000401', true);
do $$
declare
  g1 uuid;
  r record;
begin
  select recovery_generation into strict g1 from public.estudo_recovery_state where id = 1;
  perform set_config('qa.g1', g1::text, true);

  begin
    update public.estudo_recovery_state set recovery_generation = gen_random_uuid() where id = 1;
    raise exception 'authenticated alterou estudo_recovery_state';
  exception when insufficient_privilege then null; end;

  select * into strict r from public.save_estudo_state_v2('{"step":1}'::jsonb, 0, g1);
  if not r.ok or r.stale or r.revision <> 1 or r.recovery_generation <> g1 then
    raise exception 'save_estudo_state_v2 rev 1 falhou';
  end if;
  select * into strict r from public.save_estudo_state_v2('{"step":2}'::jsonb, 1, g1);
  if not r.ok or r.stale or r.revision <> 2 or r.recovery_generation <> g1 then
    raise exception 'save_estudo_state_v2 rev 2 falhou';
  end if;
end $$;

-- 3) Simula restauração com colisão exata de número de revisão (rev 2 == rev 2, mas G1 -> G2)
reset role;
update public.estudo_recovery_state set recovery_generation = gen_random_uuid(), restored_at = now() where id = 1;
update public.estudo_student_states set data = '{"post_restore_device2":true}'::jsonb, revision = 2
where user_id = '00000000-0000-4000-8000-000000000401';

set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-000000000401', true);
do $$
declare
  g1 uuid := current_setting('qa.g1')::uuid;
  g2 uuid;
  r record;
  c record;
  stored jsonb;
begin
  select recovery_generation into strict g2 from public.estudo_recovery_state where id = 1;
  if g2 = g1 then raise exception 'geração não rotacionou'; end if;

  -- Aba aberta com rev=2 e G1 tenta sobrescrever rev=2 de G2 -> DEVE ser recusada atomicamente!
  select * into strict r from public.save_estudo_state_v2('{"stale_overwrite":true}'::jsonb, 2, g1);
  if r.ok or not r.stale or r.revision <> 2 or r.recovery_generation <> g2 then
    raise exception 'save_estudo_state_v2 deveria recusar colisão de revisão com geração antiga (ok=%, stale=%, rev=%)', r.ok, r.stale, r.revision;
  end if;

  select data into strict stored from public.estudo_student_states where user_id = '00000000-0000-4000-8000-000000000401';
  if stored <> '{"post_restore_device2":true}'::jsonb then
    raise exception 'estado pós-restore foi sobrescrito indevidamente';
  end if;

  -- Resolução com G1 também deve ser recusada; com G2 deve convergir para rev 3 preservando 2 snapshots
  select * into strict c from public.resolve_estudo_sync_conflict_v3('device', '{"device1":true}'::jsonb, null, 2, 2, g1);
  if c.ok or not c.stale or c.recovery_generation <> g2 then
    raise exception 'resolve_estudo_sync_conflict_v3 deveria recusar geração antiga G1';
  end if;

  select * into strict c from public.resolve_estudo_sync_conflict_v3('device', '{"device1":true}'::jsonb, null, 2, 2, g2);
  if not c.ok or c.stale or c.revision <> 3 or c.recovery_generation <> g2 then
    raise exception 'resolve_estudo_sync_conflict_v3 com G2 falhou';
  end if;
  if (select count(*) from public.get_estudo_state_versions(60)) <> 2 then
    raise exception 'snapshots do conflito v3 não gravados';
  end if;
end $$;

rollback;
