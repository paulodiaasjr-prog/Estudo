# Bloco S1 — Auditoria e Hardening SQL do Supabase (`A-04`, `A-09`, `A-16`, `A-22`)

- **Branch de referência (baseline):** `qa/etapa-5.3-supabase` (`455bed178c519f71ca9523a9cad843f346587b72`)
- **Escopo:** `A-04` (integridade das gravações), `A-09` (permissões das 8 RPCs), `A-16` (retenção determinística por grupo `conflict_id`) e `A-22` (biblioteca compartilhada `estudo_bank_questions` e reconstrução limpa).
- **Fronteira de segurança:** **nenhum** arquivo em `supabase/migrations/` foi alterado ou adicionado; todos os SQLs candidatos e de reversão permanecem em `supabase/qa/` até aprovação do Bloco S2 (backup restaurável) e autorização expressa de Paulo Dias.

---

## 1. A-04 — Revisão da correção candidata `candidate-state-rpc-only.sql`

- **Conclusão da revisão:** mantida **integralmente sem reescrita** (`supabase/qa/candidate-state-rpc-only.sql` e `supabase/qa/rollback-state-rpc-only.sql`).
- **Precondições verificadas antes de alterar catálogo:** `save_estudo_state(jsonb, bigint)` deve ter `owner = postgres`, `search_path = ""`, `prosecdef = false` (ou já `true` em reaplicação idempotente? — exige `false` na aplicação limpa e `true` no rollback) e hash MD5 normalizado exato `5c47dd9ac47c98682a9dbd2d3d248e00`.
- **Privilégios efetivos pós-aplicação:** revoga `INSERT, UPDATE, DELETE` em `public.estudo_student_states` de `authenticated`, `anon` e `public`, preservando `SELECT` sob RLS (`user_id = (select auth.uid())`); promove `save_estudo_state(jsonb, bigint)` para `SECURITY DEFINER`, revogando `EXECUTE` de `public, anon` e concedendo apenas a `authenticated`.
- **Invariantes preservados:** isolamento por `(select auth.uid())`, revisão otimista (`p_expected_revision`), teto de 8 MiB (`octet_length(p_data::text) <= 8388608`, SQLSTATE `22023`), compatibilidade com `origin/main` (`b8b9c6c`) e `qa/etapa-5.3-supabase` (`455bed1`) — ambos já gravam exclusivamente via RPC `save_estudo_state`.
- **Composição com S1:** totalmente ortogonal a `S1-B1`, `S1-B2` e `S1-C` (nenhum deles altera o corpo ou o hash de `save_estudo_state`).

---

## 2. A-09 — Auditoria individual das 8 funções RPC

### 2.1 Diagnóstico de privilégios na baseline (`00-initial.sql` + 3 migrations + default privileges do Supabase)

No PostgreSQL gerenciado pelo Supabase, `ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon, authenticated` concede `EXECUTE` diretamente ao papel `anon` em toda função criada no schema `public`. Quando uma migration executa apenas `revoke all on function ... from public;` (sem listar `anon`), o privilégio direto de `anon` **permanece ativo**.

| # | Função RPC (`public.*`) | Assinatura | Modo | Owner | `search_path` | Baseline `anon` | Baseline `authenticated` | Achado / Ação S1 |
|---|---|---|---|---|---|---|---|---|
| 1 | `is_estudo_admin` | `()` | `DEFINER` | `postgres` | `""` | **EXPOSTO** (`false`, HTTP 200) | `EXECUTE` | `S1-B1`: revogar `PUBLIC, anon` |
| 2 | `save_estudo_state` | `(jsonb, bigint)` | `INVOKER` → `DEFINER` (A-04) | `postgres` | `""` | Revogado (`20261227100336`) | `EXECUTE` | `S1-B1`: reforçar idempotente `PUBLIC, anon` |
| 3 | `publish_estudo_questions` | `(jsonb)` | `INVOKER` | `postgres` | `""` | **EXPOSTO** (guard interno 42501) | `EXECUTE` (guard admin) | `S1-B1`: revogar `PUBLIC, anon` |
| 4 | `get_estudo_questions` | `(integer, integer)` | `INVOKER` | `postgres` | `""` | **EXPOSTO** (falha em tabela) | `EXECUTE` | `S1-B1`: revogar `PUBLIC, anon` |
| 5 | `get_estudo_state_versions` | `(integer)` | `DEFINER` | `postgres` | `""` | **EXPOSTO** (guard interno 42501) | `EXECUTE` | `S1-B1`: revogar `PUBLIC, anon` |
| 6 | `resolve_estudo_sync_conflict` *(legada v1)* | `(text, jsonb, bigint, bigint)` | `DEFINER` | `postgres` | `""` | **EXPOSTO** (guard interno 42501) | `EXECUTE` (**0 chamadores**) | `S1-B1`: revogar `PUBLIC, anon` · `S1-B2`: revogar `authenticated` (opt-in) |
| 7 | `resolve_estudo_sync_conflict_v2` | `(text, jsonb, jsonb, bigint, bigint)` | `DEFINER` | `postgres` | `""` | Revogado (`20261227100336`) | `EXECUTE` | `S1-B1`: reforçar idempotente `PUBLIC, anon` |
| 8 | `restore_estudo_state_version` | `(uuid, bigint)` | `DEFINER` | `postgres` | `""` | **EXPOSTO** (guard interno 42501) | `EXECUTE` | `S1-B1`: revogar `PUBLIC, anon` |

> **Observação sobre `supabase/qa/auth-fixture.sql`:** atualizado para incluir `alter default privileges in schema public grant execute on functions to anon, authenticated;`, reproduzindo com fidelidade no PostgreSQL 17 descartável o comportamento real do Supabase hospedado e permitindo reproduzir a exposição de `anon` antes da correção (`supabase/qa/assert-rpc-grants-exposure.sql`).

### 2.2 Auditoria de dependências da RPC legada v1 (`resolve_estudo_sync_conflict`)

Verificada a ausência total (**0 chamadores**) em todas as branches relevantes:
- `origin/main` (`b8b9c6c197bd56eeb82e4107adc4a88f17efc0dd`) — 0 referências.
- `origin/integration/consolidacao-etapas-1-3-main` (`eb94ccb`) — 0 referências.
- `origin/integration/etapa-5-qualidade-confiabilidade` (`5c819c1`) — 0 referências.
- `origin/feature/etapa2-seguranca` — 0 referências.
- `qa/etapa-5.3-supabase` (`455bed1`) — usa exclusivamente `resolve_estudo_sync_conflict_v2`.

### 2.3 Separação modular (`S1-B1` vs `S1-B2`)

- **`S1-B1` (`candidate-rpc-grants.sql` / `rollback-rpc-grants.sql`):** revoga `EXECUTE` de `PUBLIC, anon` nas 8 assinaturas sem alterar o acesso de `authenticated` na v1. Risco de incompatibilidade: nulo para clientes autenticados.
- **`S1-B2` (`candidate-deprecate-conflict-v1.sql` / `rollback-deprecate-conflict-v1.sql`):** revoga `EXECUTE` de `authenticated` exclusivamente na assinatura legada v1 (`resolve_estudo_sync_conflict(text, jsonb, bigint, bigint)`), mantendo o corpo da função intacto para rollback instantâneo em caso de qualquer cliente em cache antigo.

---

## 3. A-16 — Retenção, listagem e restauração coerentes por grupo `conflict_id` (`S1-C`)

### 3.1 Causas raiz reproduzidas (`assert-retention-split-repro.sql` e `assert-retention-mixed-ttl-repro.sql`)

1. **Divisão no teto de 60 linhas (`assert-retention-split-repro.sql`):** na baseline (`20261227010549` e `20261227100336`), `order by created_at desc, id desc offset 60` removia 1 linha individual ao atingir 61 linhas (30 pares + 1 `before_restore`), deixando órfã a outra metade do par mais antigo; sob timestamps coincidentes, `id desc` (UUID v4 aleatório) tornava o corte não determinístico.
2. **Divisão sob TTL misto de 30 dias (`assert-retention-mixed-ttl-repro.sql`, reproduzido em PostgreSQL 17 no run `52430608688` sobre `c9c4b06`):** tanto na baseline quanto no primeiro rascunho de S1-C (`11c0d47`), um grupo com o mesmo `conflict_id` tendo `cloud` com 31 dias e `device` com 29 dias tinha apenas `cloud` apagado (por filtro linha-a-linha `v.created_at < now() - interval '30 days'`), era devolvido pela metade em `get_estudo_state_versions` e rejeitado com `P0002` ao restaurar `cloud`.

### 3.2 Solução coerente por grupo (`candidate-version-retention.sql` / `rollback-version-retention.sql`)

- **Precondição estrita:** valida os 4 hashes MD5 normalizados da baseline antes de substituir `get_estudo_state_versions`, `resolve_estudo_sync_conflict`, `resolve_estudo_sync_conflict_v2` e `restore_estudo_state_version`.
- **Regra única de TTL por grupo (`30 dias`) compartilhada por retenção, listagem e restauração:**
  - Um grupo `conflict_id` (escopado por `user_id`) é considerado **ativo** enquanto `max(created_at) >= now() - interval '30 days'` (conservador: nunca apaga nem oculta uma metade recuperável antes de o grupo inteiro exceder 30 dias) e **expirado** somente quando todas as linhas do grupo excedem 30 dias.
  - **Retenção (nas 3 RPCs gravadoras):** `active_groups` agrupa todas as linhas do usuário por `conflict_id` com `having max(created_at) >= now() - interval '30 days'`, contabilizando `group_size = count(*)` (todas as linhas do grupo, inclusive uma metade > 30 dias pareada com uma metade < 30 dias); ordena por `(group_created_at desc, group_max_revision desc, conflict_id desc)` e retém `cum_rows <= 60 or group_rank = 1`, excluindo via `not exists (select 1 from retained_groups ...)` — **sem** filtro destrutivo linha-a-linha por `created_at`.
  - **Listagem (`get_estudo_state_versions(p_limit)`):** aplica o mesmo `active_groups` e ordenação determinística de grupo, selecionando apenas grupos inteiros com `cum_rows <= v_limit`, devolvendo linhas ordenadas por `(group_created_at desc, group_max_revision desc, conflict_id desc, case source when 'cloud' then 1 when 'device' then 2 else 3 end, id desc)` (pares sempre adjacentes `cloud -> device`, mesmo com timestamps distintos).
  - **Restauração (`restore_estudo_state_version`):** verifica `exists (select 1 from estudo_student_state_versions vg where vg.user_id = v_user_id and vg.conflict_id = v.conflict_id and vg.created_at >= now() - interval '30 days')`, mantendo coerência exata com retenção e listagem.
- **Política explícita para limites ímpares (`p_limit`):**
  - Invariantes simultâneos para todo `p_limit ∈ [1, 60]`: `0 <= linhas retornadas <= p_limit` **e** `0` pares divididos na resposta.
  - Exemplos: sobre pares de 2 linhas, `p_limit = 3` devolve `2` linhas (1 par completo) e `p_limit = 59` devolve `58` linhas (29 pares completos). Com 1 `before_restore` no topo, `p_limit = 1` devolve `1` linha e `p_limit = 3` devolve `3` linhas (`before_restore` + 1 par). Quando `p_limit = 1` e o grupo mais recente tem 2 linhas, devolve `0` linhas em vez de dividir o par ou exceder `p_limit` (o cliente oficial do ESTUDO consulta sempre `p_limit = 60`).
- **Política explícita para snapshots legados já órfãos:**
  - Snapshots já órfãos provenientes da baseline (1 linha de `cloud` ou `device` sem contraparte) são tratados naturalmente como grupos de tamanho `1`: **não há limpeza retroativa destrutiva**. Permanecem listáveis e restauráveis até expirarem (> 30 dias) ou saírem naturalmente pelo teto de 60 linhas, sem jamais provocar a divisão de pares íntegros.
- **Preservação de privilégios:** reaplica `revoke all ... from public, anon;` sem reabrir `authenticated` na v1 caso `S1-B2` já esteja aplicado.
- **Limitações explícitas da reversão e da comparação de hashes:**
  - `rollback-version-retention.sql` restaura apenas as **definições SQL normalizadas** das 4 funções (corpos, `SECURITY DEFINER`, `owner`, `search_path`); **ele não recupera snapshots já excluídos** por execuções anteriores de retenção — a recuperação de dados apagados depende exclusivamente de backup externo validado no Bloco S2.
  - A comparação de hashes MD5 em `compare-functions.sql` comprova equivalência do corpo normalizado (`prosrc`), **não** prova completa de ACL/grants; privilégios efetivos são auditados e validados separadamente por `assert-rpc-grants-exposure.sql`, `assert-rpc-grants.sql`, `assert-deprecate-conflict-v1.sql` e `assert-rpc-only.sql`.

### 3.3 Análise de impacto de armazenamento (sem operações pagas)

- **Relação de volume vs baseline:** a retenção por grupo **nunca** excede o teto de 60 linhas (quando há número ímpar de grupos de 1 linha e o próximo grupo é um par de 2 linhas, mantém 59 linhas em vez de 60).
- **Teto teórico sem compressão:** `60 linhas × 8 MiB = 480 MiB` por conta (próximo ao teto de `500 MiB` do plano Supabase Free).
- **Evidência física medida e ressalva sobre TOAST:** o inventário físico já registrado em `supabase/qa/BACKUP-RESTORE-5.3.md` apontou `1.400.832 B` (~`1,34 MiB`) na tabela `estudo_student_state_versions`. Embora o PostgreSQL aplique compressão TOAST a valores `jsonb` extensos, **a taxa efetiva de compressão não foi medida empiricamente em cargas reais** e não deve ser tomada como garantia de capacidade.
- **Risco residual documentado:** para múltiplas contas ativas com snapshots próximos de 8 MiB, o teto de `60` versões por conta permanece um risco real de capacidade (endereçamento estrutural previsto na redução de duplicação de questões em `history` — `A-25`, Etapa 5.5 — sem alteração arbitrária de limites neste bloco).

---

## 4. A-22 — Biblioteca compartilhada (`estudo_bank_questions`) e estratégia de transição

### 4.1 Dependências reais auditadas em `estudo_bank_questions`

| # | Componente / Origem | Operação em `estudo_bank_questions` | Por que depende de `SELECT` na tabela |
|---|---|---|---|
| 1 | `origin/main` (`b8b9c6c`, `public/index.html:3190`) | `.from('estudo_bank_questions').select(...)` | Frontend atualmente publicado em produção lê a biblioteca diretamente da tabela. |
| 2 | `qa/etapa-5.3-supabase` (`455bed1`) — `get_estudo_questions(int, int)` | `SECURITY INVOKER` (`20261227010545`) | Executa com privilégios do chamador (`authenticated`), exigindo `SELECT` na tabela e passando pela RLS. |
| 3 | `00-initial.sql` — `publish_estudo_questions(jsonb)` | `SECURITY INVOKER`, `INSERT ... ON CONFLICT DO UPDATE` | Executa como admin autenticado (`authenticated`). |
| 4 | `public/index.html` (`main` e `qa`) — `deleteLibraryOrigin` / `deleteEditedBankQuestion` | `.from('estudo_bank_questions').delete().eq(...)` | No PostgreSQL, `DELETE ... WHERE col = ...` exige privilégio `SELECT` nas colunas filtradas pelo `WHERE`. |

> **Decisão obrigatória de segurança operacional:** **NÃO** revogar `SELECT` em `estudo_bank_questions` no ambiente hospedado nem na branch QA enquanto `origin/main` estiver publicado.

### 4.2 Experimento controlado em ambiente descartável (`supabase/qa/assert-bank-transition-experiment.sql`)

Executado integralmente dentro de `BEGIN ... ROLLBACK` no PostgreSQL 17 descartável:
- **Experimento 1 (savepoint revertido):** comprova que `REVOKE SELECT ON public.estudo_bank_questions FROM authenticated` quebra imediatamente tanto `get_estudo_questions()` (`insufficient_privilege`) quanto o `DELETE ... WHERE id = ...` do administrador (`insufficient_privilege`), além de quebrar `origin/main`.
- **Experimento 2 (Alternativa A para Fase 2, somente após aposentadoria de `origin/main`):**
  1. Promover `public.get_estudo_questions(integer, integer)` para `SECURITY DEFINER` (com `search_path = ''`, owner `postgres` e `anon` revogado).
  2. Substituir a policy `SELECT` da tabela para `using (public.is_estudo_admin())` (mantendo o grant de `SELECT` para `authenticated` apenas filtrado por RLS).
  - **Resultado comprovado:** estudante autenticado recebe `0` linhas em leitura direta da tabela, mas continua recebendo todas as questões via RPC `get_estudo_questions()`; administrador mantém `publish_estudo_questions()` e `DELETE ... WHERE id/origin` 100% operacionais; `anon` segue bloqueado em tabela e RPC.
- **Alternativa B (futura, coordenada com Bloco F1 / `A-17`):** criar RPCs administrativas dedicadas de exclusão (`delete_estudo_questions_by_origin` / `delete_estudo_question_by_id`) e então revogar `SELECT, INSERT, UPDATE, DELETE` diretos da tabela para `authenticated`, tornando toda a biblioteca 100% RPC-only.

### 4.3 Fases de transição recomendadas

1. **Fase 1 (atual — Bloco S1):** preservar `SELECT` autenticado em `estudo_bank_questions` (validado em `native-auth.cjs`), manter `anon` bloqueado e formalizar reconstrução limpa em `supabase/README.md`.
2. **Fase 2 (somente após publicação do novo frontend que usa `get_estudo_questions` e aposentadoria completa do bundle `origin/main`):** aplicar Alternativa A (ou Alternativa B após entrega das RPCs administrativas de exclusão no Bloco F1 / `A-17`), mediante novo candidato SQL em `supabase/qa/` e aprovação explícita.

---

## 5. Ordem de aplicação e matriz de rollback independente (para futuro Bloco S2)

| Ordem | Unidade | Arquivo candidato (`supabase/qa/`) | Rollback independente (`supabase/qa/`) | Dependência |
|---|---|---|---|---|
| 1 | **A-04** | `candidate-state-rpc-only.sql` | `rollback-state-rpc-only.sql` | Nenhuma (compatível com `main` e `qa`) |
| 2 | **A-09 (S1-B1)** | `candidate-rpc-grants.sql` | `rollback-rpc-grants.sql` | Nenhuma (revoga apenas `PUBLIC, anon`) |
| 3 | **A-16 (S1-C)** | `candidate-version-retention.sql` | `rollback-version-retention.sql` | Nenhuma (valida os 4 MD5 da baseline) |
| 4 | **A-09 (S1-B2)** | `candidate-deprecate-conflict-v1.sql` | `rollback-deprecate-conflict-v1.sql` | Opcional/independente; requer confirmação de ausência de clientes v1 |

**Ordem reversa testada em CI (`supabase-qa.yml`):** `rollback-deprecate-conflict-v1.sql` → `rollback-version-retention.sql` → `rollback-rpc-grants.sql` → `rollback-state-rpc-only.sql` → confirmação de 0 diferenças em `compare-functions.sql` e `compare-columns.sql`.
