# Supabase — ESTUDO

Projeto remoto de referência: `qsusiipczbtpgyzzlegl`.

## Estado do banco remoto

As migrações incrementais e corretiva foram aplicadas e registradas no histórico oficial do Supabase:

| Versão remota | Arquivo local | Finalidade |
|---|---|---|
| `20261227010545` | `20261227010545_20261226170000_stage2_question_access_gateway.sql` | RPC autenticada para leitura paginada da biblioteca |
| `20261227010549` | `20261227010549_20261226190000_sync_version_history.sql` | Histórico privado, resolução de conflitos e restauração |
| `20261227100336` | `20261227100336_stage3_sync_integrity_guardrails.sql` | Limite uniforme de 8 MiB e nova RPC que preserva separadamente dispositivo original, nuvem e estado mesclado |

A função legada `resolve_estudo_sync_conflict` permanece disponível para clientes já implantados. O cliente atualizado usa a função de nome próprio `resolve_estudo_sync_conflict_v2`; não foi criada uma sobrecarga, pois a documentação do Supabase/PostgREST recomenda nomes únicos para funções expostas via RPC.

Os prefixos numéricos dos arquivos correspondem às versões efetivamente registradas no remoto. O sufixo preserva o nome fornecido ao mecanismo de migração.

## Fluxo para próximas alterações

1. Instale a Supabase CLI e autentique-se com `supabase login`.
2. Vincule a pasta local ao projeto com `supabase link --project-ref qsusiipczbtpgyzzlegl`.
3. Confira o estado remoto com `supabase migration list --remote`.
4. Crie cada alteração incremental com `supabase migration new nome_da_alteracao`.
5. Teste a migração em ambiente local/de desenvolvimento antes de aplicá-la ao projeto remoto.
6. Após revisão, aplique as migrações pendentes com `supabase db push --remote`.
7. Confirme novamente com `supabase migration list --remote`.

Não aplique o mesmo SQL manualmente pelo SQL Editor e depois tente reaplicá-lo pela CLI. Quando uma alteração já tiver sido executada manualmente, compare primeiro a estrutura real com o arquivo e use o procedimento oficial de reparo do histórico somente depois de confirmar que o SQL já está aplicado.

## Reconstrução limpa do banco (sem alterar o histórico remoto)

A estrutura inicial do ESTUDO foi criada antes da adoção do histórico formal de migrações; por isso, o histórico remoto registra as **três** migrações incrementais listadas acima (`20261227010545`, `20261227010549`, `20261227100336`), e não uma migração inicial de baseline. O arquivo `schema.sql` é mantido apenas como referência consolidada de leitura (não como fonte de execução remota).

**Não use `supabase db reset` em uma base vazia esperando que apenas `supabase/migrations/*.sql` recriem toda a estrutura inicial, nem altere ou repare o histórico remoto (`supabase_migrations.schema_migrations`) sem autorização expressa.**

### Procedimento oficial de reconstrução em ambiente local/descartável

1. **PostgreSQL 17 descartável (equivalente ao workflow `.github/workflows/supabase-qa.yml`):**
   ```bash
   psql -X -v ON_ERROR_STOP=1 -f supabase/qa/auth-fixture.sql
   psql -X -v ON_ERROR_STOP=1 -f supabase/bootstrap/00-initial.sql
   for f in supabase/migrations/*.sql; do
     psql -X -v ON_ERROR_STOP=1 -f "$f"
   done
   ```
   Em seguida, confirmar fidelidade estrutural com a referência remota:
   ```bash
   psql -X -v ON_ERROR_STOP=1 -At -f supabase/qa/compare-functions.sql
   psql -X -v ON_ERROR_STOP=1 -At -f supabase/qa/compare-columns.sql
   ```
   Ambas as consultas devem retornar saída vazia.

2. **Stack Supabase CLI descartável (equivalente ao workflow `.github/workflows/supabase-native-qa.yml`):**
   - Criar diretório temporário isolado fora do repositório (`supabase init`).
   - Copiar `supabase/bootstrap/00-initial.sql` como primeira migração temporária (`20261226000000_bootstrap.sql`) e copiar `supabase/migrations/*.sql` em ordem cronológica.
   - Opcionalmente (somente em ambiente descartável), copiar os candidatos do Bloco S1 de `supabase/qa/candidate-*.sql` com timestamps posteriores (`20261228000001_...`..`000004_...`).
   - Executar `supabase start` para subir PostgreSQL, GoTrue, PostgREST e Mailpit isolados.

3. **Fronteira de implantação remota:**
   - Todos os SQLs candidatos do Bloco S1 (`candidate-state-rpc-only.sql`, `candidate-rpc-grants.sql`, `candidate-version-retention.sql`, `candidate-deprecate-conflict-v1.sql`) e seus respectivos `rollback-*.sql` permanecem exclusivamente em `supabase/qa/` — **fora de `supabase/migrations/`** — até conclusão do Bloco S2 (comprovação de backup restaurável) e autorização explícita de implantação.
   - Consulte `supabase/qa/BLOCO-S1-AUDITORIA-SQL.md` e `supabase/qa/PRE-IMPLANTACAO-5.3.md` para detalhes de cada intervenção, matriz de rollback e estratégia de transição de `estudo_bank_questions` (A-22).

## Sincronização — etapa corretiva

- `save_estudo_state` e `resolve_estudo_sync_conflict_v2` aplicam o mesmo limite de 8 MiB ao estado JSON enviado pelo cliente.
- O cliente mede o payload antes da RPC, alerta a partir de 6 MiB e mantém as alterações locais pendentes quando ultrapassa o limite. Nenhum histórico é apagado automaticamente.
- A nova RPC recebe o snapshot original do dispositivo em `p_local_data` e, apenas no caminho `merged`, recebe o resultado final em `p_final_data`.
- A RPC preserva o snapshot remoto como `cloud`, o snapshot local bruto como `device` e grava separadamente o estado final escolhido/mesclado. A operação é transacional.
- Em falha de consulta remota, o conflito permanece pendente e os botões de escolha ficam desabilitados. A reconexão ou o botão “Tentar novamente” refaz a consulta; a interface não oferece mais recarga automática que descarte alterações locais pendentes.
- A função antiga permanece para compatibilidade. O cliente novo chama somente `resolve_estudo_sync_conflict_v2`.

## Segurança

- Nunca versione `.env`, chaves secret/service-role ou credenciais.
- Todas as tabelas de dados do ESTUDO no schema `public` devem manter RLS.
- As funções `SECURITY DEFINER` do histórico devem manter verificação explícita de `auth.uid()`, filtragem pelo proprietário e `search_path = ''`.
- Após mudanças em tabelas, funções ou políticas, revise os Security Advisors do Supabase.
