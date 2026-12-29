-- Only for ephemeral PostgreSQL, never for a linked Supabase project.
create role anon nologin;
create role authenticated nologin;
create schema auth;
create table auth.users(id uuid primary key);
create function auth.uid() returns uuid language sql stable
set search_path = '' as $$
 select nullif(current_setting('request.jwt.claim.sub', true),'')::uuid
$$;
grant usage on schema auth to anon, authenticated;
grant execute on function auth.uid() to anon, authenticated;
-- Espelha o comportamento padrão do Supabase em projetos reais, onde novas
-- funções em public recebem EXECUTE para anon/authenticated via default privileges.
alter default privileges in schema public grant execute on functions to anon, authenticated;
