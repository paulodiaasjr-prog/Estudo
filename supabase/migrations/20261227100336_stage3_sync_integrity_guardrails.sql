-- ESTUDO — Etapa corretiva: integridade de sincronização e preservação de versões.
-- O cliente novo usa resolve_estudo_sync_conflict_v2; a RPC antiga é mantida
-- sem alteração para compatibilidade com clientes já implantados.

create or replace function public.save_estudo_state(
  p_data jsonb,
  p_expected_revision bigint
)
returns table(ok boolean, stale boolean, revision bigint)
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_revision bigint;
  v_inserted_revision bigint;
begin
  if (select auth.uid()) is null then
    raise exception 'Autenticação obrigatória.' using errcode = '42501';
  end if;
  if p_data is null or jsonb_typeof(p_data) <> 'object'
     or octet_length(p_data::text) > 8388608 then
    raise exception 'O estado pessoal é inválido ou excede o limite de 8 MiB. Exporte um backup antes de reduzir o volume do histórico.' using errcode = '22023';
  end if;

  select s.revision into v_revision
  from public.estudo_student_states s
  where s.user_id = (select auth.uid())
  for update;

  if not found then
    if coalesce(p_expected_revision, 0) <> 0 then
      return query select false, true, 0::bigint;
      return;
    end if;
    insert into public.estudo_student_states as inserted_state(user_id, data, revision, updated_at)
    values ((select auth.uid()), p_data, 1, now())
    on conflict (user_id) do nothing
    returning inserted_state.revision into v_inserted_revision;
    if v_inserted_revision is null then
      select s.revision into v_revision
      from public.estudo_student_states s
      where s.user_id = (select auth.uid());
      return query select false, true, coalesce(v_revision, 0);
      return;
    end if;
    return query select true, false, v_inserted_revision;
    return;
  end if;

  if v_revision <> coalesce(p_expected_revision, 0) then
    return query select false, true, v_revision;
    return;
  end if;

  update public.estudo_student_states s
  set data = p_data, revision = s.revision + 1, updated_at = now()
  where s.user_id = (select auth.uid())
  returning s.revision into v_revision;

  return query select true, false, v_revision;
end;
$$;

revoke all on function public.save_estudo_state(jsonb, bigint) from public, anon;
grant execute on function public.save_estudo_state(jsonb, bigint) to authenticated;

create or replace function public.resolve_estudo_sync_conflict_v2(
  p_choice text,
  p_local_data jsonb,
  p_final_data jsonb,
  p_expected_remote_revision bigint,
  p_local_revision bigint default 0
)
returns table(ok boolean, stale boolean, revision bigint, latest_data jsonb, conflict_id uuid)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user_id uuid := (select auth.uid());
  v_current_data jsonb;
  v_current_revision bigint;
  v_final_data jsonb;
  v_new_revision bigint;
  v_conflict_id uuid := gen_random_uuid();
begin
  if v_user_id is null then
    raise exception 'Autenticação obrigatória.' using errcode = '42501';
  end if;
  if p_choice is null or p_choice not in ('device', 'cloud', 'merged') then
    raise exception 'Escolha de versão inválida.' using errcode = '22023';
  end if;
  if p_local_data is null or jsonb_typeof(p_local_data) <> 'object'
     or octet_length(p_local_data::text) > 8388608 then
    raise exception 'A versão original deste dispositivo é inválida ou excede o limite de 8 MiB.' using errcode = '22023';
  end if;
  if p_choice = 'merged' and (
       p_final_data is null
       or jsonb_typeof(p_final_data) <> 'object'
       or octet_length(p_final_data::text) > 8388608
     ) then
    raise exception 'A versão combinada é inválida ou excede o limite de 8 MiB.' using errcode = '22023';
  end if;
  if p_choice <> 'merged' and p_final_data is not null then
    raise exception 'Uma versão final combinada só pode ser enviada na escolha merged.' using errcode = '22023';
  end if;

  select s.data, s.revision into v_current_data, v_current_revision
  from public.estudo_student_states s
  where s.user_id = v_user_id
  for update;

  if not found then
    return query select false, true, 0::bigint, '{}'::jsonb, null::uuid;
    return;
  end if;
  if v_current_revision <> coalesce(p_expected_remote_revision, -1) then
    return query select false, true, v_current_revision, v_current_data, null::uuid;
    return;
  end if;

  -- Preserva os dois snapshots de origem, sem substituir o conteúdo local
  -- pelo resultado mesclado. O estado combinado é gravado separadamente abaixo.
  insert into public.estudo_student_state_versions(conflict_id, user_id, source, revision, data)
  values
    (v_conflict_id, v_user_id, 'cloud', v_current_revision, v_current_data),
    (v_conflict_id, v_user_id, 'device', coalesce(p_local_revision, 0), p_local_data);

  if p_choice = 'cloud' then
    v_final_data := v_current_data;
    v_new_revision := v_current_revision;
  else
    v_final_data := case when p_choice = 'merged' then p_final_data else p_local_data end;
    update public.estudo_student_states s
      set data = v_final_data, revision = s.revision + 1, updated_at = now()
    where s.user_id = v_user_id
    returning s.revision into v_new_revision;
  end if;

  delete from public.estudo_student_state_versions v
  where v.user_id = v_user_id
    and (
      v.created_at < now() - interval '30 days'
      or v.id in (
        select old_version.id from public.estudo_student_state_versions old_version
        where old_version.user_id = v_user_id
        order by old_version.created_at desc offset 60
      )
    );

  return query select true, false, v_new_revision, v_final_data, v_conflict_id;
end;
$$;

revoke all on function public.resolve_estudo_sync_conflict_v2(text, jsonb, jsonb, bigint, bigint) from public, anon, authenticated;
grant execute on function public.resolve_estudo_sync_conflict_v2(text, jsonb, jsonb, bigint, bigint) to authenticated;

comment on function public.resolve_estudo_sync_conflict_v2(text, jsonb, jsonb, bigint, bigint)
is 'Resolves a student-state conflict while separately preserving the original device snapshot, current cloud snapshot, and final merged state.';

notify pgrst, 'reload schema';
