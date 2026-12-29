-- Rollback de contingência exclusivamente para S1-B1 (A-09).
-- Restaura EXECUTE para `anon` apenas nas 6 RPCs que anteriormente não revogavam `anon`
-- (reabre intencionalmente a exposição de catálogo; usar apenas em contingência aprovada).
begin;
set local lock_timeout = '5s';
set local statement_timeout = '30s';

grant execute on function public.is_estudo_admin() to anon;
grant execute on function public.publish_estudo_questions(jsonb) to anon;
grant execute on function public.get_estudo_questions(integer, integer) to anon;
grant execute on function public.get_estudo_state_versions(integer) to anon;
grant execute on function public.resolve_estudo_sync_conflict(text, jsonb, bigint, bigint) to anon;
grant execute on function public.restore_estudo_state_version(uuid, bigint) to anon;

do $$
begin
  if not has_function_privilege('anon', 'public.is_estudo_admin()', 'EXECUTE') then
    raise exception 'Rollback S1-B1 não confirmado';
  end if;
end $$;

commit;
