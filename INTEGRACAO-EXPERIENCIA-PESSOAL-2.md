# Candidato integrado — Experiência Pessoal 2.0 / S1-S2b (29/12/2026)

Decisão de Paulo: preparar integração pessoal primeiro, depois retomar a auditoria no chat 04. Não confundir integração com encerramento da auditoria, publicação ou autorização de escrita na hospedagem. PRs #23 e #26 permanecem draft, branches intactas.

## Proveniência
- Ancestral comum: 455bed178c519f71ca9523a9cad843f346587b72.
- Candidato estrutural S1/S2b: PR #23 @ 1325dc8a70b677a7effdc770cdcc79f935b21e34 (S2b validado descartável, revisão independente final ainda pendente).
- Candidato de produto P1–P9: PR #26 @ b97f020e2621226276027cc686499abcd6fd12bb. CI UX 52561309490 e CI nativo final 52561309478 concluídos com sucesso. 
- Integração em `feature/experiencia-pessoal-2-integrada`: árvore baseada em S2b; união a três vias dos três arquivos modificados por ambas as frentes (HTML, native-auth e workflow nativo), sem conflito textual; artefatos não sobrepostos preservados. Nenhum SQL de migrations modificado. Candidatos SQL mantidos em QA.
- Rigor de teste: branch fora de `integration/**` para não acionar o workflow de QA hospedada com escrita. Adicionar apenas esta branch aos quatro workflows descartáveis/fixture. Sem acesso a contas reais, sem backup real, sem reset/migration remoto, sem main.

## Evidência local
- 227/227 Node após união, 0 falhas/skips. Após adição de dois casos P9/S2b: 229/229, 0 fail, 0 skipped, 0 cancelled.
- Casos adicionais: digest distingue remoção da trilha P9 e banca P7; cache limpo e pendente com sessão mista preservado diante de geração de recuperação diferente e revisão remota igual/maior, sem push/merge automático.
- QA nativa estendida: identidade C descartável, P7/P9, sessão mista persistida, segundo contexto, snapshots privados e restauração da versão preservando banca, trilha, nota e resposta. Execução no ambiente nativo CI ainda pendente na preparação.
- CI obrigatório: UX P1–P9 nos seis viewports/temas, Supabase SQL descartável, Auth/RPC nativo e 25 E2E, backup/restore Pré-S1 e Pós-S1+S2. A execução verde anterior não certifica este candidato.

## Condições de liberação e rollback
A geração de recuperação S2 protege colisões de revisão no servidor quando o candidato SQL está implantado; fallback pré-S2 protege revisão menor ou igual divergente, mas não todas as colisões de revisão maior. Clientes anteriores descartam campos opcionais como modeTransitions e podem descartar banca em snapshots. Não existe bloqueio remoto de clientes antigos comprovado: atualização uniforme exige controle de abas/dispositivos, sincronização e verificação de caches pendentes antes da troca, estratégia de compatibilidade/enforcement e rollback que preserve o novo esquema de registros. Não usar a conta pessoal nem reverter a cliente antiga após gravar tais campos. Preview não isola o banco hospedado.
- Retomar auditoria independente #23, incluindo R-08/R-12/R-13, e revisar contrato de recuperação, precedência e segurança SQL; não declarar 5.3 encerrada.
- Antes de QA hospedada: autorização expressa específica para conta exclusiva e inspeção somente leitura da configuração/contrato, preview exato, credenciais protegidas, execução serial. Antes de promoção: backup real e prova de restore em ambiente privado autorizados, estratégia de atualização/rollback homologada, aprovação específica de Paulo. Sem testes com usuário pessoal.
- Rollback deste candidato isolado: abandonar o preview/branch sem tocar em main ou no banco. Rollback real futuro requer plano compatível e prova de preservação da trilha.
