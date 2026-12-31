# Etapa 5 — Qualidade e confiabilidade operacional

## 1. Objetivo

Elevar o ESTUDO de uma versão funcional consolidada para uma aplicação cuja qualidade possa ser demonstrada por testes repetíveis, evidências de segurança, comportamento previsível diante de falhas e critérios formais de liberação.

Esta etapa não tem como objetivo acrescentar funcionalidades de produto. O foco é reduzir risco de regressão, perda de dados, acesso indevido, falhas de interface e incidentes de implantação.

## 2. Ponto de partida e limites de integração

- Repositório: `paulodiaasjr-prog/Estudo`.
- Branch desta etapa: `integration/etapa-5-qualidade-confiabilidade`.
- Base da branch: commit consolidado do PR #10, incluindo o relatório de QA mais recente.
- PR #10 permanece aberto em draft; não será mesclado como parte desta etapa.
- A branch `main` e o ambiente de produção não devem ser alterados por esta etapa até aprovação expressa.
- Toda implementação deve ser validada em branch e preview isolados.
- Testes de integração devem usar projeto/conta descartável ou conta dedicada de QA. Não usar dados reais de estudantes.
- Testes destrutivos, restaurações ou limpeza de dados não podem ocorrer em produção.

## 3. Frentes de trabalho

### 5.1 — Automação de testes e regressão

**Objetivo:** estabelecer uma barreira automatizada mínima para toda alteração.

Entregas:
- Executar a suíte existente em `tests/sync-core.test.cjs`.
- Manter o comando `npm test` como contrato de execução.
- Executar a suíte no GitHub Actions em pushes de branches de integração e em pull requests.
- Tornar falhas de teste visíveis como falhas do workflow.
- Revisar cobertura e acrescentar casos de borda ao módulo de sincronização.
- Definir uma estrutura para testes de integração e E2E sem introduzir credenciais no repositório.

Critérios de aceite:
- Workflow executa em Node.js 22.
- Todos os testes da suíte passam em ambiente limpo.
- A falha deliberada de um teste faz o workflow falhar (verificação do comportamento do CI).
- Nenhuma chave privada, token, senha ou service-role key é necessária nos testes unitários.

### 5.2 — Sincronização e concorrência entre dispositivos

**Objetivo:** validar comportamento real de duas sessões independentes diante de edições simultâneas, desconexão e reconexão.

Entregas:
- Preparar testes E2E com dois contextos de navegador independentes.
- Simular offline real no nível de rede do navegador, sem substituir isso por disparo artificial do evento `online`/`offline`.
- Validar alterações independentes em dispositivos diferentes.
- Validar conflito no mesmo campo e apresentação do modal.
- Acionar e verificar as escolhas “Manter esta versão”, “Manter versão da nuvem” e mesclagem automática.
- Validar falha ao consultar a nuvem, tentativa de recuperação e preservação do cache local.
- Conferir os snapshots `cloud` e `device` no histórico privado após cada cenário.

Critérios de aceite:
- Nenhuma atualização local é descartada silenciosamente.
- Nenhuma revisão remota mais recente é sobrescrita sem detecção.
- Cada escolha produz o estado corrente esperado e preserva as duas origens.
- Testes devem ser serializados quando compartilham uma conta.
- A evidência deve incluir estado inicial, ações, resultado no cliente e confirmação no banco.

### 5.3 — Segurança e integridade do Supabase

**Objetivo:** verificar permissões e assegurar que a estrutura do banco possa ser reconstruída de forma documentada.

Entregas:
- Revisar RLS em todas as tabelas expostas pelo schema público.
- Revisar privilégios de funções `SECURITY DEFINER`, verificação de identidade, filtros de proprietário e `search_path`.
- Revisar Auth, recuperação de senha e configuração de proteção contra senhas comprometidas.
- Revisar retenção e limites do histórico de versões.
- Produzir uma baseline de migrations a partir do schema consolidado, sem duplicar nem reaplicar migrações já executadas.
- Testar instalação limpa em banco local descartável e comparar o schema resultante com o projeto de homologação.
- Registrar avisos remanescentes e sua justificativa.

Critérios de aceite:
- Estudante A não pode ler nem alterar dados de estudante B.
- Acesso às tabelas privadas de versões ocorre pelo caminho autorizado.
- Funções privilegiadas têm finalidade, grants e restrições documentados.
- Uma base vazia pode ser reconstruída a partir do procedimento oficial e das migrations ordenadas.
- Nenhum comando de reset é executado contra o projeto remoto ou produção.

### 5.4 — Acessibilidade, responsividade e experiência

**Objetivo:** validar uso consistente em diferentes tamanhos de tela e por tecnologias assistivas.

Entregas:
- Testar viewports mobile, tablet e desktop.
- Revisar navegação por teclado, ordem de foco, estados de foco visíveis e controles não nativos.
- Implementar e testar contenção/restauração de foco em modais.
- Revisar anúncios de toast, status de sincronização e erros de autenticação.
- Conferir controles ocultos em breakpoints pequenos, especialmente saída da conta.
- Executar auditoria automatizada e inspeção manual orientada por WCAG 2.2 AA, registrando exceções.

Critérios de aceite:
- Fluxos centrais utilizáveis sem mouse.
- Modais não deixam o foco escapar para o conteúdo de fundo.
- Mensagens dinâmicas importantes são anunciadas corretamente.
- Não há conteúdo essencial cortado ou inacessível em viewports suportados.

### 5.5 — Desempenho e prontidão operacional

**Objetivo:** obter evidências de comportamento sob volume e preparar procedimentos de implantação e recuperação.

Entregas:
- Medir carregamento inicial, navegação, pesquisas e renderização de listas.
- Testar volumes representativos e limites de histórico/payload.
- Inspecionar consultas repetidas, gargalos e erros do navegador/Supabase.
- Documentar backup, restore, rollback de aplicação e estratégia de reversão de migrations.
- Definir checklist de implantação e monitoramento inicial.

Critérios de aceite:
- Metas de desempenho definidas antes de testes de carga e comparadas com resultados medidos.
- Backups e restaurações comprovados em ambiente isolado.
- Procedimento de rollback documentado e revisado.
- Nenhuma promoção para produção sem aprovação dos gates anteriores.

## 4. Sequência de execução

1. **5.1 Automação:** primeiro executar e estabilizar a suíte unitária e o GitHub Actions.
2. **5.2 Concorrência:** usar a automação para concluir os cenários de conflito que ficaram pendentes na homologação do PR #10.
3. **5.3 Supabase:** auditar privilégios, RLS, Auth e baseline de migrations.
4. **5.4 Acessibilidade:** corrigir e testar navegação, modais, mensagens e breakpoints.
5. **5.5 Operação:** desempenho, backup/restore, rollback e checklist de release.

A ordem pode ser ajustada apenas quando uma dependência técnica exigir; qualquer mudança deve ser registrada neste documento.

### Registro da primeira rodada — frente 5.1 (2026-12-27)

- Pipeline criada em `.github/workflows/quality.yml`, executada em push nas branches `main` e `integration/**`, em pull requests e sob acionamento manual.
- O job usa Node.js 22 e executa `npm test`.
- A suíte existente passou inicialmente com 12/12 testes.
- A revisão estática do núcleo de sincronização identificou e corrigiu dois casos: tratamento de chaves especiais em mapas e detecção de IDs divergentes duplicados dentro do snapshot remoto.
- A suíte passou a conter 15 testes de sincronização.
- Foi adicionado `tests/app-static.test.cjs` para compilar sintaticamente os scripts inline de `public/index.html` e verificar que `sync-core.js` é carregado antes do bootstrap.
- Uma primeira execução desse teste falhou devido à expressão regular do próprio teste; a expressão foi corrigida e a execução subsequente passou com **18/18 testes, 0 falhas**.
- Execução aprovada: https://github.com/paulodiaasjr-prog/Estudo/actions/runs/52097872652.
- O CI usa somente código e dados locais de teste; nenhum segredo ou acesso ao Supabase é necessário nesta frente.
- A execução local neste ambiente não foi possível devido à ausência de acesso de rede direto ao GitHub; a execução autoritativa foi realizada no runner do GitHub Actions.

## 5. Registro de execução

| Frente | Estado atual (PR #27 draft @ `68e0c9d`) | Evidência principal |
|---|---|---|
| 5.1 Automação | **Concluída e ativa** | 4 workflows CI descartáveis verdes (`52589266528`, `52589266354`, `52589266385`, `52589266433`), `239/239` Node (`0` falhas/skips). |
| 5.2 Concorrência | **Homologada em stack descartável; aguarda smoke em preview hospedado** | `25/25` Playwright Pré-S2 + `26/26` Playwright S1+S2c+Enforcement (Run `52589266385`), cobrindo `A-02`..`A-18` e `R-01`..`R-13` integrados a P7/P9. |
| 5.3 Supabase | **Homologada em stack descartável; bloqueada no hospedado (B1–B5)** | S1 (`A-04`, `A-09`, `A-16`, estratégia `A-22`) + S2/S2b/S2c (snapshot MVCC, geração durável, enforcement Fase B, 16 cenários negativos) — Runs `52589266528`, `52589266433`; pendentes pré-check de catálogo real, 1º backup privado + prova Nível 3, aplicação autorizada e verificação Auth/SMTP hospedado (`A-23`). |
| 5.4 Acessibilidade | **Parcial / Pendente** | P1–P9 validado em 6 viewports/2 temas (`52589266354`), `A-08`/`A-13` parciais; pendentes `focus-trap`, `role="dialog"` em `helpModal`/`redoModal`, teste real de `#btnSignOut` mobile e auditoria WCAG 2.2 AA (`A-26`). |
| 5.5 Operação | **Prontidão de backup/restore/rollback homologada em descartável; desempenho (`A-25`) pendente** | Manual operacional (`MANUAL-BACKUP-RESTORE-S2.md`), plano de liberação em duas fases e matriz consolidada dos 43 achados em `ETAPA-5-MATRIZ-CONSOLIDADA-LIBERACAO.md`; pendentes benchmarks de carga (`A-25`) e comprovação operacional real das metas RPO/RTO. |

## 6. Gate de liberação

A Etapa 5 só será considerada concluída quando todas as frentes tiverem evidências registradas, falhas críticas estiverem corrigidas ou formalmente bloquearem a liberação, e o responsável pelo projeto aprovar a promoção. O detalhamento dos **43 achados**, dos bloqueadores reais (`B1`–`B5`), do conjunto mínimo pré-público (`M1`–`M3`), dos itens postergáveis com aceite expresso e da sequência de liberação em duas fases encontra-se em `ETAPA-5-MATRIZ-CONSOLIDADA-LIBERACAO.md`.

A conclusão desta etapa não autoriza, por si só, merge do PR #10 ou PR #27, alteração da branch `main` ou implantação em produção.

### Segunda rodada — suite E2E preparada (2026-12-27)

- Dependência de teste fixada em `@playwright/test@1.66.1`; runtime de teste permanece separado do frontend estático.
- `playwright.config.cjs` configura Chromium headless, um worker, execução serial, trace e screenshot em falha.
- `tests/e2e/sync-conflict.spec.cjs` contém dois cenários: “Manter esta versão” e “Manter versão da nuvem”, usando dois BrowserContexts independentes e alternância offline real por `BrowserContext.setOffline()`.
- Os cenários alteram somente o preset SRS da conta exclusiva de QA e tentam restaurar o valor inicial ao final.
- A URL de destino é validada: exige HTTPS em domínio `workers.dev` e rejeita o host de produção `estudo.*`.
- O job `sync-e2e-conflict` do GitHub Actions só é ativado quando a variável `ESTUDO_E2E_ENABLED=true`; ele exige URL de preview, dois segredos de credenciais e autorização explícita de escrita.
- A execução base mais recente, no commit `a48acdcfe1ecf42554fcf75fc2ee4737bb6b746c`, passou com **19/19 testes estáticos/unitários**; o job E2E foi **skipped** por ainda não haver configuração protegida de execução.
- Execução CI: https://github.com/paulodiaasjr-prog/Estudo/actions/runs/52098338792.
- Prévia Cloudflare emitida para o commit `ed04f13`: https://a6830d1e-estudo.paulo-diaas-jr.workers.dev. O código de aplicação do módulo de sincronização já está incluído nessa prévia; os commits posteriores desta rodada acrescentaram principalmente infraestrutura e testes.

#### Habilitação controlada do E2E

No repositório GitHub, em **Settings → Secrets and variables → Actions**, configurar:

**Variables**
- `ESTUDO_E2E_ENABLED=true`
- `ESTUDO_E2E_URL=https://<preview-workers-dev>`
- `ESTUDO_E2E_ALLOW_WRITES=true`

**Secrets**
- `ESTUDO_E2E_EMAIL`: usuário de uma conta exclusiva para automação.
- `ESTUDO_E2E_PASSWORD`: senha dessa conta, cadastrada diretamente como segredo; não compartilhar no chat.

A conta deve ser reservada aos testes automatizados. O teste altera o preset de revisão e cria snapshots históricos, ainda que restaure o preset inicial no final. Não utilizar contas de estudantes reais nem o domínio de produção.

**Estado:** 5.1 tem pipeline base aprovada; 5.2 tem os cenários Playwright preparados e aguarda a configuração dos segredos/variáveis para execução real. A suite E2E não deve ser declarada aprovada antes do job concluir sem skips.

#### Ajuste de compatibilidade do GitHub Actions (2026-12-27)

- A captura de uma execução intermediária mostrou o aviso de descontinuação do runtime Node.js 20 nas actions v4.
- Atualizados os passos para `actions/checkout@v7`, `actions/setup-node@v7` e `actions/upload-artifact@v7`, releases oficiais verificadas com runtime Node.js 24.
- A execução seguinte passou com **19/19 testes e zero falhas**; os logs não apresentaram o aviso “Node.js 20 actions are deprecated”.
- Execução verificada: https://github.com/paulodiaasjr-prog/Estudo/actions/runs/52098915623.
- O job E2E continuou skipped, corretamente, pois a configuração protegida da conta de automação ainda não foi fornecida.

#### Preparação para a primeira execução E2E

O responsável pelo projeto informou que concluiu o cadastro das Repository Variables e Repository Secrets requeridos. A primeira execução subsequente do workflow será usada para validar os nomes e a presença das configurações sem exibir valores sensíveis; somente após a etapa de validação do job o Playwright poderá abrir o preview e executar escritas na conta dedicada de QA.

