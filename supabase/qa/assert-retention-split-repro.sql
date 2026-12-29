-- Reprodução pré-correção de A-16: `order by created_at desc offset 60`
-- divide um par `cloud`/`device` (mesmo conflict_id) ao atingir 61 registros
-- (30 pares de conflito = 60 linhas + 1 restauração `before_restore`).
\set ON_ERROR_STOP on
begin;

insert into auth.users values ('00000000-0000-4000-8000-000000000016');
insert into public.estudo_student_states(user_id, data, revision)
values ('00000000-0000-4000-8000-000000000016', '{"seed":true}', 1);

-- Insere 30 pares de conflito (60 linhas), com o mesmo created_at por par.
do $$
declare
  i integer;
  cid uuid;
  ts timestamptz;
begin
  for i in 1..30 loop
    cid := gen_random_uuid();
    ts := now() - ((31 - i) * interval '1 minute');
    insert into public.estudo_student_state_versions(conflict_id, user_id, source, revision, data, created_at)
    values
      (cid, '00000000-0000-4000-8000-000000000016', 'cloud', i, jsonb_build_object('pair', i, 'src', 'cloud'), ts),
      (cid, '00000000-0000-4000-8000-000000000016', 'device', i, jsonb_build_object('pair', i, 'src', 'device'), ts);
  end loop;
end $$;

set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-000000000016', true);

do $$
declare
  v_target uuid;
begin
  select id into strict v_target
  from public.get_estudo_state_versions(60)
  limit 1;
  if not (select ok from public.restore_estudo_state_version(v_target, 1)) then
    raise exception 'Falha ao disparar restauração na reprodução A-16';
  end if;
end $$;

reset role;
do $$
declare
  split_pairs integer;
begin
  select count(*) into split_pairs
  from (
    select conflict_id
    from public.estudo_student_state_versions
    where user_id = '00000000-0000-4000-8000-000000000016'
      and source in ('cloud', 'device')
    group by conflict_id
    having count(*) <> 2
  ) broken;

  if split_pairs < 1 then
    raise exception 'Divisão de par esperada em A-16 não foi reproduzida (split_pairs=%)', split_pairs;
  end if;
end $$;

rollback;
