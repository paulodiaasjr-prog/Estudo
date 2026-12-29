# Manual Operacional — Backup Criptografado e Recuperação do ESTUDO (Bloco S2)

> **Status de governança:** Procedimento homologado em ambiente descartável com dados sintéticos. **RPO (`24 h`) e RTO (`≤ 4 h`) são metas operacionais**, não SLA hospedado comprovado. Nenhum backup real deve ser executado ou restaurado no projeto hospedado (`qsusiipczbtpgyzzlegl`) sem revisão independente e decisão expressa de Paulo Dias.

---

## 1. Compatibilidade verificada (PostgreSQL, Supabase CLI e Auth)

Consultada a documentação oficial do Supabase (*Backup and Restore using the CLI*, nov/2026; *Restore a Platform Project to Self-Hosted*, dez/2026):

| Componente | Versão / Requisito | Observação operacional |
|---|---|---|
| **PostgreSQL servidor & cliente** | **PostgreSQL 17** (`pg_dump` 17 / `psql` 17) | O cliente `pg_dump`/`psql` deve acompanhar a versão principal (`17`) para evitar erros de parâmetros como `transaction_timeout` ou incompatibilidades de DDL. |
| **Supabase CLI** | `2.79.0+` (ou `3.6+` para `supabase db dump` em container) | Usado no ambiente local/descartável; no plano Free sem IPv4 dedicado, utilizar a **Session Pooler connection string** (porta `5432`, host `*.pooler.supabase.com`) ou conexão direta se houver IPv6. |
| **Criptografia** | **`age` (`age-v1`)** | Criptografia assimétrica moderna, zero custo, audível; exige apenas a **chave pública (`age1...`)** para gerar backups — a **chave privada** fica 100% offline. |
| **Escopo do schema `public`** | `estudo_admins`, `estudo_bank_questions`, `estudo_student_states`, `estudo_student_state_versions` + 8 RPCs + RLS + policies + ACLs | Restaurado após `privileges.sql` (que revoga privilégios padrão amplos em `public` conforme guia oficial Supabase, impedindo reexposição de `anon`). |
| **Escopo do schema `auth`** | **Incluídos:** `auth.users`, `auth.identities` (e `auth.mfa_factors` se existir) no **mesmo snapshot transacional (`REPEATABLE READ`)** dos dados `public`.<br>**Excluídos intencionalmente:** `auth.sessions`, `auth.refresh_tokens`, `auth.mfa_challenges`, `auth.one_time_tokens`, `auth.flow_state`. | Nunca restaurar definições DDL dos schemas gerenciados (`auth`, `storage`, `vault`, `cron`) — eles são criados e migrados pela própria plataforma Supabase. |
| **Configurações externas (fora do SQL)** | Não entram no dump SQL e precisam constar no inventário privado (sem segredos no Git): | Política de senha (`>= 12`), proteção de senhas comprometidas, Site URL / Redirect URLs, provedores Auth, SMTP, variáveis do Cloudflare Worker, chaves API / JWT secret e eventual futuro Storage (atualmente `0` buckets). |

---

## 2. Política de invalidação de sessões após restauração

É obrigatório distinguir dois tipos de credenciais ativas no momento de uma restauração:

1. **Refresh tokens (`auth.refresh_tokens` / `auth.sessions`) — revogados imediatamente:**
   - Como `auth.sessions` e `auth.refresh_tokens` **não são exportados** no backup e ainda são limpos defensivamente na transação de restauração (`DELETE FROM auth.refresh_tokens; DELETE FROM auth.sessions;`), qualquer tentativa de renovar sessão (`POST /auth/v1/token?grant_type=refresh_token`) falha imediatamente e chamadas ao GoTrue (`GET /auth/v1/user`) falham por sessão inexistente.
2. **JWTs de acesso (`access_token`) já emitidos — dependem do `JWT_SECRET`:**
   - **Restauração em novo projeto Supabase (ou com rotação de `JWT_SECRET`):** todos os `access_token` antigos são rejeitados imediatamente com **HTTP 401** no PostgREST e no Auth, pois foram assinados com o segredo anterior.
   - **Restauração *in-place* no mesmo projeto mantendo o mesmo `JWT_SECRET`:** como o PostgREST valida a assinatura JWT de forma *stateless*, um `access_token` emitido antes do desastre pode continuar sendo aceito no PostgREST **até atingir sua expiração `exp` (tipicamente ≤ 1 hora)**, mesmo com `auth.sessions` vazio. Se houver suspeita de comprometimento de credenciais, **rotacione o `JWT_SECRET` / crie novo projeto** em vez de restaurar *in-place* com o mesmo segredo.

---

## 3. Preparação única (ambiente privado de Paulo)

1. **Instale as ferramentas (custo zero):**
   - `postgresql-client-17` (`pg_dump` 17 e `psql` 17)
   - `age` (`age` e `age-keygen`)
   - `node` (v22+) e `bash`
2. **Gere o par de chaves `age` offline (uma única vez):**
   ```bash
   umask 077
   mkdir -p ~/.estudo-backup-keys
   age-keygen -o ~/.estudo-backup-keys/estudo-backup.key
   ```
   - Anote a linha `public key: age1...` em `~/.estudo-backup-keys/estudo-backup.pub` (esta chave pública pode ficar na máquina de backup).
   - **Guarde `estudo-backup.key` exclusivamente offline** (cofre de senhas criptografado + cópia de recuperação física/offline separada). **Jamais** envie a chave privada para o GitHub, CI, logs ou e-mail.
3. **Prepare uma pasta privada de destino** (ex.: `~/estudo-backups-privados`, `chmod 700`) e uma pasta privada dedicada no Google Drive para cópia redundante. **Nunca** armazene arquivos `.age`, `.sql` ou `.key` dentro do repositório Git.

---

## 4. Como executar um backup real criptografado (futuro, mediante decisão de Paulo)

1. Obtenha a *Session Pooler connection string* (ou conexão direta IPv6) em **Supabase Dashboard → Connect** para o projeto `qsusiipczbtpgyzzlegl`.
2. Exporte a URI apenas na sessão atual do terminal (nunca como argumento de comando e desative histórico se desejado com espaço inicial ou `set +o history`):
   ```bash
   set +o history
   export ESTUDO_BACKUP_DB_URL='postgresql://postgres.qsusiipczbtpgyzzlegl:SUA_SENHA@aws-0-REGION.pooler.supabase.com:5432/postgres?sslmode=require'
   set -o history
   ```
3. Execute a exportação criptografada (exemplo pré-migration ou diário):
   ```bash
   ESTUDO_BACKUP_AGE_RECIPIENT_FILE="$HOME/.estudo-backup-keys/estudo-backup.pub" \
   ESTUDO_BACKUP_OUT_DIR="$HOME/estudo-backups-privados" \
   ESTUDO_BACKUP_LABEL="pre-migration" \
   ESTUDO_BACKUP_ENV="hosted-manual" \
     bash supabase/qa/backup/backup-export.sh
   ```
4. Limpe a variável da sessão imediatamente:
   ```bash
   unset ESTUDO_BACKUP_DB_URL
   ```
5. **Verifique o backup gerado** (sem chave privada para checar hash/manifesto; opcionalmente com `--identity` em máquina segura para testar descriptografia):
   ```bash
   LATEST="$(cat "$HOME/estudo-backups-privados/LATEST.txt")"
   bash supabase/qa/backup/backup-verify.sh "$HOME/estudo-backups-privados/$LATEST"
   ```
6. **Copie os 3 arquivos** (`*.tar.gz.age`, `*.sha256`, `*.manifest.json`) para a pasta privada dedicada no Google Drive, mantendo a retenção sugerida (`7` diários, `4` semanais, `3` mensais, `30 dias` para `pre-migration`).
   - **Garantia operacional:** se uma nova exportação falhar ou for interrompida, o script limpa o staging temporário e **jamais apaga ou sobrescreve o último backup válido**.

---

## 5. Como testar uma restauração em ambiente descartável (sem risco ao remoto)

O script `supabase/qa/backup/backup-restore-disposable.sh` possui **trava tripla** (recusa qualquer host diferente de `127.0.0.1`/`localhost`, exige `ESTUDO_RESTORE_CONFIRM_DISPOSABLE=YES_DISPOSABLE_ONLY`, exige uma sentinela única gravada na instância limpa e recusa qualquer banco com `auth.users > 0` ou tabelas `public.estudo_*` existentes).

1. Suba uma instância local limpa (`mkdir /tmp/estudo-restore-test && cd /tmp/estudo-restore-test && supabase init && supabase start`) **sem** migrations da aplicação.
2. Grave a sentinela única no destino limpo e execute `backup-restore-disposable.sh` apontando para `DB_URL` da instância local limpa + chave privada `age`.
3. O script valida automaticamente contagens, digests de conteúdo, `auth.sessions = 0`, `auth.refresh_tokens = 0`, RLS, 8 RPCs e ACLs.
4. Ao concluir o teste, destrua a instância descartável com `supabase stop --no-backup`.

---

## 6. Procedimento de recuperação operacional em caso de incidente real

1. **Não improvise sobre o banco corrompido:** primeiro preserve diagnóstico/logs e selecione o último backup validado (`backup-verify.sh --identity`).
2. **Crie um novo projeto Supabase limpo** (preferencial, pois fornece novo `JWT_SECRET`, invalidando imediatamente todos os `access_token` antigos, e mantém o projeto antigo congelado para auditoria) com **PostgreSQL 17** e as configurações externas do inventário (política de senha ≥ 12, Site URL, Redirect URLs, SMTP).
3. Descriptografe o pacote em diretório privado temporário (`chmod 700`), aplique em **transação única** (`psql --single-transaction -v ON_ERROR_STOP=1`):
   - `privileges.sql`
   - `schema.sql`
   - `SET LOCAL session_replication_role = replica;`
   - `data.sql`
   - `SET LOCAL session_replication_role = origin;`
   - `DELETE FROM auth.refresh_tokens; DELETE FROM auth.sessions;`
   - `NOTIFY pgrst, 'reload schema';`
4. Valide contagens, digests (`restore-checks.json`), catálogo/RLS/ACLs (`catalog-checks.json`), login de conta de teste, privilégio admin e isolamento antes de apontar `public/config.js` / produção para o projeto restaurado.
5. **Comportamento esperado nos dispositivos dos estudantes após a restauração (RPO > 0):**
   - Sessões antigas precisarão fazer novo login (refresh tokens invalidados).
   - Qualquer dispositivo que possuía cache local mais recente (`revisão local > revisão restaurada na nuvem`, com ou sem alterações pendentes/offline) **não terá seu progresso sobrescrito silenciosamente** nem sofrerá mesclagem automática destrutiva: o ESTUDO abrirá o modal explícito de conflito preservando o progresso local para o estudante escolher manter a versão do dispositivo e recuperar seu histórico posterior ao backup.
6. Exclua com segurança o diretório temporário descriptografado ao finalizar.
