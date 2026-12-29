# Pré-implantação — 5.3 (Pacote Modular Bloco S1)
Os SQLs candidatos do Bloco S1 permanecem exclusivamente em `supabase/qa/` — **fora de `supabase/migrations/`** — até conclusão do Bloco S2 (comprovação de backup restaurável) e autorização específica de Paulo Dias.

## Unidades modulares do pacote S1
1. **`candidate-state-rpc-only.sql` (A-04):** altera apenas privilégios de `estudo_student_states` e modo `SECURITY DEFINER` de `save_estudo_state`; não altera dados, tabelas, RLS ou o corpo da RPC.
2. **`candidate-rpc-grants.sql` (A-09 / S1-B1):** revoga `EXECUTE` de `PUBLIC, anon` nas 8 assinaturas RPC do schema `public`, mantendo `authenticated` intacto nas 7 RPCs ativas.
3. **`candidate-version-retention.sql` (A-16 / S1-C):** substitui as 4 RPCs de histórico (`get_estudo_state_versions`, `resolve_estudo_sync_conflict`, `resolve_estudo_sync_conflict_v2`, `restore_estudo_state_version`) por retenção atômica determinística por grupo `conflict_id` (teto ≤ 60 linhas sem dividir pares) e ordenação adjacente `cloud -> device`.
4. **`candidate-deprecate-conflict-v1.sql` (A-09 / S1-B2, opt-in):** revoga `EXECUTE` de `authenticated` na RPC legada `resolve_estudo_sync_conflict(text, jsonb, bigint, bigint)` (0 chamadores em todas as branches), preservando o corpo da função para reversão instantânea.
5. **A-22 (`estudo_bank_questions`):** **NÃO** integra o pacote de revogação imediata porque `origin/main` ainda depende de `SELECT` direto na tabela; a transição segura (Fase 2) está documentada e testada em transação revertida em `supabase/qa/BLOCO-S1-AUDITORIA-SQL.md` e `supabase/qa/assert-bank-transition-experiment.sql`.

## Gates
- CI PostgreSQL descartável (`supabase-qa.yml`): reprodução pré-correção (A-04, A-09, A-16), aplicação modular dos 4 candidatos com precondições/pós-condições, isolamento, rollback completo até baseline exata (`compare-functions.sql` = 0 diff), reaplicação e experimento revertido A-22.
- CI Supabase nativo (`supabase-native-qa.yml`): Auth, PostgREST (incluindo testes negativos das 8 RPCs para `anon`, v1 para `authenticated`, pares A-16 e compatibilidade A-22), recuperação de senha via Mailpit e 25 cenários Playwright seriais.
- CI publicado somente leitura: igualdade dos assets públicos de produção com `main` e verificação do contrato da gravação. Em divergência, suspender implantação até identificar a versão implantada.
- Confirmar histórico remoto, hashes dos corpos, owner, `search_path`, grants e RLS imediatamente antes da implantação. Confirmar ausência de execução E2E QA concorrente. Nunca consultar dados de estudantes para essa verificação.
- Confirmar backup/restauração comprovadamente restaurável (Bloco S2), janela de menor uso e autorização específica de Paulo para aplicar cada unidade no projeto hospedado. Todas as unidades usam transação explícita com `lock_timeout = '5s'` e `statement_timeout = '30s'`; em falha abortam sem alterar dados. Não repetir sem investigar.
- Aplicar somente as unidades autorizadas por mecanismo de migração oficial, registrar a versão retornada pelo Supabase e alinhar arquivo de migration sem reaplicar SQL nem reparar histórico sem autorização.
- Verificar catálogo após aplicação (definer, proprietário, hashes, RLS, grants por tabela/função, `EXECUTE`), Security Advisors e executar a suíte QA em preview confirmado com grupo serial. Não utilizar estudantes reais. Não publicar produção.
- Monitorar erros agregados de gravação, pendências e autenticação sem payloads pessoais.

## Reversão independente
Em incompatibilidade, registrar sintomas e interromper novas tentativas. Cada unidade possui rollback independente (ordem reversa completa: `rollback-deprecate-conflict-v1.sql` → `rollback-version-retention.sql` → `rollback-rpc-grants.sql` → `rollback-state-rpc-only.sql`). Atenção:
- Os rollbacks de A-04 e S1-B1 reabrem intencionalmente as lacunas originais e exigem decisão explícita; usar apenas como contingência, sem restaurar banco nem excluir snapshots por causa dessas alterações.
- **`rollback-version-retention.sql` restaura apenas as definições SQL normalizadas das 4 funções; ele NÃO recupera snapshots anteriormente excluídos pela política de retenção.** A recuperação de dados apagados exige backup externo validado no Bloco S2.
- A comparação de hashes MD5 em `compare-functions.sql` valida apenas os corpos normalizados (`prosrc`) e **não substitui** a verificação completa de ACLs/grants (`has_function_privilege`, `has_table_privilege`, RLS e Security Advisors).

## Auth hospedado
O assessor indicou proteção de senhas comprometidas desativada. Revisar no dashboard autenticado os provedores habilitados, confirmação de e-mail, política de senha, duração de sessão/JWT, URLs Site URL/redirect, SMTP e disponibilidade/custo da proteção. Não mudar configuração ou plano sem autorização. Fluxo local de recuperação já aprovado com Mailpit. O fluxo hospedado exige caixa de QA autorizada e sem uso de conta real de estudante.
