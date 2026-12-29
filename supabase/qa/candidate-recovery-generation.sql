-- CANDIDATO S2 (geração durável de recuperação — Bloco S2b).
-- Aditivo e ortogonal ao Bloco S1: não altera nenhuma das 8 RPCs nem tabelas existentes.
-- Permite validar atomicamente a geração de recuperação tanto em leituras (`estudo_recovery_state`)
-- quanto em escritas (`save_estudo_state_v2`) e resoluções (`resolve_estudo_sync_conflict_v3`),
-- impedindo colisões de revisão (local == remote ou local < remote) após restauração de backup.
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

  select rs.recovery_generation into strict v_current_gen
  from public.estudo_recovery_state rs
  where rs.id = 1
  for share;

  select s.data, s.revision into v_current_data, v_current_revision
  from public.estudo_student_states s
  where s.user_id = v_user_id
  for update;

  if v_current_gen <> p_expected_recovery_generation then
    return query select false, true, coalesce(v_current_revision, 0::bigint), coalesce(v_current_data, '{}'::jsonb), null::uuid, v_current_gen;
    return;
  end if;

  if not found then
    return query select false, true, 0::bigint, '{}'::jsonb, null::uuid, v_current_gen;
    return;
  end if;
  if v_current_revision <> coalesce(p_expected_remote_revision, -1) then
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

  return query select true, false, v_new_revision, v_final_data, v_conflict_id, v_current_gen;
end;
$$;

revoke all on function public.save_estudo_state_v2(jsonb, bigint, uuid) from public, anon;
grant execute on function public.save_estudo_state_v2(jsonb, bigint, uuid) to authenticated;
revoke all on function public.resolve_estudo_sync_conflict_v3(text, jsonb, jsonb, bigint, bigint, uuid) from public, anon;
grant execute on function public.resolve_estudo_sync_conflict_v3(text, jsonb, jsonb, bigint, bigint, uuid) to authenticated;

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
    'public.save_estudo_state_v2(jsonb,bigint,uuid)',
    'public.resolve_estudo_sync_conflict_v3(text,jsonb,jsonb,bigint,bigint,uuid)'
  ] loop
    select * into strict f from pg_proc where oid = sig::regprocedure;
    if not f.prosecdef or pg_get_userbyid(f.proowner) <> 'postgres'
       or f.proconfig is distinct from array['search_path=""']::text[]
       or has_function_privilege('anon', sig, 'EXECUTE')
       or has_function_privilege('public', sig, 'EXECUTE')
       or not has_function_privilege('authenticated', sig, 'EXECUTE') then
      raise exception 'Pós-condição S2 falhou em %', sig;
    end if;
  end loop;
end $$;

commit;
