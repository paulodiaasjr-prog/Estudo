# Etapa 5 — reconciliação de auditoria e critérios de liberação

Base da intervenção: PR #12, branch `qa/etapa-5.3-supabase`, HEAD anterior `bfd6a7e2b842c77ebb252a6b2b99f4f25bd4eb88`. O relatório independente de 30 achados auditou o HEAD do PR #11 `5c819c133a42134f92ef7db67cf74f540788c9ed` e foi consultado integralmente quanto à lista e aos critérios de severidade. Esta matriz inicial é um inventário de reconciliação, não um parecer de encerramento. Em caso de divergência, prevalecem evidências do commit atual.

## Bloco: A-12, importação de backup

- Regressão reproduzível no HEAD anterior: `tests/backup-identity-guard.test.cjs` aceitava explicitamente o envelope incompleto `{"history":[],"activeExam":null}` para substituição; o caminho de carga preenchia os campos ausentes com valores iniciais. O merge alterava o objeto vivo progressivamente. A validação prévia não impedia falha intermediária nem falha de quota.
- Decisão: preparar candidato separado, validar envelope e estruturas relevantes, impedir chaves reservadas/IDs duplicados, rejeitar substituição incompleta e excesso de sessões ou de 8 MiB compactos; persistir primeiro um único item do cache pessoal, com revisão e pendência, antes de substituir estado em memória; reutilizar envio por RPC. A mensagem de UI distingue aplicação local de confirmação remota.
- Formato antigo sem os campos completos só pode entrar por mesclagem se os dados fornecidos forem estruturalmente válidos. O merge privilegia sessões/compromissos locais com IDs existentes, não reintroduz sessão aberta já concluída, rejeita caso inverso e preserva maior contador e timestamp de consultas. Não interpreta ausências como exclusões. A biblioteca compartilhada não entra no payload.
- Revisões concorrentes, identidade/generation, leitura remota pendente e gravação em andamento continuam protegidas. Substituição é também bloqueada se o estado/revisão mudou desde a confirmação ou se existe pendência local. Falha de gravação de cache não inicia RPC nem modifica memória.
- Evidência local: cópias obtidas do HEAD oficial, blob HTML anterior `787b0dc7376f25da234f2e4790f6061d76f98878` conferido por git hash-object. Baseline npm test 38/38; após a intervenção 46/46, zero falhas ou skipped. Casos adicionais executam funções de produção e handlers em VM: round-trip de backup completo com histórico, prova ativa e interrompida, SRS, calendário, tema, configurações, favoritos/revisão/consulta/arquivo; quota, revisão concorrente, payload inválido, sessão duplicada, overflow, limite UTF-8, titularidade e idempotência de dados.
- CI anterior [run 52122004577](https://github.com/paulodiaasjr-prog/Estudo/actions/runs/52122004577): 38/38; job E2E ignorado. Chromium local tentou iniciar com Playwright mas o binário da instalação não existe; nenhum cenário de navegador executado nesta rodada. Não confundir testes VM com E2E. Nenhum dado real ou operação remota.
- Limites: não há transação distribuída cache/Supabase; persistência remota depende de RPC, controle de revisão e retentativa. A-15 (diferença de representação jsonb) continua relevante; 8 MiB compactos não garantem aceite remoto ou quota. Não foi introduzido snapshot remoto antes de substituição — a confirmação orienta exportar o estado atual. Compatibilidade com backups históricos reais e validação integral de campos são pendentes. A-12 não será encerrado antes de E2E serial em preview/stack descartável do commit atualizado, falha de RPC após cache aplicado, retentativa, reabertura da conta e confirmação de isolamento. A-10, A-02 e A-14 permanecem abertos em escopos próprios.

## Inventário dos 30 achados

Legenda: **aberto** = não comprovadamente resolvido; **correção parcial/candidata** = intervenção conhecida, ainda com gate de evidência; **teste local** = evidência unitária/VM ou estática, requer homologação pertinente; **verificar** = reconciliação de código/evidência ainda não concluída. Nenhum desses rótulos equivale a autorização de release.

| Achado | Severidade | Estado inicial e próxima prova |
|---|---|---|
| A-01 SRS calendário | Crítica | Teste local de fila e lote; exercitar fluxo completo no navegador. |
| A-02 exclusões ressuscitadas | Crítica | Aberto: união 2-vias em sync-core ainda não distingue ausência/exclusão. Projetar base comum e fallback conservador, testar remoção versus atualização. |
| A-03 eventos Auth | Crítica | Aberto: processAuthSession reinicializa flags em re-hidratação quando cloudReady falso; reproduzir refresh e conflito/cache pendente. |
| A-04 grants diretos | Crítica | Candidata validada em PostgreSQL e Supabase descartáveis (PR #12); alteração hospedada não autorizada; backup/restauração e rollback antes de implantação. |
| A-05 cronômetro durante conflito | Alta | Aberto: timer ainda chama loadFromCloud se !cloudReady; verificar temporização e preservação de resposta. |
| A-06 finalização duplicada | Alta | Teste local de finalização manual concorrente; provar histórico e SRS no navegador. |
| A-07 carimbo SRS manual | Alta | Verificar ações dominada/revisar hoje e merge. |
| A-08 logout mobile | Alta | Teste estático; validar viewports reais e teclado. |
| A-09 EXECUTE/deriva schema | Alta | Reconciliação e baseline comprovadas anteriormente na stack descartável; verificar grants do ambiente alvo antes da liberação. |
| A-10 XSS de backup | Alta | Escape/validação de respostas e rejeição de entradas de backup, teste local; revisar outros sinks, CSP, E2E malicioso inerte. |
| A-11 biblioteca no logout | Alta | Aberto: cache global ainda definido; escopo de identidade/quota e limpeza. |
| A-12 backup merge | Alta | Correção candidata/testes locais deste bloco; E2E e retentativa pendentes. |
| A-13 atalhos atrás de modais | Alta | Teste local; testar interação/foco real. |
| A-14 restauração concorrente | Alta | Aberto: guardar identidade/revisão e alteração local durante confirmação/consulta. |
| A-15 medição jsonb | Média | Aberto: alinhar limites servidor/cliente e comportamento de rejeição. |
| A-16 retenção snapshots | Média | Verificar desempate e preservação de pares; evidência de retenção anterior não prova empate. |
| A-17 exclusão por origem | Média | Verificar normalização e exclusão controlada em fixture descartável. |
| A-18 canonicalização/IDs | Média | Verificar falsos conflitos e legado sem IDs; teste de compatibilidade. |
| A-19 título/preferência | Média | Verificar reset de modal e primeira sincronização de preferências. |
| A-20 feedback recuperação | Média | Teste estático; recuperação hospedada permanece incompleta (tracking SMTP). |
| A-21 dependência/CSP/cache | Média | Verificar fixação, SRI, política e cabeçalhos em preview. |
| A-22 baseline/SELECT biblioteca | Média | Baseline comprovada anteriormente; verificar exposição e necessidade de leitura direta. |
| A-23 Auth hardening | Média | Ajustes de URL, senha mínima e SMTP autorizados documentados em PR #12; tracking, proteção senhas vazadas, confirmação e recuperação real pendentes. |
| A-24 cobertura | Média | 46/46 testes locais; E2E atual não executado, cobertura por comportamento ainda desigual. |
| A-25 volume/performance | Média | Aberto: avaliar crescimento realista e cotas, sem dados de aluno. |
| A-26 acessibilidade | Média | Aberto: foco, semântica, teclado, regiões vivas, contraste. |
| A-27 confirmação wipe | Baixa | Teste estático do contrato de preferências; validar feedback e segurança de operação. |
| A-28 datas/modal | Baixa | Teste local/estático; validar interface e falha de resolução. |
| A-29 documentação | Baixa | Esta matriz inicia atualização; publicar novo estado após confirmação dos gates. |
| A-30 monólito | Baixa | Não refatorar indiscriminadamente; separar módulos por risco e contratos testados. |

## Próxima prioridade

A-02/A-03 (risco crítico de perda de dados), A-05/A-14 (corridas relacionadas). Validar a solução em dois contextos reais com QA exclusivo, testes seriais e código correspondente. A-04 bloqueia uso ampliado até aprovação específica do responsável, plano de backup recuperável e implantação controlada. Não alterar main, mesclar, publicar produção, executar migrations remotas ou assumir custos.

## Complemento: homologação A-12 e intervenção A-02/A-03/A-05

- HEAD `e38a732`: 4/5 Playwright no [run 52138550097](https://github.com/paulodiaasjr-prog/Estudo/actions/runs/52138550097); falha "Falha de quota alterou revisão". A espera por texto genérico aceitava o toast anterior antes de concluir a segunda leitura assíncrona; o mock de quota era restaurado cedo demais. Corrigida a asserção para esperar a mensagem específica do erro de quota, sem alteração do código de produção. HEAD `defbac0`: [run nativo 52139356197](https://github.com/paulodiaasjr-prog/Estudo/actions/runs/52139356197) PASS, 46/46 Node e 5/5 Playwright; Auth/PostgREST real, recuperação local, isolamento, grants, backup incompleto, quota, gravação rejeitada, cache pendente, retentativa por reload, round-trip completo. Revisões QA 16/17/18; conta recomposta na revisão 19. Ambientes descartáveis, nenhum dado real. A-12 aprovado nesse escopo local; permanece pendente preview correspondente e limitações de backup legado/snapshot antes de substituição.
- A-02: união 2-vias reproduzia exclusão ressuscitada de compromisso e favorito. Substituída a decisão automática do app por comparação de três vias (base comum, dispositivo, nuvem). Ausência na base = inclusão; ausência em uma versão e presença inalterada na outra = exclusão; exclusão versus edição ou duas edições distintas do mesmo elemento = escolha explícita. A revisão SRS simultânea divergente não usa mais o relógio do dispositivo para descartar registros. As sessões ativa/interrompida/concluída são uma entidade por ID; concluir vs excluir não pode ser tratado como duas alterações independentes. Preferências de SRS são comparadas por campo. IDs ausentes/duplicados, estrutura incompatível e excesso de sessões impedem mesclagem automática. A RPC existente continua preservando as duas versões e validando revisão.
- Base comum conservada **em memória**, desligada das referências mutáveis, vinculada à identidade e à revisão efetivamente confirmada (consulta, resposta de gravação, resolução ou restauração; cache existente só quando confirmado e sem conflito). O envio normal copia o payload antes do await e confere revisão retornada. Não duplicar o estado em localStorage: custo de quota já é um risco. Quando a base não é verificável — inclusive reabertura da aba com cache pendente e revisão remota diferente — a escolha manual é obrigatória. Esta é uma decisão conservadora provisória, não uma garantia de mesclagem automática após reinício; investigar base persistida privada e compacta/IndexedDB com prova de quota, identidade e limpeza. A-04 ainda bloqueia confiança em bases revisionadas no serviço hospedado enquanto houver bypass de grants.
- A-03, escopo parcial: eventos de manutenção da identidade já hidratada não reinicializam o estado offline/conflitante nem invalidam a geração de consulta quando não há transição Auth enfileirada. Transições de identidade/recovery seguem o fluxo existente. Testes VM confirmam manutenção de revisão, cache pendente e conflito. Ainda é necessária homologação de eventos Auth reais durante queda de rede e troca/expiração de sessão.
- A-05, escopo parcial: cronômetro pausa durante conflito, não provoca nova leitura remota a cada checkpoint; retoma sem acumular o tempo de espera. Teste VM com relógio controlado. Corridas amplas de restauração (A-14) e carregamento concorrente ainda precisam de intervenção própria.
- Evidências locais: cópia correspondente aos blobs oficiais em HEAD `e38a732`; 46/46 baseline, 62/62 depois (0 falhas, 0 ignorados), incluindo bloqueio sem base, remoção vs edição, remoção dupla, IDs, ciclo de vida de sessão, base isolada e imutável, Auth e timer. O cenário Playwright novo verifica remoção offline enquanto outro dispositivo inclui compromisso independente, com dados sintéticos, exclusivamente na stack descartável e recomposição da conta. Antes de considerar A-02 encerrado, observar execução CI desse cenário e repetir em preview atualizado; verificar comportamento do fallback sem base após reload e armazenamento durável da base em bloco posterior. Nenhuma alteração de banco remoto ou produção.
