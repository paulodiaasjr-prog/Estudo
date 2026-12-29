-- CANDIDATO S1-C (A-16 — Retenção determinística por grupo conflict_id em estudo_student_state_versions).
-- Preserva integridade de pares `cloud`/`device` (mesmo conflict_id) mesmo com timestamps coincidentes
-- ou quando `before_restore` (1 linha) leva o total a 61 linhas: grupos excedentes são removidos
-- atomicamente por inteiro, mantendo total <= 60 linhas sem gerar pares órfãos.
-- Ortogonal a A-04 (não altera save_estudo_state) e a S1-B2 (preserva o grant atual de authenticated na v1).
-- Mantido fora de supabase/migrations/ até aprovação específica no Bloco S2.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '30s';

do $$
declare
  f pg_proc%rowtype;
begin
  select * into strict f from pg_proc where oid = 'public.get_estudo_state_versions(integer)'::regprocedure;
  if not f.prosecdef or pg_get_userbyid(f.proowner) <> 'postgres'
     or f.proconfig is distinct from array['search_path=""']::text[]
     or md5(regexp_replace(trim(f.prosrc), '\s+', ' ', 'g')) <> '41985aae00f6e3e5b38af0d6f081eedc' then
    raise exception 'Precondição divergente em get_estudo_state_versions; migração interrompida';
  end if;

  select * into strict f from pg_proc where oid = 'public.resolve_estudo_sync_conflict(text,jsonb,bigint,bigint)'::regprocedure;
  if not f.prosecdef or pg_get_userbyid(f.proowner) <> 'postgres'
     or f.proconfig is distinct from array['search_path=""']::text[]
     or md5(regexp_replace(trim(f.prosrc), '\s+', ' ', 'g')) <> 'de00ae16172e9a9660a5820ced046668' then
    raise exception 'Precondição divergente em resolve_estudo_sync_conflict; migração interrompida';
  end if;

  select * into strict f from pg_proc where oid = 'public.resolve_estudo_sync_conflict_v2(text,jsonb,jsonb,bigint,bigint)'::regprocedure;
  if not f.prosecdef or pg_get_userbyid(f.proowner) <> 'postgres'
     or f.proconfig is distinct from array['search_path=""']::text[]
     or md5(regexp_replace(trim(f.prosrc), '\s+', ' ', 'g')) <> 'cdd3fd9587026d752d73c300f5ca7601' then
    raise exception 'Precondição divergente em resolve_estudo_sync_conflict_v2; migração interrompida';
  end if;

  select * into strict f from pg_proc where oid = 'public.restore_estudo_state_version(uuid,bigint)'::regprocedure;
  if not f.prosecdef or pg_get_userbyid(f.proowner) <> 'postgres'
     or f.proconfig is distinct from array['search_path=""']::text[]
     or md5(regexp_replace(trim(f.prosrc), '\s+', ' ', 'g')) <> '28d5e7f3b2ac084af9a5c2c2526da3c2' then
    raise exception 'Precondição divergente em restore_estudo_state_version; migração interrompida';
  end if;
end $$;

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
  -- Política coerente por grupo conflict_id:
  -- 1) Um grupo é ativo enquanto max(created_at) >= now() - 30 dias (conservador; não divide pares em TTL misto).
  -- 2) Limite p_limit (1..60) seleciona apenas grupos inteiros com cum_rows <= v_limit (0 <= linhas <= v_limit, 0 pares divididos).
  --    Para p_limit = 1 quando o grupo mais recente é um par (2 linhas), retorna 0 linhas em vez de devolver metade do par.
  -- 3) Snapshots legados já órfãos (1 linha) permanecem visíveis como grupo de tamanho 1 até expirar ou sair pelo teto de 60.
  return query
    with active_groups as (
      select
        vg.conflict_id,
        max(vg.created_at) as group_created_at,
        max(vg.revision) as group_max_revision,
        count(*)::integer as group_size
      from public.estudo_student_state_versions vg
      where vg.user_id = v_user_id
      group by vg.conflict_id
      having max(vg.created_at) >= now() - interval '30 days'
    ),
    ranked_groups as (
      select
        ag.conflict_id,
        ag.group_created_at,
        ag.group_max_revision,
        sum(ag.group_size) over (order by ag.group_created_at desc, ag.group_max_revision desc, ag.conflict_id desc) as cum_rows
      from active_groups ag
    ),
    selected_groups as (
      select rg.conflict_id, rg.group_created_at, rg.group_max_revision
      from ranked_groups rg
      where rg.cum_rows <= v_limit
    )
    select v.id, v.conflict_id, v.source, v.revision, v.data, v.created_at
    from public.estudo_student_state_versions v
    join selected_groups sg on sg.conflict_id = v.conflict_id
    where v.user_id = v_user_id
    order by sg.group_created_at desc,
             sg.group_max_revision desc,
             v.conflict_id desc,
             case v.source when 'cloud' then 1 when 'device' then 2 else 3 end,
             v.id desc;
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

  with active_groups as (
    select
      vg.conflict_id,
      max(vg.created_at) as group_created_at,
      max(vg.revision) as group_max_revision,
      count(*)::integer as group_size
    from public.estudo_student_state_versions vg
    where vg.user_id = v_user_id
    group by vg.conflict_id
    having max(vg.created_at) >= now() - interval '30 days'
  ),
  ranked_groups as (
    select
      ag.conflict_id,
      row_number() over (order by ag.group_created_at desc, ag.group_max_revision desc, ag.conflict_id desc) as group_rank,
      sum(ag.group_size) over (order by ag.group_created_at desc, ag.group_max_revision desc, ag.conflict_id desc) as cum_rows
    from active_groups ag
  ),
  retained_groups as (
    select rg.conflict_id
    from ranked_groups rg
    where rg.cum_rows <= 60 or rg.group_rank = 1
  )
  delete from public.estudo_student_state_versions v
  where v.user_id = v_user_id
    and not exists (
      select 1
      from retained_groups ret
      where ret.conflict_id = v.conflict_id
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

  with active_groups as (
    select
      vg.conflict_id,
      max(vg.created_at) as group_created_at,
      max(vg.revision) as group_max_revision,
      count(*)::integer as group_size
    from public.estudo_student_state_versions vg
    where vg.user_id = v_user_id
    group by vg.conflict_id
    having max(vg.created_at) >= now() - interval '30 days'
  ),
  ranked_groups as (
    select
      ag.conflict_id,
      row_number() over (order by ag.group_created_at desc, ag.group_max_revision desc, ag.conflict_id desc) as group_rank,
      sum(ag.group_size) over (order by ag.group_created_at desc, ag.group_max_revision desc, ag.conflict_id desc) as cum_rows
    from active_groups ag
  ),
  retained_groups as (
    select rg.conflict_id
    from ranked_groups rg
    where rg.cum_rows <= 60 or rg.group_rank = 1
  )
  delete from public.estudo_student_state_versions v
  where v.user_id = v_user_id
    and not exists (
      select 1
      from retained_groups ret
      where ret.conflict_id = v.conflict_id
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

  -- Coerência de TTL por grupo: aceita restauração enquanto qualquer snapshot do mesmo conflict_id
  -- estiver dentro da janela de 30 dias (equivalente a max(created_at) >= now() - 30 days).
  select v.data into v_version_data
  from public.estudo_student_state_versions v
  where v.id = p_version_id
    and v.user_id = v_user_id
    and exists (
      select 1
      from public.estudo_student_state_versions vg
      where vg.user_id = v_user_id
        and vg.conflict_id = v.conflict_id
        and vg.created_at >= now() - interval '30 days'
    );
  if not found then
    raise exception 'A versão selecionada não existe ou expirou.' using errcode = 'P0002';
  end if;

  insert into public.estudo_student_state_versions(conflict_id, user_id, source, revision, data)
  values (gen_random_uuid(), v_user_id, 'before_restore', v_current_revision, v_current_data);
  update public.estudo_student_states s
    set data = v_version_data, revision = s.revision + 1, updated_at = now()
  where s.user_id = v_user_id
  returning s.revision, s.data into v_new_revision, v_current_data;

  with active_groups as (
    select
      vg.conflict_id,
      max(vg.created_at) as group_created_at,
      max(vg.revision) as group_max_revision,
      count(*)::integer as group_size
    from public.estudo_student_state_versions vg
    where vg.user_id = v_user_id
    group by vg.conflict_id
    having max(vg.created_at) >= now() - interval '30 days'
  ),
  ranked_groups as (
    select
      ag.conflict_id,
      row_number() over (order by ag.group_created_at desc, ag.group_max_revision desc, ag.conflict_id desc) as group_rank,
      sum(ag.group_size) over (order by ag.group_created_at desc, ag.group_max_revision desc, ag.conflict_id desc) as cum_rows
    from active_groups ag
  ),
  retained_groups as (
    select rg.conflict_id
    from ranked_groups rg
    where rg.cum_rows <= 60 or rg.group_rank = 1
  )
  delete from public.estudo_student_state_versions v
  where v.user_id = v_user_id
    and not exists (
      select 1
      from retained_groups ret
      where ret.conflict_id = v.conflict_id
    );

  return query select true, false, v_new_revision, v_current_data;
end;
$$;

-- Garante que `public` e `anon` permaneçam sem EXECUTE após replace (preserva o grant de authenticated na v1).
revoke all on function public.get_estudo_state_versions(integer) from public, anon;
grant execute on function public.get_estudo_state_versions(integer) to authenticated;
revoke all on function public.resolve_estudo_sync_conflict(text, jsonb, bigint, bigint) from public, anon;
revoke all on function public.resolve_estudo_sync_conflict_v2(text, jsonb, jsonb, bigint, bigint) from public, anon;
grant execute on function public.resolve_estudo_sync_conflict_v2(text, jsonb, jsonb, bigint, bigint) to authenticated;
revoke all on function public.restore_estudo_state_version(uuid, bigint) from public, anon;
grant execute on function public.restore_estudo_state_version(uuid, bigint) to authenticated;

do $$
declare
  sig text;
  f pg_proc%rowtype;
begin
  foreach sig in array array[
    'public.get_estudo_state_versions(integer)',
    'public.resolve_estudo_sync_conflict(text,jsonb,bigint,bigint)',
    'public.resolve_estudo_sync_conflict_v2(text,jsonb,jsonb,bigint,bigint)',
    'public.restore_estudo_state_version(uuid,bigint)'
  ] loop
    select * into strict f from pg_proc where oid = sig::regprocedure;
    if not f.prosecdef or pg_get_userbyid(f.proowner) <> 'postgres'
       or f.proconfig is distinct from array['search_path=""']::text[]
       or has_function_privilege('anon', sig, 'EXECUTE')
       or has_function_privilege('public', sig, 'EXECUTE') then
      raise exception 'Pós-condição S1-C falhou em %', sig;
    end if;
  end loop;
end $$;

commit;
