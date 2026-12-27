-- Emergency rollback only, subject to explicit approval.
-- Restores the previous permissions and intentionally reopens the known bypass.
begin;
set local lock_timeout='5s';
set local statement_timeout='30s';
lock table public.estudo_student_states in share row exclusive mode;
do $$
begin
  if not exists(select 1 from pg_proc where oid='public.save_estudo_state(jsonb,bigint)'::regprocedure
      and prosecdef and pg_get_userbyid(proowner)='postgres' and proconfig=array['search_path=""']::text[]
      and md5(regexp_replace(trim(prosrc),'\s+',' ','g'))='5c47dd9ac47c98682a9dbd2d3d248e00')
  then raise exception 'Versão inesperada; rollback interrompido'; end if;
end $$;
grant insert, update on public.estudo_student_states to authenticated;
alter function public.save_estudo_state(jsonb,bigint) security invoker;
do $$
begin
 if not has_table_privilege('authenticated','public.estudo_student_states','INSERT')
    or not has_table_privilege('authenticated','public.estudo_student_states','UPDATE')
    or (select prosecdef from pg_proc where oid='public.save_estudo_state(jsonb,bigint)'::regprocedure)
 then raise exception 'Rollback não confirmado'; end if;
end $$;
commit;
