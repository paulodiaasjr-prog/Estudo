# Relatório de homologação — PR #10

## 1. Identificação do ambiente

- Repositório: `paulodiaasjr-prog/Estudo`
- Pull request: [#10 — Consolidação das Etapas 1 a 3](https://github.com/paulodiaasjr-prog/Estudo/pull/10)
- Branch: `integration/consolidacao-etapas-1-3-main`
- Commit da prévia validada: `5ddc5cf82290f9df8d795364041758f81b3abee9`
- Prévia Cloudflare: https://5e5f371f-estudo.paulo-diaas-jr.workers.dev
- Backend: projeto Supabase remoto associado ao ambiente de homologação.
- Produção: não foi alterada; PR continua em draft e não foi mesclado.

Este documento registra evidências observadas. “Aprovado” significa que o fluxo descrito foi executado e o resultado esperado foi observado no ambiente indicado; não significa cobertura exaustiva de todas as combinações ou dispositivos.

## 2. Resumo executivo

A homologação confirmou, em testes de banco e navegador, os principais caminhos de autenticação pública, execução e retomada de sessões, Caderno de Erros, sincronização entre dois dispositivos, isolamento de versões por usuário e restauração de snapshot.

A validação não é integral. Permanecem pendentes: teste de layout em viewport mobile, cobertura funcional de todos os módulos, repetição controlada do conflito simultâneo no mesmo campo e uma revisão final dos avisos de hardening do Supabase. Os testes concorrentes automatizados tiveram interferência entre execuções; por isso, não são classificados como aprovação do fluxo de conflito manual.

## 3. Testes de banco de dados e Supabase

### 3.1 Migrações e schema

- As duas migrações incrementais foram aplicadas em ordem no projeto remoto e aparecem no histórico de migrações.
- O arquivo completo `supabase/schema.sql` foi executado em transação com `ROLLBACK`, sem erro, após a correção dos delimitadores de quatro funções SQL.
- A leitura autenticada por `get_estudo_questions(10, 0)` retornou 10 questões.
- Uma segunda identidade autenticada recebeu zero versões pertencentes ao primeiro usuário.
- A resolução de conflito válida retornou `ok=true`, `stale=false`.
- A tentativa com revisão remota obsoleta retornou `ok=false`, `stale=true`, sem sobrescrever a revisão.
- A restauração de versão válida retornou `ok=true`, `stale=false`.
- O round-trip sequencial — criar snapshots, listá-los por RPC e restaurar — foi concluído em transação revertida.
- Os testes SQL de escrita citados acima foram revertidos com `ROLLBACK`; os testes funcionais de navegador descritos adiante, por outro lado, gravaram dados deliberados na conta isolada de homologação.

### 3.2 Controles de segurança observados

- RLS está habilitado na tabela de versões.
- Não há concessão de leitura direta da tabela privada de versões para `anon` ou `authenticated`; o acesso ocorre por RPC.
- As funções privilegiadas inspecionadas verificam `auth.uid()`, restringem os registros ao usuário autenticado e definem `search_path = ''`.
- Não foram encontrados alertas críticos no Security Advisor durante a inspeção.

Ressalvas:
- Permanecem avisos relacionados à execução por usuários autenticados de quatro funções `SECURITY DEFINER`. As funções são necessárias ao fluxo RPC atual e tiveram seus corpos inspecionados, mas isso não elimina a necessidade de uma revisão futura de hardening.
- A proteção contra senhas vazadas no Auth permanece desativada e deve ser avaliada separadamente.
- Os avisos informativos de RLS sem políticas nas tabelas protegidas por revogação de privilégios/RPC devem permanecer documentados e ser reavaliados caso o modelo de acesso seja alterado.

## 4. Testes de navegador — camada pública

Na prévia Cloudflare:

- A página inicial carregou com título, formulário e controles de autenticação.
- A alternância entre login e cadastro funcionou.
- Campos obrigatórios vazios foram bloqueados pela validação nativa do navegador.
- Recuperação de senha sem e-mail exibiu a mensagem de validação esperada, sem disparar solicitação.
- `config.js` carregou e disponibilizou a configuração Supabase esperada; o botão de login ficou habilitado e não houve aviso visível de configuração ausente.
- Uma tentativa negativa de autenticação retornou credenciais inválidas; não foi criada conta nem sessão.

Observação de acessibilidade: a mensagem de erro de recuperação de senha foi apresentada com `role=status`; recomenda-se avaliar se `role=alert` seria mais apropriado para anunciar o erro.

## 5. Testes autenticados de sessão e aprendizagem

Na conta dedicada de homologação:

### 5.1 Sessão personalizada e feedback

- Foi montada uma sessão de três questões a partir da seleção manual no Banco geral.
- Uma resposta incorreta e duas corretas foram registradas.
- O feedback apresentou alternativa marcada, gabarito, comentário e pegadinha.
- O resultado final foi 2 acertos, 1 erro e 0 em branco.
- O Caderno de Erros registrou a questão incorreta com causa e anotação.

### 5.2 Interrupção, reload e retomada

- Uma sessão de uma questão foi interrompida e salva.
- Após recarregar a página, ela continuou disponível em Sessões interrompidas.
- A retomada preservou alternativa e marcador de certeza.
- A resposta correta posterior finalizou a sessão.
- A questão permaneceu no Caderno de Erros como “Corrigida posteriormente”, preservando o registro histórico do erro em vez de removê-lo automaticamente.

Esses fluxos foram aprovados na prévia. Os registros de sessão criados para QA foram mantidos na conta dedicada.

## 6. Testes autenticados de sincronização e histórico

### 6.1 Escritas independentes em dois dispositivos

- Foram realizadas alterações independentes no calendário em dois perfis de navegador autenticados.
- Após a sincronização, os compromissos criados nos dois dispositivos ficaram visíveis.
- O resultado observado sustenta o caminho de sincronização de alterações independentes.

### 6.2 Snapshots de conflito

- Foram observados pares de snapshots de origem `cloud` e `device` no histórico remoto.
- A interface chegou a exibir o modal “Conflito entre dispositivos”, identificando alteração incompatível na preferência SRS e oferecendo “Manter esta versão” e “Manter versão da nuvem”.
- Não se considera o clique no botão do modal validado: o modal desapareceu durante uma sequência de execuções automatizadas concorrentes antes de a escolha ser realizada.
- Uma notificação posterior informou que o progresso dos dispositivos havia sido combinado e que as versões anteriores foram preservadas. A existência dos snapshots foi confirmada no banco.

**Classificação:** preservação de snapshots e sincronização independente observadas; escolha manual diretamente no modal não validada nesta rodada.

### 6.3 Restauração da versão da nuvem escolhida

A escolha solicitada pelo responsável pela homologação foi “Manter versão da nuvem”. Como o modal original já não estava disponível, a ação foi executada pelo Histórico de versões, selecionando o snapshot de origem `cloud` correspondente ao par de conflito identificado. A restauração foi confirmada uma única vez.

Resultados observados na interface e confirmados por consulta posterior ao Supabase:

- Notificação: “Versão restaurada. O estado anterior também foi preservado no histórico.”
- Estado de sincronização: “Sincronizado”.
- Revisão do estado: 376.
- Preferência SRS: `longterm` (Longo prazo — 1·4·10·21·45).
- Limite de lote SRS: 15.
- Tema: claro.
- Compromissos: 9.
- Sessões concluídas no histórico: 9.
- Versões históricas: 7.
- O estado imediatamente anterior à restauração foi preservado como versão `before_restore`.
- Os snapshots `cloud` e `device` do conflito permaneceram no histórico.

A restauração pelo histórico validou o mecanismo de restauração e a persistência do snapshot escolhido. Ela não prova que o botão “Manter versão da nuvem” do modal original funciona corretamente, pois esse botão não foi acionado.

### 6.4 Testes concorrentes inconclusivos

Foram iniciadas execuções automatizadas para provocar alterações concorrentes na mesma preferência SRS. A sobreposição de execuções gerou interferência temporal e alterou o estado antes que o cenário pudesse ser isolado. Por esse motivo:

- não classificar o conflito simultâneo no mesmo campo como aprovado;
- não inferir que o fluxo de escolha manual no modal está aprovado;
- repetir esse cenário apenas se houver orçamento e ambiente de navegador controlado, com uma execução por vez.

## 7. Dados de teste e limpeza

A conta dedicada de homologação contém dados de QA persistidos, incluindo compromissos de calendário e sessões concluídas. Os testes de sincronização também deixaram snapshots históricos.

Nenhuma limpeza destrutiva foi executada. Os registros não foram removidos para evitar apagar evidências de homologação. Esses dados não devem ser confundidos com conteúdo de produção ou com preferências pessoais do responsável pelo projeto.

## 8. Limitações e itens pendentes

1. **Mobile:** não testado; a ferramenta de navegador usada nesta rodada não disponibilizou emulação/redimensionamento de viewport.
2. **Conflito manual:** falta repetir, de forma serial e controlada, o conflito no mesmo campo e acionar cada opção do modal.
3. **Cobertura funcional:** ainda não há evidência completa de todos os fluxos de Banco geral, filtros, paginação, montagem de simulados, revisão/SRS, Caderno de Erros em lote, relatórios e desempenho em diferentes volumes.
4. **Hardening Supabase:** revisar a proteção contra senhas vazadas e os avisos sobre funções privilegiadas sem quebrar as RPCs usadas pelo cliente.
5. **Bootstrap:** ainda falta uma baseline formal que reconstrua a estrutura inicial em uma base vazia. Não executar `supabase db reset` em base vazia esperando que somente as duas migrações incrementais criem todas as tabelas-base.
6. **Acessibilidade:** revisar o papel ARIA da mensagem de erro de recuperação de senha e fazer inspeção mais ampla por teclado/leitor de tela.

## 9. Estado de integração

- PR #10 permanece aberto em draft.
- Branch consolidada permanece separada da `main`.
- A `main` e a produção não foram alteradas por esta homologação.
- Não mesclar nem promover a produção até que os itens pendentes sejam avaliados e a decisão de liberação seja tomada.
