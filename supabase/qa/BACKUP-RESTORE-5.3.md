# Backup e recuperação — Etapa 5.3

Estado: especificação preliminar; não homologado. Inventário de 27/12/2026, HEAD inspecionado `eb5e339fd0ef5da8f432760b23e07a62c6cf4988`, PR #12 draft. Consultas remotas exclusivamente a catálogo e contagens agregadas de Storage; nenhum registro individual exportado.

## Inventário observado

| Tabela pública | Bytes físicos | RLS |
|---|---:|---|
| estudo_admins | 24576 | ativa |
| estudo_bank_questions | 892928 | ativa |
| estudo_student_state_versions | 1400832 | ativa |
| estudo_student_states | 573440 | ativa |

17 colunas públicas; oito RPCs conforme schema consolidado e auditoria PR. Storage: zero buckets e zero objetos. Histórico remoto: 20261227010545 (gateway), 20261227010549 (histórico), 20261227100336 (integridade). UUIDs Auth são referências de estados, administradores e snapshots com exclusão em cascata. Preservar IDs, JSONB, revisões, timestamps, constraints, RLS, grants e funções. Não confundir retenção funcional de snapshots (30 dias/60 versões) com retenção de backup.

## Arquitetura candidata

Custo adicional zero sujeito a cotas. Exportação lógica consistente do PostgreSQL, incluindo dados Auth necessários e dados públicos no mesmo snapshot transacional; verificar compatibilidade de versões e procedimento oficial Supabase antes de implementar. Não restaurar schemas gerenciados indiscriminadamente. Inventariar configurações externas (Auth, SMTP, Worker, chaves) sem copiar segredos ao Git. Definir tratamento explícito de sessões, refresh tokens, MFA e tokens temporários; não reativar sessões antigas inadvertidamente. Storage futuro exige cópia de objetos separada.

Criptografar antes de transferência com age e chave pública; chave privada mantida offline e cópia de recuperação independente. SHA-256 do ciphertext e manifesto sem dados pessoais, verificação autenticada do conteúdo e teste de descriptografia. Destinos candidatos: Drive privado dedicado e cópia local protegida. Não armazenar dumps em GitHub, artifacts ou logs. Preferir execução local controlada inicialmente; automação remota apenas após revisão de credenciais e cotas. RPO alvo 24h, RTO alvo 4h; retenção candidata 7 diários, 4 semanais, 3 mensais, pré-migration 30 dias, sujeita a política de privacidade e validação. Falhas não devem apagar último backup válido.

## Gates de implementação e homologação

1. Confirmar documentação oficial e versões CLI/Postgres; definir escopo de Auth e estratégia consistente de exportação/restauração. Conferir três arquivos de migration e dependências.
2. Implementar scripts em QA, bloqueando destinos remotos no restore de teste; credenciais nunca em argumentos registrados, logs ou repositório. Usar somente dados sintéticos e stack descartável.
3. Testar exportação, criptografia, corrupção, restauração, comparação de dados e catálogo, login, isolamento A/B, privilégios admin, biblioteca, snapshots, RPCs, falha parcial e recuperação cronometrada. Testar dispositivos com revisões superiores às restauradas e fila offline; impedir perda silenciosa. Se necessário, desenhar mecanismo de geração de recuperação antes de liberar.
4. Validar destino privado, chave de recuperação, retenção, cotas, alertas e procedimento de restauração. Nenhum backup real antes de autorização específica. Nenhuma restauração remota, migration, merge ou publicação sem autorização específica.
5. Gate 5.3 permanece aberto até evidência de backup restaurável, recuperação SMTP hospedada e demais condições de PRE-IMPLANTACAO-5.3.md. Rollback específico da RPC não equivale a restauração integral.

## Limitações e estado pós-Bloco S2 (ambiente descartável)

- **Homologado em ambiente descartável (dados sintéticos):** scripts auditáveis em `supabase/qa/backup/` (`backup-export.sh`, `backup-verify.sh`, `backup-restore-disposable.sh`, `parse-db-url.cjs`, `test-backup-scripts.sh`, `run-backup-restore-e2e.cjs`), workflow `.github/workflows/supabase-backup-restore-qa.yml`, proteção de cliente contra rollback do servidor (`public/index.html` + `tests/server-rollback-recovery.test.cjs`) e manual operacional `supabase/qa/backup/MANUAL-BACKUP-RESTORE-S2.md`.
- **Evidências CI sobre SHA `0fe816e03273078d90461f779f6a1d3570da9268`:**
  - `ESTUDO — Backup e Restauração QA (S2)` (Run `52503531773`, Job `162431195299`, `success`, `3m48s`): exportação transacional única (`auth.users`, `auth.identities`, `auth.mfa_factors`, `public.estudo_*`; exclusão de `auth.sessions`/`auth.refresh_tokens`), criptografia `age`, manifesto externo sem PII, 10 testes negativos (corrupção de 1 byte, manifesto adulterado, chave errada, falha de exportação, interrupção SIGTERM preservando backup válido e trava tripla de destino), restauração em segunda instância limpa (`privileges.sql` + `schema.sql` + `data.sql`), verificação exata de digests/catálogo/RLS/8 RPCs/ACLs S1, login real pós-restore, diferenciação de tokens (`refresh_token` HTTP `400`, `/auth/v1/user` HTTP `403`, JWT de segredo distinto HTTP `401`, JWT pré-restore com mesmo segredo em PostgREST stateless HTTP `200`), Playwright real para cache limpo `rev 5 > rev 3` e cache pendente offline `rev 6 > rev 4` convergindo sem perda silenciosa; tempo integral descartável medido de `51.867 ms` (`51,9 s` — métrica sintética descartável, não SLA hospedado).
  - `ESTUDO — Supabase descartável` (Run `52503565758`, `success`) e `ESTUDO — Supabase nativo QA` (Run `52503569067`, `success`, `179/179` Node + `25/25` Playwright seriais).
- **Evidências CI Bloco S2b (revisão complementar de segurança e consistência — SHA de código `d5bd83eae2abab90e239d6facf5588d1018dd3a0`):**
  - **Fail-closed URI/libpq:** eliminada perda de exit code em `eval "$(node ...)"`, sanitização total de `PG*` (incluindo `PGHOSTADDR`) e bloqueio de redirecionamentos na URI (`host`, `hostaddr`, `service`, `passfile`, `ssl*`, `options`), trava de sentinela/destino vazio também **dentro** da transação de restauração e 14 testes negativos incluindo stubs `psql`/`pg_dump` comprovando **0 chamadas ao banco** em entradas inválidas/contaminadas.
  - **Snapshot MVCC compartilhado:** `backup-export.sh` usa sessão coordenadora `REPEATABLE READ READ ONLY` + `pg_export_snapshot()` + `pg_dump --snapshot=` cobrindo `schema.sql`, `data.sql`, `restore-checks.json` e `catalog-checks.json` no mesmo instante lógico (`format_version: 2`, `snapshot_mode: shared-repeatable-read`), validado sob **6 escritas concorrentes reais** durante o export (`PASS [s2-concurrent-write]`).
  - **Proteção contra colisão de revisões pós-restore (`rev ==` e `rev >`):** candidato aditivo `supabase/qa/candidate-recovery-generation.sql` (`public.estudo_recovery_state`, `save_estudo_state_v2`, `resolve_estudo_sync_conflict_v3`, + rollback `rollback-recovery-generation.sql`) rotacionado em toda restauração (`G1 -> G2`), combinado a defesa em profundidade no cliente via `syncedSnapshotDigest` para servidores pré-S2 e correção de `restoreStudentVersion()`.
  - **Higiene e integridade pós-restore:** staging preferencial em `/dev/shm`, nomes com sufixo aleatório + promoção atômica via `flock`/`mv -n`, verificação explícita de FKs órfãs após `session_replication_role = replica`, digests expandidos de `auth.users`/`auth.identities`/`auth.mfa_factors` e comparação completa de `pg_policies` (`qual`/`with_check`/`roles`/`cmd`), `proowner` e ACLs.
  - **Workflows aprovados sobre `d5bd83eae2abab90e239d6facf5588d1018dd3a0`:**
    - `ESTUDO — Backup e Restauração QA (S2)` (Run `52512511828`, **`success`**): Job Pré-S1 (`162461541731`, `3m18s`, `44,6 s` de recuperação descartável, fallback gracioso + colisão `syncedDigest`) e Job Pós-S1+S2 (`162461542062`, `3m56s`, `49,4 s` de recuperação descartável, `415 ms` SQL+FKs+checks, 6 escritas concorrentes, 14 testes negativos/stubs, rotação `G1 -> G2`, rejeição atômica em aba aberta e colisões Playwright `rev 5 == rev 5`, `rev 6 > rev 5` e cache pendente offline `rev 6 == rev 6`).
    - `ESTUDO — Supabase descartável` (Run `52512536258`, Job `162461634715`, **`success`** — inclui candidato S2 + asserções + reversão limpa).
    - `ESTUDO — Supabase nativo QA` (Run `52512540259`, Job `162461659692`, **`success`**, `3m57s` — `187/187` Node + `25/25` Playwright seriais).
- **Pendente fora do escopo descartável:** revisão independente do ChatGPT sobre o Bloco S2b no PR #23, execução do 1º backup real criptografado por Paulo em ambiente privado, validação do destino externo (Drive privado + chave offline), pré-check do catálogo remoto e autorização expressa de Paulo antes de qualquer migração ou implantação remota do Bloco S1. **RPO (`24 h`) e RTO (`≤ 4 h`) permanecem metas até comprovação operacional no ambiente real.**

