-- ESTUDO: esquema inicial do Supabase
-- Execute este arquivo no SQL Editor do projeto Supabase.
-- A chave service_role nunca deve ser usada no navegador.

create table if not exists public.estudo_admins (
  user_id uuid primary key references auth.users(id) on delete cascade,
  created_at timestamptz not null default now()
);

create table if not exists public.estudo_bank_questions (
  id text primary key,
  origin text not null default 'Material Importado',
  question jsonb not null check (jsonb_typeof(question) = 'object'),
  updated_at timestamptz not null default now()
);

create index if not exists estudo_bank_questions_origin_idx
  on public.estudo_bank_questions (origin);
create index if not exists estudo_bank_questions_updated_at_idx
  on public.estudo_bank_questions (updated_at desc);

create table if not exists public.estudo_student_states (
  user_id uuid primary key references auth.users(id) on delete cascade,
  data jsonb not null default '{}'::jsonb check (jsonb_typeof(data) = 'object'),
  revision bigint not null default 1,
  updated_at timestamptz not null default now()
);

alter table public.estudo_admins enable row level security;
alter table public.estudo_bank_questions enable row level security;
alter table public.estudo_student_states enable row level security;

-- O cadastro de administradores é feito exclusivamente pelo painel SQL do Supabase.
revoke all on table public.estudo_admins from anon, authenticated;

-- Helper não expõe a lista de administradores; apenas retorna se o usuário atual é admin.
create or replace function public.is_estudo_admin()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.estudo_admins a
    where a.user_id = (select auth.uid())
  );
$$;
revoke all on function public.is_estudo_admin() from public;
grant execute on function public.is_estudo_admin() to authenticated;

-- Grants e policies específicos. Nenhuma tabela fica aberta ao papel anon.
revoke all on table public.estudo_bank_questions from anon, authenticated;
grant select, insert, update, delete on table public.estudo_bank_questions to authenticated;

revoke all on table public.estudo_student_states from anon, authenticated;
grant select, insert, update on table public.estudo_student_states to authenticated;

-- Políticas idempotentes: leitura da biblioteca para contas autenticadas;
-- escrita apenas para usuários listados em estudo_admins.
drop policy if exists "Authenticated users read shared question library" on public.estudo_bank_questions;
create policy "Authenticated users read shared question library"
  on public.estudo_bank_questions for select to authenticated
  using (true);

drop policy if exists "Admins insert shared questions" on public.estudo_bank_questions;
create policy "Admins insert shared questions"
  on public.estudo_bank_questions for insert to authenticated
  with check ((select public.is_estudo_admin()));

drop policy if exists "Admins update shared questions" on public.estudo_bank_questions;
create policy "Admins update shared questions"
  on public.estudo_bank_questions for update to authenticated
  using ((select public.is_estudo_admin()))
  with check ((select public.is_estudo_admin()));

drop policy if exists "Admins delete shared questions" on public.estudo_bank_questions;
create policy "Admins delete shared questions"
  on public.estudo_bank_questions for delete to authenticated
  using ((select public.is_estudo_admin()));

-- Cada estudante acessa somente a própria linha de progresso.
drop policy if exists "Students read own state" on public.estudo_student_states;
create policy "Students read own state"
  on public.estudo_student_states for select to authenticated
  using ((select auth.uid()) = user_id);

drop policy if exists "Students insert own state" on public.estudo_student_states;
create policy "Students insert own state"
  on public.estudo_student_states for insert to authenticated
  with check ((select auth.uid()) = user_id);

drop policy if exists "Students update own state" on public.estudo_student_states;
create policy "Students update own state"
  on public.estudo_student_states for update to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

-- Salvamento com revisão monotônica. Se outro dispositivo gravou primeiro,
-- retorna stale=true e não sobrescreve silenciosamente os dados concorrentes.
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
revoke all on function public.save_estudo_state(jsonb, bigint) from public;
grant execute on function public.save_estudo_state(jsonb, bigint) to authenticated;

-- Publicação transacional em lote. A política RLS também exige papel de administrador.
create or replace function public.publish_estudo_questions(p_questions jsonb)
returns integer
language plpgsql
security invoker
set search_path = ''
as $$
declare
  q jsonb;
  v_id text;
  v_count integer := 0;
  v_letter text;
begin
  if (select auth.uid()) is null or not public.is_estudo_admin() then
    raise exception 'Somente administradores podem publicar questões.' using errcode = '42501';
  end if;
  if p_questions is null or jsonb_typeof(p_questions) <> 'array' then
    raise exception 'A publicação exige um array JSON de questões.' using errcode = '22023';
  end if;

  for q in select value from jsonb_array_elements(p_questions) as items(value) loop
    v_id := nullif(q->>'bankId', '');
    if v_id is null or nullif(trim(q->>'enunciado'), '') is null then
      raise exception 'Questão sem bankId ou enunciado.' using errcode = '22023';
    end if;
    if upper(coalesce(q->>'gabarito', '')) not in ('A','B','C','D','E') then
      raise exception 'Gabarito inválido na questão %.', v_id using errcode = '22023';
    end if;
    if jsonb_typeof(q->'alternativas') <> 'object' then
      raise exception 'Alternativas inválidas na questão %.', v_id using errcode = '22023';
    end if;
    foreach v_letter in array array['A','B','C','D','E'] loop
      if nullif(trim(q->'alternativas'->>v_letter), '') is null then
        raise exception 'Alternativa % ausente na questão %.', v_letter, v_id using errcode = '22023';
      end if;
    end loop;
  end loop;

  insert into public.estudo_bank_questions(id, origin, question, updated_at)
  select
    item.value->>'bankId',
    coalesce(nullif(item.value->>'origin', ''), 'Material Importado'),
    item.value,
    now()
  from jsonb_array_elements(p_questions) as item(value)
  on conflict (id) do update
    set origin = excluded.origin,
        question = excluded.question,
        updated_at = now();

  get diagnostics v_count = row_count;
  return v_count;
end;
$$;
revoke all on function public.publish_estudo_questions(jsonb) from public;
grant execute on function public.publish_estudo_questions(jsonb) to authenticated;

-- Ponto único de leitura da biblioteca. SECURITY INVOKER mantém RLS ativa;
-- permissões e quotas por plano serão aplicadas neste ponto na etapa de monetização.
create or replace function public.get_estudo_questions(
  p_limit integer default 1000,
  p_offset integer default 0
)
returns table (id text, origin text, question jsonb, updated_at timestamptz)
language plpgsql
stable
security invoker
set search_path = ''
as $$
declare
  v_limit integer := least(greatest(coalesce(p_limit, 1000), 1), 1000);
  v_offset integer := greatest(coalesce(p_offset, 0), 0);
begin
  if (select auth.uid()) is null then
    raise exception 'Autenticação obrigatória.' using errcode = '42501';
  end if;
  return query
    select q.id, q.origin, q.question, q.updated_at
    from public.estudo_bank_questions q
    order by q.updated_at asc, q.id asc
    limit v_limit offset v_offset;
end;
$$;
revoke all on function public.get_estudo_questions(integer, integer) from public;
grant execute on function public.get_estudo_questions(integer, integer) to authenticated;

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
  if p_choice is null or p_choice not in ('device', 'cloud', 'merged') then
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

-- Nova assinatura com nome próprio: evita sobrecarga PostgREST e preserva
-- compatibilidade da RPC legada usada por clientes já implantados.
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

-- Verificação manual pós-instalação:
-- select count(*) from public.estudo_bank_questions;
-- select count(*) from public.estudo_student_states;
