-- CANDIDATE ONLY. Requires explicit approval and deployment review before remote use.
-- The existing save RPC validates auth.uid(), ownership, revision and payload.
-- Run as trusted owner, keeping its empty search_path and qualified relations.
begin;
alter function public.save_estudo_state(jsonb,bigint) security definer;
revoke all on function public.save_estudo_state(jsonb,bigint) from public, anon, authenticated;
grant execute on function public.save_estudo_state(jsonb,bigint) to authenticated;
revoke insert, update on public.estudo_student_states from public, anon, authenticated;
commit;
