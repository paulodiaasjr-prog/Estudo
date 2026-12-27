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

## Observação sobre o schema inicial

O arquivo `schema.sql` é a referência consolidada do esquema atual e foi validado sintaticamente em uma transação revertida. A estrutura inicial do ESTUDO foi criada antes da adoção do histórico formal de migrações; por isso, o histórico remoto atualmente contém as duas migrações incrementais acima, não uma migração de baseline completa.

**Não use `supabase db reset` em uma base local vazia esperando que apenas os dois arquivos incrementais criem toda a estrutura inicial.** A migração de baseline ainda precisa ser organizada separadamente antes de adotar resets locais como mecanismo de bootstrap completo.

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
