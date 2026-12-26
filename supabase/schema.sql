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
  if p_data is null or jsonb_typeof(p_data) <> 'object' then
    raise exception 'Formato de dados pessoais inválido.' using errcode = '22023';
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
as $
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
$;
revoke all on function public.get_estudo_questions(integer, integer) from public;
grant execute on function public.get_estudo_questions(integer, integer) to authenticated;

-- Verificação manual pós-instalação:
-- select count(*) from public.estudo_bank_questions;
-- select count(*) from public.estudo_student_states;
