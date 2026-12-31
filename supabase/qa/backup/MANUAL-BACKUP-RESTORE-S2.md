# Manual Operacional — Backup Criptografado e Recuperação do ESTUDO (Blocos S2 / S2b / S2c)

> **Status de governança:** Procedimento homologado em ambiente descartável com dados sintéticos (tanto no esquema **Pré-S1** quanto no esquema **Pós-S1+S2+S2c com enforcement**). **RPO (`24 h`) e RTO (`≤ 4 h`) são metas operacionais**, não SLA hospedado comprovado. Nenhum backup real deve ser executado ou restaurado no projeto hospedado (`qsusiipczbtpgyzzlegl`) sem revisão independente e decisão expressa de Paulo Dias.

---

## 1. Compatibilidade verificada (PostgreSQL, Supabase CLI, Auth e esquemas)

Consultada a documentação oficial do Supabase (*Backup and Restore using the CLI*, nov/2026; *Restore a Platform Project to Self-Hosted*, dez/2026):

| Componente | Versão / Requisito | Observação operacional |
|---|---|---|
| **PostgreSQL servidor & cliente** | **PostgreSQL 17** (`pg_dump` 17 / `psql` 17) | O cliente `pg_dump`/`psql` deve acompanhar a versão principal (`17`) para evitar erros de parâmetros como `transaction_timeout` ou incompatibilidades de DDL. |
| **Supabase CLI** | `2.79.0+` | Usado no ambiente local/descartável; no plano Free sem IPv4 dedicado, utilizar a **Session Pooler connection string** (porta `5432`, host `*.pooler.supabase.com`) ou conexão direta se houver IPv6. |
| **Consistência transacional** | **Snapshot MVCC compartilhado (`pg_export_snapshot()` + `pg_dump --snapshot=`)** | `schema.sql`, `data.sql`, `restore-checks.json` e `catalog-checks.json` são capturados do **mesmo snapshot `REPEATABLE READ READ ONLY`** — garantindo coerência entre DDL, dados `auth.*`/`public.*` e digests mesmo com escritas concorrentes durante o backup. |
| **Criptografia e temporários (fail-closed em RAM)** | **`age` (`age-v1`)** + **exigência fail-closed de `/dev/shm` (`tmpfs`/`ramfs`)** | Exige apenas a **chave pública (`age1...`)** para gerar backups — a **chave privada** fica 100% offline. Os scripts **recusam staging em disco não-volátil por padrão** (evitando resíduos de texto claro em SSD/NVMe). Em plataformas sem `/dev/shm` (ex.: macOS), exige-se explicitamente um volume RAM/FileVault montado e opt-in consciente `ESTUDO_BACKUP_ALLOW_DISK_TMP=YES_ENCRYPTED_DISK_ONLY` (com `umask 077` e limpeza via `trap`). |
| **Credenciais sem histórico de shell** | **`ESTUDO_BACKUP_DB_URL_FILE` / `ESTUDO_RESTORE_DB_URL_FILE` (`chmod 600` em `/dev/shm`)** ou `read -rs` | Os scripts rejeitam arquivos de credencial com permissão diferente de `0600`/`0400` (`mode & 0077 != 0`) antes de qualquer conexão. **Nunca** cole senhas em `export ...='...'` nem em argumentos CLI. |
| **Compatibilidade Pré-S1 e Pós-S1+S2+S2c** | **Ambos validados em CI descartável** | **Pré-S1 (baseline atual hospedado):** `estudo_admins`, `estudo_bank_questions`, `estudo_student_states`, `estudo_student_state_versions` + 8 RPCs originais.<br>**Pós-S1+S2+S2c (candidatos):** inclui hardening S1, `public.estudo_recovery_state` e as 4 RPCs atômicas (`get_estudo_state_snapshot`, `save_estudo_state_v2`, `resolve_estudo_sync_conflict_v3`, `restore_estudo_state_version_v2`), além da Fase B opcional (`candidate-enforce-recovery-generation.sql`) que revoga `EXECUTE` das 3 RPCs legadas de escrita para `authenticated`. |
| **Escopo do schema `auth`** | **Incluídos:** `auth.users`, `auth.identities` (e `auth.mfa_factors` se existir) no mesmo snapshot dos dados `public`.<br>**Excluídos intencionalmente:** `auth.sessions`, `auth.refresh_tokens`, `auth.mfa_challenges`, `auth.one_time_tokens`, `auth.flow_state`. | Nunca restaurar DDL dos schemas gerenciados (`auth`, `storage`, `vault`, `cron`) — eles pertencem à própria plataforma Supabase. |
| **Higiene de conexão (`libpq`)** | **Validação fail-closed + sanitização total de `PG*`** | Os scripts removem todas as variáveis `PG*` herdadas do ambiente (incluindo `PGHOSTADDR`, `PGSERVICE`, `PGPASSFILE`) e bloqueiam parâmetros de redirecionamento na URI (`?hostaddr=`, `?host=`, `?service=`, `?passfile=`) antes de qualquer chamada a `psql` ou `pg_dump`. |
| **Configurações externas (fora do SQL)** | Inventário privado obrigatório (sem segredos no Git): | Política de senha (`>= 12`), proteção de senhas comprometidas, Site URL / Redirect URLs, provedores Auth, SMTP, variáveis do Cloudflare Worker, chaves API / JWT secret e eventual futuro Storage (atualmente `0` buckets). |

---

## 2. Os 3 níveis de verificação (NÃO confundir)

| Nível | Comando / mecanismo | O que efetivamente comprova | O que **NÃO** comprova |
|---|---|---|---|
| **Nível 1 — Integridade do ciphertext** | `bash supabase/qa/backup/backup-verify.sh <arquivo.tar.gz.age>` | Que o arquivo criptografado não foi corrompido (SHA-256 exato), o manifesto JSON não foi adulterado, não contém PII e segue `format_version: 2` (`shared-repeatable-read`). | **Não comprova** que a chave privada descriptografa o pacote, nem que o SQL interno é válido ou restaurável. |
| **Nível 2 — Verificação de descriptografia** | `bash supabase/qa/backup/backup-verify.sh <arquivo.tar.gz.age> --identity <chave.key>` | Tudo do Nível 1 **mais** que a chave privada `age` descriptografa o arquivo em RAM (`tmpfs`), o `.tar.gz` descompacta sem erro, contém os 5 arquivos esperados (`privileges.sql`, `schema.sql`, `data.sql`, `restore-checks.json`, `catalog-checks.json`) e não contém tabelas proibidas de sessão/token. | **Não comprova** que o PostgreSQL 17 aceita o DDL/COPY sem erro, nem que FKs, políticas RLS, ACLs e login real funcionam após restauração. |
| **Nível 3 — Recuperação efetiva (prova de restauração)** | `bash supabase/qa/backup/backup-restore-disposable.sh <arquivo.tar.gz.age>` + verificação funcional | Tudo dos Níveis 1 e 2 **mais** aplicação real em instância limpa do PostgreSQL 17/Supabase, verificação explícita de FKs após `session_replication_role = replica`, conferência exata de digests (Auth/MFA/dados), políticas RLS completas (`qual`/`with_check`/`roles`/`cmd`), ACLs, rotação de `recovery_generation` (em Pós-S2) e login real. | **É o único nível que comprova efetivamente um backup restaurável.** |

---

## 3. Política de invalidação de sessões, geração de recuperação e rollout em duas fases (S2c)

1. **Refresh tokens (`auth.refresh_tokens` / `auth.sessions`) — revogados imediatamente:**
   - Não entram no backup e são limpos defensivamente na transação de restauração (`DELETE FROM auth.refresh_tokens; DELETE FROM auth.sessions;`). Renovações (`grant_type=refresh_token`) e `GET /auth/v1/user` falham imediatamente.
2. **JWTs de acesso (`access_token`) já emitidos — dependem do `JWT_SECRET`:**
   - **Restauração em novo projeto Supabase (recomendada) ou com rotação de `JWT_SECRET`:** todos os `access_token` antigos recebem **HTTP 401** imediato no PostgREST e no Auth.
   - **Restauração *in-place* mantendo o mesmo `JWT_SECRET`:** como o PostgREST valida a assinatura JWT de forma *stateless*, um `access_token` pré-desastre pode permanecer aceito até expirar (`exp`, tipicamente ≤ 1 h). Em suspeita de comprometimento, **use novo projeto ou rotacione o `JWT_SECRET`**.
3. **Proteção integral contra colisão de revisões pós-restauração (`RPO > 0`) e transição de clientes antigos (S2c):**
   - **Fase A (aditiva, zero downtime) — `candidate-recovery-generation.sql`:** instala `public.estudo_recovery_state` e as 4 RPCs atômicas (`get_estudo_state_snapshot`, `save_estudo_state_v2`, `resolve_estudo_sync_conflict_v3`, `restore_estudo_state_version_v2`), preservando compatibilidade temporária com o frontend anterior.
   - **Deploy do frontend S2c:** o novo frontend usa leitura atômica MVCC (`get_estudo_state_snapshot`), trava o suporte S2 (`knownS2Support`, sem downgrade silencioso em falhas) e exige confirmação explícita tanto para caches pré-S2 divergentes quanto para contas sem estado remoto após restauração.
   - **Fase B (enforcement) — `candidate-enforce-recovery-generation.sql`:** revoga `EXECUTE` de `authenticated` nas 3 RPCs legadas de escrita (`save_estudo_state`, `resolve_estudo_sync_conflict_v2`, `restore_estudo_state_version`) mantendo os corpos intactos. Abas antigas abertas recebem `42501`, pausam retentativas, preservam seu cache pendente e orientam recarregar a página (`F5`) — sem sobrescrever o servidor restaurado.
   - **Rollback instantâneo da Fase B:** `rollback-enforce-recovery-generation.sql` restaura `GRANT EXECUTE ... TO authenticated` nas 3 RPCs legadas em uma transação (mantendo `public`/`anon` revogados conforme S1-B1), caso algum cliente incompatível precise de janela adicional de transição.
4. **Pré-requisitos obrigatórios antes de qualquer implantação no banco hospedado:**
   - Inspeção autorizada do catálogo real do projeto hospedado (`qsusiipczbtpgyzzlegl`) comparando-o com o baseline reconstruído;
   - Execução privada de backup real criptografado + **prova privada de restauração Nível 3** em instância descartável local;
   - Aprovação expressa de Paulo Dias.

---

## 4. Preparação única (ambiente privado de Paulo)

1. **Instale as ferramentas (custo zero):** `postgresql-client-17` (`pg_dump`/`psql` 17), `age`, `flock` (`util-linux`), `node` (v22+) e `bash`.
2. **Verifique staging em RAM:** em Linux, `/dev/shm` já é montado como `tmpfs` (RAM). Em macOS, crie um RAM disk montado ou utilize volume com FileVault ativo declarando explicitamente `ESTUDO_BACKUP_ALLOW_DISK_TMP=YES_ENCRYPTED_DISK_ONLY`.
3. **Gere o par de chaves `age` offline (uma única vez):**
   ```bash
   umask 077
   mkdir -p ~/.estudo-backup-keys
   age-keygen -o ~/.estudo-backup-keys/estudo-backup.key
   ```
   - Salve a linha `public key: age1...` em `~/.estudo-backup-keys/estudo-backup.pub`.
   - **Guarde `estudo-backup.key` exclusivamente offline** (cofre criptografado + cópia física/offline separada). **Jamais** envie para GitHub, CI, logs ou e-mail.
4. **Prepare uma pasta privada local** (`~/estudo-backups-privados`, `chmod 700`) e uma pasta privada dedicada no Google Drive. **Nunca** armazene `.age`, `.sql`, `.cred` ou `.key` dentro do repositório Git.

---

## 5. Como executar um backup real criptografado (futuro, mediante decisão de Paulo)

1. Obtenha a *Session Pooler connection string* (ou conexão direta IPv6) em **Supabase Dashboard → Connect** para `qsusiipczbtpgyzzlegl`.
2. **Grave a URI temporariamente em RAM (`0600`) sem tocar no histórico de shell nem em disco:**
   ```bash
   CRED_FILE="$(mktemp /dev/shm/estudo-db-url.XXXXXX)"
   chmod 600 "$CRED_FILE"
   IFS= read -rs -p "Cole a URI PostgreSQL (não será ecoada): " _DB_URI && printf '%s\n' "$_DB_URI" > "$CRED_FILE" && unset _DB_URI && echo
   ```
3. Execute a exportação criptografada (staging obrigatório em `/dev/shm` RAM, nomes com sufixo aleatório e promoção atômica via `flock` — sem sobrescrever o último backup válido em caso de erro):
   ```bash
   ESTUDO_BACKUP_DB_URL_FILE="$CRED_FILE" \
   ESTUDO_BACKUP_AGE_RECIPIENT_FILE="$HOME/.estudo-backup-keys/estudo-backup.pub" \
   ESTUDO_BACKUP_OUT_DIR="$HOME/estudo-backups-privados" \
   ESTUDO_BACKUP_LABEL="pre-migration" \
   ESTUDO_BACKUP_ENV="hosted-manual" \
     bash supabase/qa/backup/backup-export.sh
   ```
4. **Remova imediatamente o arquivo de credencial da RAM:**
   ```bash
   rm -f "$CRED_FILE" && unset CRED_FILE
   ```
5. Execute **Nível 1** (sem chave privada) e, em máquina segura, **Nível 2** (`--identity`):
   ```bash
   LATEST="$(cat "$HOME/estudo-backups-privados/LATEST.txt")"
   bash supabase/qa/backup/backup-verify.sh "$HOME/estudo-backups-privados/$LATEST"
   # Opcional em máquina segura com a chave offline (Nível 2 — descriptografia em RAM):
   bash supabase/qa/backup/backup-verify.sh "$HOME/estudo-backups-privados/$LATEST" --identity "$HOME/.estudo-backup-keys/estudo-backup.key"
   ```
6. Copie os 3 arquivos (`*.tar.gz.age`, `*.sha256`, `*.manifest.json`) para a pasta privada dedicada no Google Drive (retenção sugerida: `7` diários, `4` semanais, `3` mensais, `30 dias` para `pre-migration`).

---

## 6. Como executar prova de restauração (Nível 3) em instância descartável

O script `supabase/qa/backup/backup-restore-disposable.sh` aplica **trava fail-closed pré-conexão, RAM staging obrigatório e verificação dentro da transação de escrita**:
- Exige staging em RAM (`tmpfs`/`ramfs` via `/dev/shm`, salvo opt-in explícito `ESTUDO_BACKUP_ALLOW_DISK_TMP=YES_ENCRYPTED_DISK_ONLY`);
- Aceita `ESTUDO_RESTORE_DB_URL_FILE` (`0600`) ou `ESTUDO_RESTORE_DB_URL`, remove `PG*` herdadas e bloqueia qualquer host diferente de `127.0.0.1`/`localhost` ou redirecionamentos na URI (zero chamadas ao banco em entradas inválidas);
- Exige `ESTUDO_RESTORE_CONFIRM_DISPOSABLE=YES_DISPOSABLE_ONLY`;
- Valida a sentinela única `_estudo_disposable_restore_target.marker`, `auth.users = 0` e ausência de tabelas `public.estudo_*` **tanto no pré-check quanto dentro da própria transação `BEGIN ... COMMIT` de escrita**.

Passos:
1. Suba uma instância local limpa (`mkdir /tmp/estudo-restore-test && cd /tmp/estudo-restore-test && supabase init && supabase start`) **sem** migrations da aplicação.
2. Grave a sentinela única e execute `backup-restore-disposable.sh` com a chave privada `age` (preferencialmente passando a URI via `ESTUDO_RESTORE_DB_URL_FILE` `0600` em `/dev/shm`).
3. O script verifica automaticamente FKs órfãs, contagens, digests Auth/MFA/dados, `auth.sessions = 0`, `auth.refresh_tokens = 0`, políticas RLS completas, funções/ACLs e rotação de `recovery_generation` (quando presente).
4. Destrua a instância descartável ao concluir: `supabase stop --no-backup`.

---

## 7. Procedimento de recuperação operacional em incidente real

1. Preserve diagnósticos do incidente e selecione o último backup com **Nível 2** confirmado (e preferencialmente **Nível 3** já testado periodicamente).
2. **Crie um novo projeto Supabase limpo** (recomendado: gera novo `JWT_SECRET` invalidando todos os `access_token` antigos e preserva o projeto anterior congelado) com **PostgreSQL 17** e as configurações externas do inventário.
3. Descriptografe o pacote exclusivamente em RAM (`/dev/shm`, `umask 077`, ou volume criptografado equivalente) e aplique em **transação única** (`psql --single-transaction -v ON_ERROR_STOP=1`):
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
5. Exclua imediatamente o diretório temporário descriptografado em RAM e qualquer arquivo de credencial temporário.
