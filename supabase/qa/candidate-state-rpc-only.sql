-- CANDIDATE ONLY. Requires explicit approval for the hosted project.
-- No data is changed. Lock prevents an in-flight direct write across revocation.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '30s';
lock table public.estudo_student_states in share row exclusive mode;
do $$
declare
  f pg_proc%rowtype;
begin
  select * into strict f from pg_proc where oid='public.save_estudo_state(jsonb,bigint)'::regprocedure;
  if f.prosecdef or pg_get_userbyid(f.proowner)<>'postgres'
    or f.proconfig is distinct from array['search_path=""']::text[]
    or md5(regexp_replace(trim(f.prosrc),'\s+',' ','g'))<>'5c47dd9ac47c98682a9dbd2d3d248e00'
    or not (select relrowsecurity from pg_class where oid='public.estudo_student_states'::regclass)
    or not has_table_privilege('authenticated','public.estudo_student_states','SELECT')
    or not has_table_privilege('authenticated','public.estudo_student_states','INSERT')
    or not has_table_privilege('authenticated','public.estudo_student_states','UPDATE')
    or not has_function_privilege('authenticated',f.oid,'EXECUTE')
  then raise exception 'Estado inicial divergente; implantação interrompida'; end if;
end $$;
alter function public.save_estudo_state(jsonb,bigint) security definer;
revoke all on function public.save_estudo_state(jsonb,bigint) from public, anon, authenticated;
grant execute on function public.save_estudo_state(jsonb,bigint) to authenticated;
revoke insert, update on public.estudo_student_states from public, anon, authenticated;
revoke insert (user_id,data,revision,updated_at), update (user_id,data,revision,updated_at)
  on public.estudo_student_states from public, anon, authenticated;
do $$
begin
  if exists(
    select 1 from pg_attribute a cross join (values ('anon'),('authenticated')) as r(role_name)
    where a.attrelid='public.estudo_student_states'::regclass and a.attnum>0 and not a.attisdropped
    and (has_column_privilege(r.role_name,a.attrelid,a.attname,'INSERT') or
         has_column_privilege(r.role_name,a.attrelid,a.attname,'UPDATE'))
  ) or not has_table_privilege('authenticated','public.estudo_student_states','SELECT')
    or has_function_privilege('anon','public.save_estudo_state(jsonb,bigint)','EXECUTE')
    or not has_function_privilege('authenticated','public.save_estudo_state(jsonb,bigint)','EXECUTE')
    or not (select prosecdef from pg_proc where oid='public.save_estudo_state(jsonb,bigint)'::regprocedure)
  then raise exception 'Permissões finais incorretas; migração revertida'; end if;
end $$;
commit;
