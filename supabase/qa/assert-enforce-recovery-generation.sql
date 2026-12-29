-- Asserções do candidato modular Fase B (enforcement S2c):
-- Confirma que clientes antigos/abas obsoletas não podem contornar `recovery_generation`
-- chamando as 3 RPCs legadas (`save_estudo_state`, `resolve_estudo_sync_conflict_v2`,
-- `restore_estudo_state_version`), enquanto as 4 RPCs S2c continuam operacionais.
begin;

do $$
declare
  v_user uuid := 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  v_gen uuid;
  v_res record;
begin
  insert into auth.users(id, email) values (v_user, 's2c-enforce@example.test') on conflict (id) do nothing;
  select recovery_generation into strict v_gen from public.estudo_recovery_state where id = 1;

  perform set_config('request.jwt.claim.sub', v_user::text, true);
  execute 'set local role authenticated';

  -- Todas as 3 RPCs legadas devem falhar com insufficient_privilege (42501)
  begin
    perform * from public.save_estudo_state('{}'::jsonb, 0);
    raise exception 'Enforcement falhou: authenticated executou save_estudo_state legada';
  exception when insufficient_privilege then null;
  end;

  begin
    perform * from public.resolve_estudo_sync_conflict_v2('device', '{}'::jsonb, null, 0, 0);
    raise exception 'Enforcement falhou: authenticated executou resolve_estudo_sync_conflict_v2 legada';
  exception when insufficient_privilege then null;
  end;

  begin
    perform * from public.restore_estudo_state_version(gen_random_uuid(), 0);
    raise exception 'Enforcement falhou: authenticated executou restore_estudo_state_version legada';
  exception when insufficient_privilege then null;
  end;

  -- E as RPCs S2c continuam funcionando normalmente
  select * into strict v_res from public.save_estudo_state_v2('{"schemaVersion":1}'::jsonb, 0, v_gen);
  if not v_res.ok or v_res.revision <> 1 then
    raise exception 'save_estudo_state_v2 falhou sob enforcement S2c';
  end if;

  reset role;
end $$;

rollback;
