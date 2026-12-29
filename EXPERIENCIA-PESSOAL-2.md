# Experiência Pessoal 2.0 — P1

29/12/2026 — [Issue #25](https://github.com/paulodiaasjr-prog/Estudo/issues/25) acompanha cronograma, gates e escopo. P1 somente visual, baseado no parecer independente [PR #21](https://github.com/paulodiaasjr-prog/Estudo/pull/21#issuecomment-8170009404), baseline QA `455bed178c519f71ca9523a9cad843f346587b72`. Não incorpora SQLs S1/S2 pendentes, nem declara a base homologada em ambiente hospedado. Não autoriza uso real antes de compatibilidade, regressão e autorização específica.

## Intervenção
- Patch `public/index.html` do PR #16 reaplicado por correspondência exata de oito hunks, sem substituir arquivo pelo antigo. A aplicação sobre seu baseline original `a0b34e6` reproduziu byte a byte o HTML de `508f2ab`; todos os oito contextos ocorreram uma única vez na nova baseline. Blob inicial `34bda87b8bddbcb6177092e382fd5f7a5a23dc04`, candidato `5c17b5630f8a3cd34af2df684de1e765b28a90b6` (commit `65b74d72c09279271c69e3a5506c86932acbc347`).
- Reuso de CSS local #view-exam, estrutura e acessibilidade dos controles, progresso, termômetro segmentado, navegação e cabeçalho; sem mudar núcleo sync-core, schema, persistência, regras do exame, ambiente remoto, main ou produção. UX-010 não está nesta alteração.
- Fixture de PR #16 portada para candidato, dados sintéticos de 123 questões, interceptação de todas as requisições, viewport 320–1280 px em dois temas, interações e modo Prova (commit `3c4842b72542f77d5528d3c8db26088eb62373a2`).

## Evidência local
- `npm test` em cópia local dos 22 arquivos *.test.cjs e dependências de leitura recuperados da baseline e HTML candidato: **175/175 aprovados, 0 falhas, skips, cancelamentos e todo**, Node v24.24.0, 1,66 s. Git hash-object conferido; baseline exata e blob candidato conferidos também no GitHub.
- Tentativa fixture Playwright local: **não executada funcionalmente**, Chromium wrapper não encontrou `/usr/lib/chromium/chromium` (exit 127); não contar como aprovado. CI dedicado Node 22 + Chromium, sem secrets ou acesso externo de dados, deverá validar candidato.
- Testes de autenticação/rede/Supabase hospedados, WCAG integral, preview correspondência e uso real ainda pendentes.

## Próximo passo
CI isolado, revisão de diferenças e conferência do preview candidato sem login; só após gates de segurança, compatibilidade hospedada e aprovação específica, disponibilizar uso real. Caso falhe, corrigir exclusivamente na branch P1. Retornar à versão pessoal anterior se necessário antes de qualquer uso real; não realizar rollback do banco. P2–P9 na issue #25.