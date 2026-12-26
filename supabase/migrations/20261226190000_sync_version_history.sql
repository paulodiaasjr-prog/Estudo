-- ESTUDO — Histórico interno e recuperação de versões de sincronização
-- Aplicar no SQL Editor do Supabase antes de publicar o cliente que chama estas RPCs.
-- Armazena os dois lados de um conflito e a resolução no mesmo commit transacional.
-- Cada usuário só acessa as próprias versões; retenção: até 60 snapshots por usuário,
-- limitados aos últimos 30 dias. Os snapshots substituídos não são baixados ao dispositivo.

-- Histórico privado de versões e resolução transacional de conflitos entre dispositivos.
create table if not exists public.estudo_student_state_versions (
  id uuid primary key default gen_random_uuid(),
  conflict_id uuid not null,
  user_id uuid not null references auth.users(id) on delete cascade,
  source text not null check (source in ('device', 'cloud', 'before_restore')),
  revision bigint not null default 0,
  data jsonb not null check (jsonb_typeof(data) = 'object'),
  created_at timestamptz not null default now()
);

create index if not exists estudo_student_state_versions_user_created_idx
  on public.estudo_student_state_versions(user_id, created_at desc);
create index if not exists estudo_student_state_versions_conflict_idx
  on public.estudo_student_state_versions(user_id, conflict_id, created_at desc);

alter table public.estudo_student_state_versions enable row level security;
revoke all on table public.estudo_student_state_versions from anon, authenticated;

-- A listagem é feita por RPC SECURITY DEFINER e sempre filtra pelo auth.uid().
create or replace function public.get_estudo_state_versions(p_limit integer default 60)
returns table (
  id uuid,
  conflict_id uuid,
  source text,
  revision bigint,
  data jsonb,
  created_at timestamptz
)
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
revoke all on function public.get_estudo_state_versions(integer) from public;
grant execute on function public.get_estudo_state_versions(integer) to authenticated;

-- Preserva ambas as cópias e aplica a escolha/mesclagem em uma única transação.
-- Se a revisão remota mudou desde a comparação, retorna stale=true sem gravar nada.
create or replace function public.resolve_estudo_sync_conflict(
  p_choice text,
  p_local_data jsonb,
  p_expected_remote_revision bigint,
  p_local_revision bigint default 0
)
returns table (
  ok boolean,
  stale boolean,
  revision bigint,
  latest_data jsonb,
  conflict_id uuid
)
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
  if p_choice not in ('device', 'cloud', 'merged') then
    raise exception 'Escolha de versão inválida.' using errcode = '22023';
  end if;
  if p_local_data is null or jsonb_typeof(p_local_data) <> 'object'
     or octet_length(p_local_data::text) > 8388608 then
    raise exception 'A versão deste dispositivo é inválida ou excede o limite de tamanho.' using errcode = '22023';
  end if;

  select s.data, s.revision
    into v_current_data, v_current_revision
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
      set data = p_local_data,
          revision = s.revision + 1,
          updated_at = now()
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
        select old_version.id
        from public.estudo_student_state_versions old_version
        where old_version.user_id = v_user_id
        order by old_version.created_at desc
        offset 60
      )
    );

  return query select true, false, v_new_revision, v_current_data, v_conflict_id;
end;
$$;
revoke all on function public.resolve_estudo_sync_conflict(text, jsonb, bigint, bigint) from public;
grant execute on function public.resolve_estudo_sync_conflict(text, jsonb, bigint, bigint) to authenticated;

-- Restaura uma versão do histórico sem sobrescrever alterações feitas desde a tela.
-- O estado atual é arquivado antes da restauração, tudo na mesma transação.
create or replace function public.restore_estudo_state_version(
  p_version_id uuid,
  p_expected_revision bigint
)
returns table (
  ok boolean,
  stale boolean,
  revision bigint,
  state_data jsonb
)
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

  select s.data, s.revision
    into v_current_data, v_current_revision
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
    set data = v_version_data,
        revision = s.revision + 1,
        updated_at = now()
  where s.user_id = v_user_id
  returning s.revision, s.data into v_new_revision, v_current_data;

  delete from public.estudo_student_state_versions v
  where v.user_id = v_user_id
    and (
      v.created_at < now() - interval '30 days'
      or v.id in (
        select old_version.id
        from public.estudo_student_state_versions old_version
        where old_version.user_id = v_user_id
        order by old_version.created_at desc
        offset 60
      )
    );

  return query select true, false, v_new_revision, v_current_data;
end;
$$;
revoke all on function public.restore_estudo_state_version(uuid, bigint) from public;
grant execute on function public.restore_estudo_state_version(uuid, bigint) to authenticated;

-- Verificações pós-aplicação:
-- select has_function_privilege('authenticated', 'public.get_estudo_state_versions(integer)', 'EXECUTE');
-- select has_function_privilege('authenticated', 'public.resolve_estudo_sync_conflict(text,jsonb,bigint,bigint)', 'EXECUTE');
-- select has_function_privilege('authenticated', 'public.restore_estudo_state_version(uuid,bigint)', 'EXECUTE');
-- select has_table_privilege('authenticated', 'public.estudo_student_state_versions', 'SELECT');
-- A última consulta deve retornar FALSE: leitura do histórico ocorre somente pelas RPCs.
