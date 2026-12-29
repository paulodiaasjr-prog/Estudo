-- Rollback de contingência exclusivamente para S1-C (A-16).
-- Restaura apenas as definições SQL normalizadas das 4 funções de histórico da baseline 20261227010549 / 20261227100336.
-- ATENÇÃO: esta reversão NÃO recupera snapshots já excluídos por execuções anteriores de retenção (depende de backup externo do Bloco S2).
-- Não altera dados gravados em estudo_student_state_versions nem os grants de S1-B1/S1-B2; a verificação de MD5 não substitui auditoria de ACL.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '30s';

create or replace function public.get_estudo_state_versions(p_limit integer default 60)
returns table (id uuid, conflict_id uuid, source text, revision bigint, data jsonb, created_at timestamptz)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_user_id uuid := (select auth.uid());
  v_limit integer := least(greatest(coalesce(p_limit, 60), 1), 60);
begin
  if v_user_id is null then
    raise exception 'Autenticação obrigatória.' using errcode = '42501';
  end if;
  return query
    select v.id, v.conflict_id, v.source, v.revision, v.data, v.created_at
    from public.estudo_student_state_versions v
    where v.user_id = v_user_id
      and v.created_at >= now() - interval '30 days'
    order by v.created_at desc
    limit v_limit;
end;
$$;

create or replace function public.resolve_estudo_sync_conflict(
  p_choice text,
  p_local_data jsonb,
  p_expected_remote_revision bigint,
  p_local_revision bigint default 0
)
returns table (ok boolean, stale boolean, revision bigint, latest_data jsonb, conflict_id uuid)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user_id uuid := (select auth.uid());
  v_current_data jsonb;
  v_current_revision bigint;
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
    raise exception 'A versão deste dispositivo é inválida ou excede o limite de tamanho.' using errcode = '22023';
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

  insert into public.estudo_student_state_versions(conflict_id, user_id, source, revision, data)
  values
    (v_conflict_id, v_user_id, 'cloud', v_current_revision, v_current_data),
    (v_conflict_id, v_user_id, 'device', coalesce(p_local_revision, 0), p_local_data);

  if p_choice in ('device', 'merged') then
    update public.estudo_student_states s
      set data = p_local_data, revision = s.revision + 1, updated_at = now()
    where s.user_id = v_user_id
    returning s.revision, s.data into v_new_revision, v_current_data;
  else
    v_new_revision := v_current_revision;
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
  return query select true, false, v_new_revision, v_current_data, v_conflict_id;
end;
$$;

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

create or replace function public.restore_estudo_state_version(p_version_id uuid, p_expected_revision bigint)
returns table (ok boolean, stale boolean, revision bigint, state_data jsonb)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user_id uuid := (select auth.uid());
  v_current_data jsonb;
  v_current_revision bigint;
  v_version_data jsonb;
  v_new_revision bigint;
begin
  if v_user_id is null then
    raise exception 'Autenticação obrigatória.' using errcode = '42501';
  end if;
  select s.data, s.revision into v_current_data, v_current_revision
  from public.estudo_student_states s
  where s.user_id = v_user_id
  for update;
  if not found then
    return query select false, true, 0::bigint, '{}'::jsonb;
    return;
  end if;
  if v_current_revision <> coalesce(p_expected_revision, -1) then
    return query select false, true, v_current_revision, v_current_data;
    return;
  end if;

  select v.data into v_version_data
  from public.estudo_student_state_versions v
  where v.id = p_version_id and v.user_id = v_user_id
    and v.created_at >= now() - interval '30 days';
  if not found then
    raise exception 'A versão selecionada não existe ou expirou.' using errcode = 'P0002';
  end if;

  insert into public.estudo_student_state_versions(conflict_id, user_id, source, revision, data)
  values (gen_random_uuid(), v_user_id, 'before_restore', v_current_revision, v_current_data);
  update public.estudo_student_states s
    set data = v_version_data, revision = s.revision + 1, updated_at = now()
  where s.user_id = v_user_id
  returning s.revision, s.data into v_new_revision, v_current_data;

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
  return query select true, false, v_new_revision, v_current_data;
end;
$$;

do $$
begin
  if md5(regexp_replace(trim((select prosrc from pg_proc where oid='public.get_estudo_state_versions(integer)'::regprocedure)), '\s+', ' ', 'g')) <> '41985aae00f6e3e5b38af0d6f081eedc'
     or md5(regexp_replace(trim((select prosrc from pg_proc where oid='public.resolve_estudo_sync_conflict(text,jsonb,bigint,bigint)'::regprocedure)), '\s+', ' ', 'g')) <> 'de00ae16172e9a9660a5820ced046668'
     or md5(regexp_replace(trim((select prosrc from pg_proc where oid='public.resolve_estudo_sync_conflict_v2(text,jsonb,jsonb,bigint,bigint)'::regprocedure)), '\s+', ' ', 'g')) <> 'cdd3fd9587026d752d73c300f5ca7601'
     or md5(regexp_replace(trim((select prosrc from pg_proc where oid='public.restore_estudo_state_version(uuid,bigint)'::regprocedure)), '\s+', ' ', 'g')) <> '28d5e7f3b2ac084af9a5c2c2526da3c2' then
    raise exception 'Rollback S1-C não restaurou os hashes exatos da baseline';
  end if;
end $$;

commit;
