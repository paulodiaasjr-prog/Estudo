-- Rollback independente exclusivamente para o candidato S2 (geração durável de recuperação).
-- Remove apenas os objetos aditivos criados por candidate-recovery-generation.sql,
-- preservando integralmente as 4 tabelas e 8 RPCs da baseline / Bloco S1.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '30s';

drop function if exists public.resolve_estudo_sync_conflict_v3(text, jsonb, jsonb, bigint, bigint, uuid);
drop function if exists public.save_estudo_state_v2(jsonb, bigint, uuid);
drop table if exists public.estudo_recovery_state;

commit;
