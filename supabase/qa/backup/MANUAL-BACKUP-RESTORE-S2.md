# Manual Operacional — Backup Criptografado e Recuperação do ESTUDO (Blocos S2 / S2b)

> **Status de governança:** Procedimento homologado em ambiente descartável com dados sintéticos (tanto no esquema **Pré-S1** quanto no esquema **Pós-S1+S2**). **RPO (`24 h`) e RTO (`≤ 4 h`) são metas operacionais**, não SLA hospedado comprovado. Nenhum backup real deve ser executado ou restaurado no projeto hospedado (`qsusiipczbtpgyzzlegl`) sem revisão independente e decisão expressa de Paulo Dias.

---

## 1. Compatibilidade verificada (PostgreSQL, Supabase CLI, Auth e esquemas)

Consultada a documentação oficial do Supabase (*Backup and Restore using the CLI*, nov/2026; *Restore a Platform Project to Self-Hosted*, dez/2026):

| Componente | Versão / Requisito | Observação operacional |
|---|---|---|
| **PostgreSQL servidor & cliente** | **PostgreSQL 17** (`pg_dump` 17 / `psql` 17) | O cliente `pg_dump`/`psql` deve acompanhar a versão principal (`17`) para evitar erros de parâmetros como `transaction_timeout` ou incompatibilidades de DDL. |
| **Supabase CLI** | `2.79.0+` | Usado no ambiente local/descartável; no plano Free sem IPv4 dedicado, utilizar a **Session Pooler connection string** (porta `5432`, host `*.pooler.supabase.com`) ou conexão direta se houver IPv6. |
| **Consistência transacional** | **Snapshot MVCC compartilhado (`pg_export_snapshot()` + `pg_dump --snapshot=`)** | `schema.sql`, `data.sql`, `restore-checks.json` e `catalog-checks.json` são capturados do **mesmo snapshot `REPEATABLE READ READ ONLY`** — garantindo coerência entre DDL, dados `auth.*`/`public.*` e digests mesmo com escritas concorrentes durante o backup. |
| **Criptografia e temporários** | **`age` (`age-v1`)** + staging em **`/dev/shm`** (RAM tmpfs quando disponível) | Exige apenas a **chave pública (`age1...`)** para gerar backups — a **chave privada** fica 100% offline. Arquivos temporários descriptografados usam preferencialmente `/dev/shm` (`umask 077`, limpeza garantida via `trap`). |
| **Compatibilidade Pré-S1 e Pós-S1+S2** | **Ambos validados em CI descartável** | **Pré-S1 (baseline atual hospedado):** `estudo_admins`, `estudo_bank_questions`, `estudo_student_states`, `estudo_student_state_versions` + 8 RPCs originais.<br>**Pós-S1+S2 (candidatos):** inclui também hardening S1 e `public.estudo_recovery_state` + `save_estudo_state_v2` + `resolve_estudo_sync_conflict_v3`. |
| **Escopo do schema `auth`** | **Incluídos:** `auth.users`, `auth.identities` (e `auth.mfa_factors` se existir) no mesmo snapshot dos dados `public`.<br>**Excluídos intencionalmente:** `auth.sessions`, `auth.refresh_tokens`, `auth.mfa_challenges`, `auth.one_time_tokens`, `auth.flow_state`. | Nunca restaurar DDL dos schemas gerenciados (`auth`, `storage`, `vault`, `cron`) — eles pertencem à própria plataforma Supabase. |
| **Higiene de conexão (`libpq`)** | **Validação fail-closed + sanitização total de `PG*`** | Os scripts removem todas as variáveis `PG*` herdadas do ambiente (incluindo `PGHOSTADDR`, `PGSERVICE`, `PGPASSFILE`) e bloqueiam parâmetros de redirecionamento na URI (`?hostaddr=`, `?host=`, `?service=`, `?passfile=`) antes de qualquer chamada a `psql` ou `pg_dump`. |
| **Configurações externas (fora do SQL)** | Inventário privado obrigatório (sem segredos no Git): | Política de senha (`>= 12`), proteção de senhas comprometidas, Site URL / Redirect URLs, provedores Auth, SMTP, variáveis do Cloudflare Worker, chaves API / JWT secret e eventual futuro Storage (atualmente `0` buckets). |

---

## 2. Os 3 níveis de verificação (NÃO confundir)

| Nível | Comando / mecanismo | O que efetivamente comprova | O que **NÃO** comprova |
|---|---|---|---|
| **Nível 1 — Integridade do ciphertext** | `bash supabase/qa/backup/backup-verify.sh <arquivo.tar.gz.age>` | Que o arquivo criptografado não foi corrompido (SHA-256 exato), o manifesto JSON não foi adulterado, não contém PII e segue `format_version: 2` (`shared-repeatable-read`). | **Não comprova** que a chave privada descriptografa o pacote, nem que o SQL interno é válido ou restaurável. |
| **Nível 2 — Verificação de descriptografia** | `bash supabase/qa/backup/backup-verify.sh <arquivo.tar.gz.age> --identity <chave.key>` | Tudo do Nível 1 **mais** que a chave privada `age` descriptografa o arquivo, o `.tar.gz` descompacta sem erro, contém os 5 arquivos esperados (`privileges.sql`, `schema.sql`, `data.sql`, `restore-checks.json`, `catalog-checks.json`) e não contém tabelas proibidas de sessão/token. | **Não comprova** que o PostgreSQL 17 aceita o DDL/COPY sem erro, nem que FKs, políticas RLS, ACLs e login real funcionam após restauração. |
| **Nível 3 — Recuperação efetiva (prova de restauração)** | `bash supabase/qa/backup/backup-restore-disposable.sh <arquivo.tar.gz.age>` + verificação funcional | Tudo dos Níveis 1 e 2 **mais** aplicação real em instância limpa do PostgreSQL 17/Supabase, verificação explícita de FKs após `session_replication_role = replica`, conferência exata de digests (Auth/MFA/dados), políticas RLS completas (`qual`/`with_check`/`roles`/`cmd`), ACLs, rotação de `recovery_generation` (em Pós-S2) e login real. | **É o único nível que comprova efetivamente um backup restaurável.** |

---

## 3. Política de invalidação de sessões e proteção contra colisão de revisões

1. **Refresh tokens (`auth.refresh_tokens` / `auth.sessions`) — revogados imediatamente:**
   - Não entram no backup e são limpos defensivamente na transação de restauração (`DELETE FROM auth.refresh_tokens; DELETE FROM auth.sessions;`). Renovações (`grant_type=refresh_token`) e `GET /auth/v1/user` falham imediatamente.
2. **JWTs de acesso (`access_token`) já emitidos — dependem do `JWT_SECRET`:**
   - **Restauração em novo projeto Supabase (recomendada) ou com rotação de `JWT_SECRET`:** todos os `access_token` antigos recebem **HTTP 401** imediato no PostgREST e no Auth.
   - **Restauração *in-place* mantendo o mesmo `JWT_SECRET`:** como o PostgREST valida a assinatura JWT de forma *stateless*, um `access_token` pré-desastre pode permanecer aceito até expirar (`exp`, tipicamente ≤ 1 h). Em suspeita de comprometimento, **use novo projeto ou rotacione o `JWT_SECRET`**.
3. **Proteção contra colisão de revisões pós-restauração (`RPO > 0` com 1 ou mais dispositivos):**
   - **Em esquema Pós-S2 (com `public.estudo_recovery_state`):** toda restauração **obrigatoriamente rotaciona `recovery_generation`** (`UPDATE public.estudo_recovery_state SET recovery_generation = gen_random_uuid(), restored_at = now() WHERE id = 1`). Com isso, mesmo se outro dispositivo avançar o servidor restaurado de volta para a mesma revisão (`rev 5 == rev 5`) ou para revisão superior (`rev 6 > rev 5`), tanto o cliente (`loadFromCloud`) quanto o PostgreSQL (`save_estudo_state_v2` / `resolve_estudo_sync_conflict_v3`) detectam `G1 ≠ G2`, bloqueiam sobrescrita e auto-merge, preservam o progresso local e exigem escolha explícita (arquivando ambas as versões no histórico).
   - **Em esquema Pré-S2 (baseline atual sem `estudo_recovery_state`):** o cliente mantém proteção nativa contra revisões regressivas (`local > remote`) e defesa em profundidade via `syncedDigest` para colisões de mesma revisão (`local == remote` com conteúdo divergente); contudo, para colisões onde outro dispositivo ultrapassa a revisão local (`remote > local`), a proteção completa exige o candidato S2 (`estudo_recovery_state`).

---

## 4. Preparação única (ambiente privado de Paulo)

1. **Instale as ferramentas (custo zero):** `postgresql-client-17` (`pg_dump`/`psql` 17), `age`, `flock` (`util-linux`), `node` (v22+) e `bash`.
2. **Gere o par de chaves `age` offline (uma única vez):**
   ```bash
   umask 077
   mkdir -p ~/.estudo-backup-keys
   age-keygen -o ~/.estudo-backup-keys/estudo-backup.key
   ```
   - Salve a linha `public key: age1...` em `~/.estudo-backup-keys/estudo-backup.pub`.
   - **Guarde `estudo-backup.key` exclusivamente offline** (cofre criptografado + cópia física/offline separada). **Jamais** envie para GitHub, CI, logs ou e-mail.
3. **Prepare uma pasta privada local** (`~/estudo-backups-privados`, `chmod 700`) e uma pasta privada dedicada no Google Drive. **Nunca** armazene `.age`, `.sql` ou `.key` dentro do repositório Git.

---

## 5. Como executar um backup real criptografado (futuro, mediante decisão de Paulo)

1. Obtenha a *Session Pooler connection string* (ou conexão direta IPv6) em **Supabase Dashboard → Connect** para `qsusiipczbtpgyzzlegl`.
2. Exporte a URI apenas na sessão atual (evitando histórico e argumentos de processo):
   ```bash
   set +o history
   export ESTUDO_BACKUP_DB_URL='postgresql://postgres.qsusiipczbtpgyzzlegl:SUA_SENHA@aws-0-REGION.pooler.supabase.com:5432/postgres?sslmode=require'
   set -o history
   ```
3. Execute a exportação criptografada (nomes com sufixo aleatório + promoção atômica via `flock` — sem colisões nem sobrescrita do último backup válido em caso de erro):
   ```bash
   ESTUDO_BACKUP_AGE_RECIPIENT_FILE="$HOME/.estudo-backup-keys/estudo-backup.pub" \
   ESTUDO_BACKUP_OUT_DIR="$HOME/estudo-backups-privados" \
   ESTUDO_BACKUP_LABEL="pre-migration" \
   ESTUDO_BACKUP_ENV="hosted-manual" \
     bash supabase/qa/backup/backup-export.sh
   ```
4. Remova imediatamente a credencial da sessão: `unset ESTUDO_BACKUP_DB_URL`.
5. Execute **Nível 1** (sem chave privada) e, em máquina segura, **Nível 2** (`--identity`):
   ```bash
   LATEST="$(cat "$HOME/estudo-backups-privados/LATEST.txt")"
   bash supabase/qa/backup/backup-verify.sh "$HOME/estudo-backups-privados/$LATEST"
   # Opcional em máquina segura com a chave offline (Nível 2 — descriptografia):
   bash supabase/qa/backup/backup-verify.sh "$HOME/estudo-backups-privados/$LATEST" --identity "$HOME/.estudo-backup-keys/estudo-backup.key"
   ```
6. Copie os 3 arquivos (`*.tar.gz.age`, `*.sha256`, `*.manifest.json`) para a pasta privada dedicada no Google Drive (retenção sugerida: `7` diários, `4` semanais, `3` mensais, `30 dias` para `pre-migration`).

---

## 6. Como executar prova de restauração (Nível 3) em instância descartável

O script `supabase/qa/backup/backup-restore-disposable.sh` aplica **trava fail-closed pré-conexão e dentro da transação de escrita**:
- Remove `PG*` herdadas e bloqueia qualquer host diferente de `127.0.0.1`/`localhost` ou redirecionamentos na URI (zero chamadas ao banco em entradas inválidas);
- Exige `ESTUDO_RESTORE_CONFIRM_DISPOSABLE=YES_DISPOSABLE_ONLY`;
- Valida a sentinela única `_estudo_disposable_restore_target.marker`, `auth.users = 0` e ausência de tabelas `public.estudo_*` **tanto no pré-check quanto dentro da própria transação `BEGIN ... COMMIT` de escrita**.

Passos:
1. Suba uma instância local limpa (`mkdir /tmp/estudo-restore-test && cd /tmp/estudo-restore-test && supabase init && supabase start`) **sem** migrations da aplicação.
2. Grave a sentinela única e execute `backup-restore-disposable.sh` com a chave privada `age`.
3. O script verifica automaticamente FKs órfãs, contagens, digests Auth/MFA/dados, `auth.sessions = 0`, `auth.refresh_tokens = 0`, políticas RLS completas, funções/ACLs e rotação de `recovery_generation` (quando presente).
4. Destrua a instância descartável ao concluir: `supabase stop --no-backup`.

---

## 7. Procedimento de recuperação operacional em incidente real

1. Preserve diagnósticos do incidente e selecione o último backup com **Nível 2** confirmado (e preferencialmente **Nível 3** já testado periodicamente).
2. **Crie um novo projeto Supabase limpo** (recomendado: gera novo `JWT_SECRET` invalidando todos os `access_token` antigos e preserva o projeto anterior congelado) com **PostgreSQL 17** e as configurações externas do inventário.
3. Descriptografe o pacote em `/dev/shm` (ou diretório `chmod 700` temporário) e aplique em **transação única** (`psql --single-transaction -v ON_ERROR_STOP=1`):
   - `privileges.sql`
   - `schema.sql`
   - `SET LOCAL session_replication_role = replica;`
   - `data.sql`
   - `SET LOCAL session_replication_role = origin;`
   - `DELETE FROM auth.refresh_tokens; DELETE FROM auth.sessions;`
   - **Validação explícita de integridade referencial (FKs)** nas tabelas `auth.identities`, `auth.mfa_factors` (se existir), `public.estudo_admins`, `public.estudo_student_states` e `public.estudo_student_state_versions` (abortando a transação se houver qualquer órfão).
   - **Se `public.estudo_recovery_state` existir:** `UPDATE public.estudo_recovery_state SET recovery_generation = gen_random_uuid(), restored_at = now() WHERE id = 1;` (obrigatório para impedir colisões de revisão pós-restauração).
   - `NOTIFY pgrst, 'reload schema';`
4. Valide contagens, digests (`restore-checks.json`), catálogo/políticas RLS/ACLs (`catalog-checks.json`), login de conta de teste, privilégio admin e isolamento antes de apontar a aplicação para o projeto restaurado.
5. Exclua imediatamente o diretório temporário descriptografado.
