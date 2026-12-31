#!/usr/bin/env bash
# Exportação lógica consistente (snapshot MVCC compartilhado) e criptografada (age) do ESTUDO — Bloco S2b.
# - Fail-closed contra variáveis PG* herdadas (incluindo PGHOSTADDR) e falhas do parser de URI.
# - Usa pg_export_snapshot() + pg_dump --snapshot=<ID> + queries de verificação/catálogo na MESMA
#   transação REPEATABLE READ READ ONLY, garantindo coerência total mesmo sob escritas concorrentes.
# - Workspace temporário preferencialmente em RAM (/dev/shm), promoção atômica sem colisão de nomes
#   e preservação integral do último backup válido em caso de erro ou interrupção.
set -euo pipefail
umask 077

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

die() {
  echo "ERRO [backup-export]: $*" >&2
  exit 1
}

require_cmd() {
  command -v "$1" >/dev/null 2>&1 || die "Ferramenta obrigatória ausente: $1"
}

for cmd in pg_dump psql age tar gzip sha256sum node mkfifo; do
  require_cmd "$cmd"
done

# Sanitiza TODAS as variáveis libpq herdadas antes de qualquer validação
unset PGHOST PGHOSTADDR PGPORT PGDATABASE PGUSER PGPASSWORD PGPASSFILE PGSERVICE PGSERVICEFILE \
  PGOPTIONS PGSSLMODE PGSSLROOTCERT PGSSLCERT PGSSLKEY PGSSLCRL PGSSLCRLDIR PGCHANNELBINDING \
  PGCONNECT_TIMEOUT PGCLIENTENCODING PGAPPNAME PGSSLMINPROTOCOLVERSION PGSSLMAXPROTOCOLVERSION

if [[ -n "${ESTUDO_BACKUP_DB_URL_FILE:-}" ]]; then
  [[ -f "$ESTUDO_BACKUP_DB_URL_FILE" && -r "$ESTUDO_BACKUP_DB_URL_FILE" ]] || die "ESTUDO_BACKUP_DB_URL_FILE ausente ou ilegível"
  node -e 'const m=require("node:fs").statSync(process.argv[1]).mode & 0o077; if(m!==0) process.exit(1);' "$ESTUDO_BACKUP_DB_URL_FILE" \
    || die "ESTUDO_BACKUP_DB_URL_FILE deve ter permissão restrita (chmod 600 ou 400)"
  ESTUDO_BACKUP_DB_URL="$(grep -Ev '^\s*(#|$)' "$ESTUDO_BACKUP_DB_URL_FILE" | head -n 1 | tr -d '\r\n')"
  export ESTUDO_BACKUP_DB_URL
fi
: "${ESTUDO_BACKUP_DB_URL:?Defina ESTUDO_BACKUP_DB_URL ou ESTUDO_BACKUP_DB_URL_FILE no ambiente (nunca em argumentos ou histórico de shell)}"
: "${ESTUDO_BACKUP_OUT_DIR:?Defina ESTUDO_BACKUP_OUT_DIR no ambiente}"

if [[ -n "${ESTUDO_BACKUP_AGE_RECIPIENT_FILE:-}" ]]; then
  [[ -r "$ESTUDO_BACKUP_AGE_RECIPIENT_FILE" ]] || die "Arquivo de chave pública age ilegível"
  RECIPIENT="$(grep -Ev '^\s*(#|$)' "$ESTUDO_BACKUP_AGE_RECIPIENT_FILE" | head -n 1 | tr -d '[:space:]')"
else
  RECIPIENT="${ESTUDO_BACKUP_AGE_RECIPIENT:-}"
fi
[[ "$RECIPIENT" =~ ^age1[0-9a-z]+$ ]] || die "Chave pública age inválida ou ausente (esperado prefixo age1...)"

LABEL="${ESTUDO_BACKUP_LABEL:-manual}"
[[ "$LABEL" =~ ^[a-zA-Z0-9_-]{1,32}$ ]] || die "ESTUDO_BACKUP_LABEL inválido (use [a-zA-Z0-9_-]{1,32})"
ENV_TAG="${ESTUDO_BACKUP_ENV:-unspecified}"
[[ "$ENV_TAG" =~ ^[a-zA-Z0-9_.-]{1,40}$ ]] || die "ESTUDO_BACKUP_ENV inválido"

# Staging fail-closed em memória (tmpfs/ramfs); recusa disco persistente sem opt-in explícito para disco criptografado
if [[ -n "${ESTUDO_BACKUP_TMP_ROOT:-}" ]]; then
  TMP_ROOT="$ESTUDO_BACKUP_TMP_ROOT"
elif [[ -d /dev/shm && -w /dev/shm ]]; then
  TMP_ROOT="/dev/shm"
else
  TMP_ROOT=""
fi
[[ -n "$TMP_ROOT" && -d "$TMP_ROOT" && -w "$TMP_ROOT" ]] || die "Diretório de staging em RAM (/dev/shm) indisponível; defina ESTUDO_BACKUP_TMP_ROOT em tmpfs ou autorize explicitamente disco criptografado"
FS_TYPE="$(stat -f -c %T "$TMP_ROOT" 2>/dev/null || df -T "$TMP_ROOT" 2>/dev/null | awk 'NR==2{print $2}' || echo unknown)"
if [[ "$FS_TYPE" != "tmpfs" && "$FS_TYPE" != "ramfs" ]]; then
  [[ "${ESTUDO_BACKUP_ALLOW_DISK_TMP:-}" == "YES_ENCRYPTED_DISK_ONLY" ]] \
    || die "Staging não criptografado em disco ($TMP_ROOT, fs=$FS_TYPE) bloqueado (fail-closed). Use /dev/shm (tmpfs) ou confirme volume criptografado com ESTUDO_BACKUP_ALLOW_DISK_TMP=YES_ENCRYPTED_DISK_ONLY"
fi

# Validação fail-closed da URI ANTES de qualquer chamada ao PostgreSQL (captura código de saída antes do eval!)
PG_EXPORTS="$(node "$SCRIPT_DIR/parse-db-url.cjs" ESTUDO_BACKUP_DB_URL)" || die "ESTUDO_BACKUP_DB_URL inválida ou com parâmetros proibidos"
[[ -n "$PG_EXPORTS" ]] || die "Saída vazia do parser de URI"
eval "$PG_EXPORTS"
unset ESTUDO_BACKUP_DB_URL PG_EXPORTS

mkdir -p "$ESTUDO_BACKUP_OUT_DIR"
chmod 700 "$ESTUDO_BACKUP_OUT_DIR" || true

WORK_DIR="$(mktemp -d "${TMP_ROOT}/estudo-bkp-XXXXXX")"
chmod 700 "$WORK_DIR"

TS_UTC="$(date -u +%Y%m%dT%H%M%SZ)"
RAND_HEX="$(node -e 'console.log(require("node:crypto").randomBytes(4).toString("hex"))')"
BASE_NAME="estudo-backup-${TS_UTC}-${RAND_HEX}-${LABEL}"
STAGE_PREFIX="${ESTUDO_BACKUP_OUT_DIR}/.tmp-${BASE_NAME}-$$"
COORD_PID=""

cleanup() {
  exec 3>&- 2>/dev/null || true
  exec 4<&- 2>/dev/null || true
  if [[ -n "${COORD_PID:-}" ]]; then
    kill "$COORD_PID" 2>/dev/null || true
    wait "$COORD_PID" 2>/dev/null || true
  fi
  rm -rf "$WORK_DIR" "${STAGE_PREFIX}"* 2>/dev/null || true
}
trap cleanup EXIT INT TERM

PG_DUMP_VERSION="$(pg_dump --version | head -n 1)"

# Inicia sessão coordenadora em REPEATABLE READ READ ONLY para exportar 1 único snapshot MVCC compartilhado
mkfifo "$WORK_DIR/coord.in" "$WORK_DIR/coord.out"
STDBUF_PREFIX=()
if command -v stdbuf >/dev/null 2>&1; then
  STDBUF_PREFIX=(stdbuf -oL)
fi
"${STDBUF_PREFIX[@]}" psql -X -q -v ON_ERROR_STOP=1 -At < "$WORK_DIR/coord.in" > "$WORK_DIR/coord.out" 2> "$WORK_DIR/coord.err" &
COORD_PID=$!

exec 3>"$WORK_DIR/coord.in"
exec 4<"$WORK_DIR/coord.out"

coord_query() {
  local sql="$1"
  local marker="__ESTUDO_END_$(node -e 'console.log(require("node:crypto").randomBytes(4).toString("hex"))')__"
  printf '%s\n\\echo %s\n' "$sql" "$marker" >&3
  local line
  while IFS= read -r line <&4; do
    if [[ "$line" == "$marker" ]]; then
      return 0
    fi
    printf '%s\n' "$line"
  done
  cat "$WORK_DIR/coord.err" >&2 || true
  die "Sessão coordenadora de snapshot encerrada inesperadamente"
}

SNAP_ID="$(coord_query "begin transaction isolation level repeatable read read only; select pg_export_snapshot();" | tail -n 1 | tr -d '[:space:]')"
[[ "$SNAP_ID" =~ ^[0-9A-Fa-f]+-[0-9A-Fa-f]+-[0-9]+$ ]] || {
  cat "$WORK_DIR/coord.err" >&2 || true
  die "Falha ao exportar snapshot compartilhado (pg_export_snapshot retornou: '${SNAP_ID}')"
}

PG_SERVER_VERSION="$(coord_query "show server_version;" | tail -n 1)"
PG_SERVER_NUM="$(coord_query "show server_version_num;" | tail -n 1 | tr -d '[:space:]')"
PG_SERVER_MAJOR="$((PG_SERVER_NUM / 10000))"

HAS_REQUIRED="$(coord_query "
  select count(*) from information_schema.tables
  where (table_schema = 'auth' and table_name in ('users', 'identities'))
     or (table_schema = 'public' and table_name in ('estudo_admins', 'estudo_bank_questions', 'estudo_student_states', 'estudo_student_state_versions'));
" | tail -n 1 | tr -d '[:space:]')"
[[ "$HAS_REQUIRED" == "6" ]] || die "Tabelas obrigatórias incompletas na origem (encontradas: $HAS_REQUIRED/6)"

HAS_MFA_FACTORS="$(coord_query "
  select count(*) from information_schema.tables
  where table_schema = 'auth' and table_name = 'mfa_factors';
" | tail -n 1 | tr -d '[:space:]')"

HAS_RECOVERY_STATE="$(coord_query "
  select count(*) from information_schema.tables
  where table_schema = 'public' and table_name = 'estudo_recovery_state';
" | tail -n 1 | tr -d '[:space:]')"

# 1) Reset de privilégios padrão (conforme documentação oficial Supabase)
cat > "$WORK_DIR/privileges.sql" <<'EOF'
-- Restaura privilégios padrão restritivos no schema public antes de aplicar schema.sql
-- (conforme documentação oficial Supabase "Restore a Platform Project to Self-Hosted").
alter default privileges for role postgres in schema public
  revoke all on tables from anon, authenticated, service_role;
alter default privileges for role postgres in schema public
  revoke all on sequences from anon, authenticated, service_role;
alter default privileges for role postgres in schema public
  revoke all on functions from anon, authenticated, service_role;
EOF

# 2) Dump do schema public NO MESMO SNAPSHOT MVCC ($SNAP_ID)
pg_dump --snapshot="$SNAP_ID" --schema=public --schema-only --no-owner --file="$WORK_DIR/schema.raw.sql"
[[ -s "$WORK_DIR/schema.raw.sql" ]] || die "schema.sql gerado vazio"
node -e '
  const fs = require("node:fs");
  let sql = fs.readFileSync(process.argv[1], "utf8");
  sql = sql.replace(/^CREATE SCHEMA public;\s*$/gm, "CREATE SCHEMA IF NOT EXISTS public;");
  sql = sql.replace(/^COMMENT ON SCHEMA public[\s\S]*?;\s*$/gm, (m) => "-- [omitido no restore] " + m.replace(/\n/g, " "));
  sql = sql.replace(/^ALTER\s+[^\n;]+\s+OWNER\s+TO\s+"?supabase_admin"?;\s*$/gm, (m) => "-- [omitido no restore] " + m);
  sql = sql.replace(/^ALTER DEFAULT PRIVILEGES FOR ROLE\s+"?supabase_admin"?[\s\S]*?;\s*$/gm, (m) => "-- [omitido no restore] " + m.replace(/\n/g, " "));
  fs.writeFileSync(process.argv[2], sql);
' "$WORK_DIR/schema.raw.sql" "$WORK_DIR/schema.sql"
rm -f "$WORK_DIR/schema.raw.sql"

# 3) Dump de dados NO MESMO SNAPSHOT MVCC ($SNAP_ID) — identidades Auth necessárias + dados públicos
DATA_TABLES=(
  --table=auth.users
  --table=auth.identities
  --table=public.estudo_admins
  --table=public.estudo_bank_questions
  --table=public.estudo_student_states
  --table=public.estudo_student_state_versions
)
if [[ "$HAS_MFA_FACTORS" == "1" ]]; then
  DATA_TABLES+=(--table=auth.mfa_factors)
fi
if [[ "$HAS_RECOVERY_STATE" == "1" ]]; then
  DATA_TABLES+=(--table=public.estudo_recovery_state)
fi

pg_dump --snapshot="$SNAP_ID" --data-only --format=plain --no-owner "${DATA_TABLES[@]}" --file="$WORK_DIR/data.sql"
[[ -s "$WORK_DIR/data.sql" ]] || die "data.sql gerado vazio"

# Trava de higiene: confirma que nenhuma tabela de sessão/token efêmero foi incluída
if grep -Eq '^COPY auth\.(sessions|refresh_tokens|mfa_challenges|one_time_tokens|flow_state) ' "$WORK_DIR/data.sql"; then
  die "Tabela proibida de sessão/token detectada em data.sql"
fi

# 4) Captura digests abrangentes e catálogo/políticas/ACLs NA MESMA TRANSAÇÃO COORDENADORA ($SNAP_ID)
MFA_COUNT_SQL="0::bigint"
MFA_DIGEST_SQL="'absent'"
if [[ "$HAS_MFA_FACTORS" == "1" ]]; then
  MFA_COUNT_SQL="(select count(*) from auth.mfa_factors)"
  MFA_DIGEST_SQL="coalesce((select md5(string_agg(id::text || '|' || user_id::text || '|' || coalesce(friendly_name,'') || '|' || factor_type::text || '|' || status::text, E'\\n' order by id)) from auth.mfa_factors), 'empty')"
fi

REC_GEN_SQL="null::text"
if [[ "$HAS_RECOVERY_STATE" == "1" ]]; then
  REC_GEN_SQL="(select recovery_generation::text from public.estudo_recovery_state where id = 1)"
fi

coord_query "
select jsonb_build_object(
  'has_mfa_factors', (${HAS_MFA_FACTORS} = 1),
  'has_recovery_state', (${HAS_RECOVERY_STATE} = 1),
  'pre_restore_recovery_generation', ${REC_GEN_SQL},
  'counts', jsonb_build_object(
    'auth_users', (select count(*) from auth.users),
    'auth_identities', (select count(*) from auth.identities),
    'auth_mfa_factors', ${MFA_COUNT_SQL},
    'estudo_admins', (select count(*) from public.estudo_admins),
    'estudo_bank_questions', (select count(*) from public.estudo_bank_questions),
    'estudo_student_states', (select count(*) from public.estudo_student_states),
    'estudo_student_state_versions', (select count(*) from public.estudo_student_state_versions)
  ),
  'digests', jsonb_build_object(
    'auth_users', coalesce((select md5(string_agg(
      id::text || '|' || coalesce(email,'') || '|' || coalesce(encrypted_password,'') || '|' ||
      coalesce(email_confirmed_at::text,'') || '|' || coalesce(raw_app_meta_data::text,'') || '|' ||
      coalesce(raw_user_meta_data::text,'') || '|' || coalesce(role,'') || '|' ||
      coalesce(aud,'') || '|' || coalesce(banned_until::text,'') || '|' || coalesce(deleted_at::text,''),
      E'\\n' order by id)) from auth.users), 'empty'),
    'auth_identities', coalesce((select md5(string_agg(
      id::text || '|' || user_id::text || '|' || provider || '|' || coalesce(provider_id,'') || '|' ||
      coalesce(identity_data::text,''),
      E'\\n' order by id)) from auth.identities), 'empty'),
    'auth_mfa_factors', ${MFA_DIGEST_SQL},
    'estudo_admins', coalesce((select md5(string_agg(user_id::text, E'\\n' order by user_id)) from public.estudo_admins), 'empty'),
    'estudo_bank_questions', coalesce((select md5(string_agg(id || '|' || origin || '|' || md5(question::text), E'\\n' order by id)) from public.estudo_bank_questions), 'empty'),
    'estudo_student_states', coalesce((select md5(string_agg(user_id::text || '|' || revision::text || '|' || md5(data::text), E'\\n' order by user_id)) from public.estudo_student_states), 'empty'),
    'estudo_student_state_versions', coalesce((select md5(string_agg(id::text || '|' || conflict_id::text || '|' || user_id::text || '|' || source || '|' || revision::text || '|' || md5(data::text), E'\\n' order by id)) from public.estudo_student_state_versions), 'empty')
  )
)::text;
" > "$WORK_DIR/restore-checks.json"

coord_query "
select jsonb_build_object(
  'public_tables', (
    select coalesce(jsonb_agg(jsonb_build_object(
      'table', c.relname,
      'rls', c.relrowsecurity,
      'force_rls', c.relforcerowsecurity,
      'anon_select', has_table_privilege('anon', c.oid, 'SELECT'),
      'anon_insert', has_table_privilege('anon', c.oid, 'INSERT'),
      'anon_update', has_table_privilege('anon', c.oid, 'UPDATE'),
      'anon_delete', has_table_privilege('anon', c.oid, 'DELETE'),
      'auth_select', has_table_privilege('authenticated', c.oid, 'SELECT'),
      'auth_insert', has_table_privilege('authenticated', c.oid, 'INSERT'),
      'auth_update', has_table_privilege('authenticated', c.oid, 'UPDATE'),
      'auth_delete', has_table_privilege('authenticated', c.oid, 'DELETE')
    ) order by c.relname), '[]'::jsonb)
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind = 'r'
  ),
  'public_policies', (
    select coalesce(jsonb_agg(jsonb_build_object(
      'table', p.tablename,
      'policy', p.policyname,
      'permissive', p.permissive,
      'roles', p.roles,
      'cmd', p.cmd,
      'qual', coalesce(p.qual, ''),
      'with_check', coalesce(p.with_check, '')
    ) order by p.tablename, p.policyname), '[]'::jsonb)
    from pg_policies p
    where p.schemaname = 'public'
  ),
  'public_functions', (
    select coalesce(jsonb_agg(jsonb_build_object(
      'signature', p.oid::regprocedure::text,
      'owner', pg_get_userbyid(p.proowner),
      'secdef', p.prosecdef,
      'config', coalesce(p.proconfig, array[]::text[]),
      'body_md5', md5(regexp_replace(trim(p.prosrc), '\\s+', ' ', 'g')),
      'public_exec', has_function_privilege('public', p.oid, 'EXECUTE'),
      'anon_exec', has_function_privilege('anon', p.oid, 'EXECUTE'),
      'auth_exec', has_function_privilege('authenticated', p.oid, 'EXECUTE')
    ) order by p.oid::regprocedure::text), '[]'::jsonb)
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.prokind = 'f'
  )
)::text;
" > "$WORK_DIR/catalog-checks.json"

# Encerra transação coordenadora com limpeza
printf 'commit;\n\\q\n' >&3
exec 3>&-
exec 4<&-
wait "$COORD_PID" || die "Sessão coordenadora retornou erro ao encerrar"
COORD_PID=""

# 5) Empacota e criptografa antes de escrever no diretório de saída (staging oculto)
tar -czf "$WORK_DIR/bundle.tar.gz" -C "$WORK_DIR" \
  privileges.sql schema.sql data.sql restore-checks.json catalog-checks.json

STAGE_AGE="${STAGE_PREFIX}.tar.gz.age"
STAGE_SHA="${STAGE_PREFIX}.sha256"
STAGE_MANIFEST="${STAGE_PREFIX}.manifest.json"
STAGE_LATEST="${STAGE_PREFIX}.latest"

age -r "$RECIPIENT" -o "$STAGE_AGE" "$WORK_DIR/bundle.tar.gz"
[[ -s "$STAGE_AGE" ]] || die "Arquivo criptografado gerado vazio"

CIPHER_SHA256="$(sha256sum "$STAGE_AGE" | awk '{print $1}')"
CIPHER_BYTES="$(wc -c < "$STAGE_AGE" | tr -d '[:space:]')"
FINAL_AGE="${ESTUDO_BACKUP_OUT_DIR}/${BASE_NAME}.tar.gz.age"
FINAL_SHA="${ESTUDO_BACKUP_OUT_DIR}/${BASE_NAME}.sha256"
FINAL_MANIFEST="${ESTUDO_BACKUP_OUT_DIR}/${BASE_NAME}.manifest.json"

printf '%s  %s\n' "$CIPHER_SHA256" "${BASE_NAME}.tar.gz.age" > "$STAGE_SHA"

# Manifesto externo estritamente sem dados pessoais
node -e '
  const fs = require("node:fs");
  const checks = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  const catalog = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
  const manifest = {
    format_version: 2,
    snapshot_mode: "shared-repeatable-read",
    created_at_utc: process.argv[3],
    label: process.argv[4],
    environment: process.argv[5],
    archive_file: process.argv[6],
    encryption: "age-v1",
    ciphertext_sha256: process.argv[7],
    ciphertext_bytes: Number(process.argv[8]),
    pg_server_version: process.argv[9],
    pg_server_major: Number(process.argv[10]),
    pg_dump_version: process.argv[11],
    has_recovery_state: Boolean(checks.has_recovery_state),
    excluded_auth_tables: [
      "auth.sessions",
      "auth.refresh_tokens",
      "auth.mfa_challenges",
      "auth.one_time_tokens",
      "auth.flow_state"
    ],
    aggregate_counts: {
      auth_users: checks.counts.auth_users,
      auth_identities: checks.counts.auth_identities,
      auth_mfa_factors: checks.counts.auth_mfa_factors,
      estudo_admins: checks.counts.estudo_admins,
      estudo_bank_questions: checks.counts.estudo_bank_questions,
      estudo_student_states: checks.counts.estudo_student_states,
      estudo_student_state_versions: checks.counts.estudo_student_state_versions,
      public_tables: catalog.public_tables.length,
      public_functions: catalog.public_functions.length,
      public_policies: catalog.public_policies.length
    }
  };
  fs.writeFileSync(process.argv[12], JSON.stringify(manifest, null, 2) + "\n");
' "$WORK_DIR/restore-checks.json" "$WORK_DIR/catalog-checks.json" \
  "$TS_UTC" "$LABEL" "$ENV_TAG" "${BASE_NAME}.tar.gz.age" \
  "$CIPHER_SHA256" "$CIPHER_BYTES" "$PG_SERVER_VERSION" "$PG_SERVER_MAJOR" \
  "$PG_DUMP_VERSION" "$STAGE_MANIFEST"

printf '%s\n' "${BASE_NAME}.tar.gz.age" > "$STAGE_LATEST"

# Promoção atômica serializada por lock (sem sobrescrever backups existentes nem publicar parcial)
promote() {
  [[ ! -e "$FINAL_AGE" && ! -e "$FINAL_SHA" && ! -e "$FINAL_MANIFEST" ]] || die "Colisão de nome detectada no destino"
  mv -n "$STAGE_AGE" "$FINAL_AGE"
  mv -n "$STAGE_SHA" "$FINAL_SHA"
  mv -n "$STAGE_MANIFEST" "$FINAL_MANIFEST"
  mv -f "$STAGE_LATEST" "${ESTUDO_BACKUP_OUT_DIR}/LATEST.txt"
}

if command -v flock >/dev/null 2>&1; then
  exec 9>"${ESTUDO_BACKUP_OUT_DIR}/.estudo-backup.lock"
  flock -x 9
  promote
  flock -u 9
  exec 9>&-
else
  promote
fi

echo "PASS [backup-export]: ${BASE_NAME}.tar.gz.age (${CIPHER_BYTES} B, snapshot=shared-repeatable-read, sha256=${CIPHER_SHA256:0:16}...)"
