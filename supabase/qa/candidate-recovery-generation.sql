-- CANDIDATO S2/S2c (contrato integral de geração durável de recuperação).
-- Aditivo e ortogonal ao Bloco S1: não altera nenhuma das 8 RPCs nem tabelas existentes.
-- Fornece:
--   1) `public.estudo_recovery_state` (geração durável rotacionada em toda restauração);
--   2) `public.get_estudo_state_snapshot()` (leitura atômica única de estado + revisão + geração);
--   3) `public.save_estudo_state_v2(jsonb, bigint, uuid)` (gravação otimista com geração);
--   4) `public.resolve_estudo_sync_conflict_v3(...)` (resolução com geração, inclusive quando sem linha remota rev=0);
--   5) `public.restore_estudo_state_version_v2(uuid, bigint, uuid)` (restauração individual com geração e TTL de grupo S1-C).
-- Para bloquear bypass por clientes antigos após o rollout do frontend, aplique em seguida
-- o candidato modular `candidate-enforce-recovery-generation.sql`.
-- Mantido fora de supabase/migrations/ até aprovação específica e autorização de Paulo Dias.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '30s';

create table if not exists public.estudo_recovery_state (
  id smallint primary key default 1 check (id = 1),
  recovery_generation uuid not null default gen_random_uuid(),
  restored_at timestamptz not null default now()
);

insert into public.estudo_recovery_state (id) values (1) on conflict (id) do nothing;

alter table public.estudo_recovery_state enable row level security;
revoke all on table public.estudo_recovery_state from public, anon, authenticated;
grant select on table public.estudo_recovery_state to authenticated;

drop policy if exists "Authenticated users read recovery generation" on public.estudo_recovery_state;
create policy "Authenticated users read recovery generation"
  on public.estudo_recovery_state for select to authenticated
  using ((select auth.uid()) is not null);

-- Leitura atômica única (1 único snapshot MVCC) de estado + revisão + geração de recuperação
create or replace function public.get_estudo_state_snapshot()
returns table (
  has_state boolean,
  data jsonb,
  revision bigint,
  updated_at timestamptz,
  recovery_generation uuid
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user_id uuid := (select auth.uid());
begin
  if v_user_id is null then
    raise exception 'Autenticação obrigatória.' using errcode = '42501';
  end if;

  return query
  select
    (s.user_id is not null) as has_state,
    s.data,
    coalesce(s.revision, 0::bigint) as revision,
    s.updated_at,
    rs.recovery_generation
  from public.estudo_recovery_state rs
  left join public.estudo_student_states s
    on s.user_id = v_user_id
  where rs.id = 1;

  if not found then
    raise exception 'Estado de geração de recuperação ausente no servidor.' using errcode = 'P0002';
  end if;
end;
$$;

create or replace function public.save_estudo_state_v2(
  p_data jsonb,
  p_expected_revision bigint default 0,
  p_expected_recovery_generation uuid default null
)
returns table (ok boolean, stale boolean, revision bigint, recovery_generation uuid)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user_id uuid := (select auth.uid());
  v_current_gen uuid;
  v_current_rev bigint;
  v_new_rev bigint;
begin
  if v_user_id is null then
    raise exception 'Autenticação obrigatória.' using errcode = '42501';
  end if;
  if p_data is null or jsonb_typeof(p_data) <> 'object'
     or octet_length(p_data::text) > 8388608 then
    raise exception 'O estado do estudante é inválido ou excede o limite de 8 MiB.' using errcode = '22023';
  end if;
  if p_expected_recovery_generation is null then
    raise exception 'A geração de recuperação esperada é obrigatória.' using errcode = '22023';
  end if;

  perform pg_advisory_xact_lock(hashtextextended('estudo_state:' || v_user_id::text, 0));

  select rs.recovery_generation into strict v_current_gen
  from public.estudo_recovery_state rs
  where rs.id = 1
  for share;

  select s.revision into v_current_rev
  from public.estudo_student_states s
  where s.user_id = v_user_id
  for update;

  if v_current_gen <> p_expected_recovery_generation then
    return query select false, true, coalesce(v_current_rev, 0::bigint), v_current_gen;
    return;
  end if;

  if not found then
    if coalesce(p_expected_revision, 0) <> 0 then
      return query select false, true, 0::bigint, v_current_gen;
      return;
    end if;
    insert into public.estudo_student_states(user_id, data, revision, updated_at)
    values (v_user_id, p_data, 1, now())
    returning public.estudo_student_states.revision into v_new_rev;
    return query select true, false, v_new_rev, v_current_gen;
    return;
  end if;

  if v_current_rev <> coalesce(p_expected_revision, -1) then
    return query select false, true, v_current_rev, v_current_gen;
    return;
  end if;

  update public.estudo_student_states s
    set data = p_data, revision = s.revision + 1, updated_at = now()
  where s.user_id = v_user_id
  returning s.revision into v_new_rev;

  return query select true, false, v_new_rev, v_current_gen;
end;
$$;

create or replace function public.resolve_estudo_sync_conflict_v3(
  p_choice text,
  p_local_data jsonb,
  p_final_data jsonb,
  p_expected_remote_revision bigint,
  p_local_revision bigint default 0,
  p_expected_recovery_generation uuid default null
)
returns table (ok boolean, stale boolean, revision bigint, latest_data jsonb, conflict_id uuid, recovery_generation uuid)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user_id uuid := (select auth.uid());
  v_current_gen uuid;
  v_current_data jsonb;
  v_current_revision bigint;
  v_has_row boolean := false;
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
  if p_expected_recovery_generation is null then
    raise exception 'A geração de recuperação esperada é obrigatória.' using errcode = '22023';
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

  perform pg_advisory_xact_lock(hashtextextended('estudo_state:' || v_user_id::text, 0));

  select rs.recovery_generation into strict v_current_gen
  from public.estudo_recovery_state rs
  where rs.id = 1
  for share;

  select s.data, s.revision into v_current_data, v_current_revision
  from public.estudo_student_states s
  where s.user_id = v_user_id
  for update;
  v_has_row := found;

  if v_current_gen <> p_expected_recovery_generation then
    return query select false, true, coalesce(v_current_revision, 0::bigint), coalesce(v_current_data, '{}'::jsonb), null::uuid, v_current_gen;
    return;
  end if;

  if not v_has_row then
    if coalesce(p_expected_remote_revision, -1) <> 0 then
      return query select false, true, 0::bigint, '{}'::jsonb, null::uuid, v_current_gen;
      return;
    end if;
    v_current_revision := 0;
    v_current_data := '{}'::jsonb;
  elsif v_current_revision <> coalesce(p_expected_remote_revision, -1) then
    return query select false, true, v_current_revision, v_current_data, null::uuid, v_current_gen;
    return;
  end if;

  insert into public.estudo_student_state_versions(conflict_id, user_id, source, revision, data)
  values
    (v_conflict_id, v_user_id, 'cloud', v_current_revision, v_current_data),
    (v_conflict_id, v_user_id, 'device', coalesce(p_local_revision, 0), p_local_data);

  if p_choice = 'cloud' then
    v_final_data := v_current_data;
    v_new_revision := v_current_revision;
  else
    v_final_data := case when p_choice = 'merged' then p_final_data else p_local_data end;
    if not v_has_row then
      insert into public.estudo_student_states(user_id, data, revision, updated_at)
      values (v_user_id, v_final_data, 1, now())
      returning public.estudo_student_states.revision into v_new_revision;
    else
      update public.estudo_student_states s
        set data = v_final_data, revision = s.revision + 1, updated_at = now()
      where s.user_id = v_user_id
      returning s.revision into v_new_revision;
    end if;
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

  return query select true, false, v_new_revision, v_final_data, v_conflict_id, v_current_gen;
end;
$$;

-- Restauração de versão individual protegida por geração de recuperação + TTL por grupo (S1-C)
create or replace function public.restore_estudo_state_version_v2(
  p_version_id uuid,
  p_expected_revision bigint,
  p_expected_recovery_generation uuid default null
)
returns table (ok boolean, stale boolean, revision bigint, state_data jsonb, recovery_generation uuid)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user_id uuid := (select auth.uid());
  v_current_gen uuid;
  v_current_data jsonb;
  v_current_revision bigint;
  v_target_data jsonb;
  v_new_revision bigint;
begin
  if v_user_id is null then
    raise exception 'Autenticação obrigatória.' using errcode = '42501';
  end if;
  if p_version_id is null then
    raise exception 'Identificador da versão obrigatório.' using errcode = '22023';
  end if;
  if p_expected_recovery_generation is null then
    raise exception 'A geração de recuperação esperada é obrigatória.' using errcode = '22023';
  end if;

  perform pg_advisory_xact_lock(hashtextextended('estudo_state:' || v_user_id::text, 0));

  select rs.recovery_generation into strict v_current_gen
  from public.estudo_recovery_state rs
  where rs.id = 1
  for share;

  select s.data, s.revision into v_current_data, v_current_revision
  from public.estudo_student_states s
  where s.user_id = v_user_id
  for update;

  if v_current_gen <> p_expected_recovery_generation then
    return query select false, true, coalesce(v_current_revision, 0::bigint), coalesce(v_current_data, '{}'::jsonb), v_current_gen;
    return;
  end if;

  if not found then
    return query select false, true, 0::bigint, '{}'::jsonb, v_current_gen;
    return;
  end if;
  if v_current_revision <> coalesce(p_expected_revision, -1) then
    return query select false, true, v_current_revision, v_current_data, v_current_gen;
    return;
  end if;

  select v.data into v_target_data
  from public.estudo_student_state_versions v
  where v.id = p_version_id
    and v.user_id = v_user_id
    and exists (
      select 1
      from public.estudo_student_state_versions vg
      where vg.user_id = v_user_id
        and vg.conflict_id = v.conflict_id
      group by vg.conflict_id
      having max(vg.created_at) >= now() - interval '30 days'
    );

  if not found then
    raise exception 'A versão selecionada não existe ou expirou.' using errcode = 'P0002';
  end if;
  if v_target_data is null or jsonb_typeof(v_target_data) <> 'object'
     or octet_length(v_target_data::text) > 8388608 then
    raise exception 'A versão selecionada é inválida ou excede o limite de 8 MiB.' using errcode = '22023';
  end if;

  insert into public.estudo_student_state_versions(conflict_id, user_id, source, revision, data)
  values (gen_random_uuid(), v_user_id, 'before_restore', v_current_revision, v_current_data);

  update public.estudo_student_states s
    set data = v_target_data, revision = s.revision + 1, updated_at = now()
  where s.user_id = v_user_id
  returning s.revision into v_new_revision;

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

  return query select true, false, v_new_revision, v_target_data, v_current_gen;
end;
$$;

revoke all on function public.get_estudo_state_snapshot() from public, anon;
grant execute on function public.get_estudo_state_snapshot() to authenticated;
revoke all on function public.save_estudo_state_v2(jsonb, bigint, uuid) from public, anon;
grant execute on function public.save_estudo_state_v2(jsonb, bigint, uuid) to authenticated;
revoke all on function public.resolve_estudo_sync_conflict_v3(text, jsonb, jsonb, bigint, bigint, uuid) from public, anon;
grant execute on function public.resolve_estudo_sync_conflict_v3(text, jsonb, jsonb, bigint, bigint, uuid) to authenticated;
revoke all on function public.restore_estudo_state_version_v2(uuid, bigint, uuid) from public, anon;
grant execute on function public.restore_estudo_state_version_v2(uuid, bigint, uuid) to authenticated;

do $$
declare
  sig text;
  f pg_proc%rowtype;
begin
  if not (select relrowsecurity from pg_class where oid = 'public.estudo_recovery_state'::regclass) then
    raise exception 'RLS inativa em estudo_recovery_state';
  end if;
  if has_table_privilege('anon', 'public.estudo_recovery_state', 'SELECT')
     or has_table_privilege('authenticated', 'public.estudo_recovery_state', 'INSERT')
     or has_table_privilege('authenticated', 'public.estudo_recovery_state', 'UPDATE')
     or has_table_privilege('authenticated', 'public.estudo_recovery_state', 'DELETE') then
    raise exception 'Privilégios indevidos em estudo_recovery_state';
  end if;
  foreach sig in array array[
    'public.get_estudo_state_snapshot()',
    'public.save_estudo_state_v2(jsonb,bigint,uuid)',
    'public.resolve_estudo_sync_conflict_v3(text,jsonb,jsonb,bigint,bigint,uuid)',
    'public.restore_estudo_state_version_v2(uuid,bigint,uuid)'
  ] loop
    select * into strict f from pg_proc where oid = sig::regprocedure;
    if not f.prosecdef or pg_get_userbyid(f.proowner) <> 'postgres'
       or f.proconfig is distinct from array['search_path=""']::text[]
       or has_function_privilege('anon', sig, 'EXECUTE')
       or has_function_privilege('public', sig, 'EXECUTE')
       or not has_function_privilege('authenticated', sig, 'EXECUTE') then
      raise exception 'Pós-condição S2c falhou em %', sig;
    end if;
  end loop;
end $$;

commit;
