#!/usr/bin/env bash
# Exportação lógica consistente e criptografada (age) do ESTUDO — Bloco S2.
# - Credenciais entram exclusivamente via variáveis de ambiente (nunca via argv).
# - Dump de dados em transação única (REPEATABLE READ) de auth.users, auth.identities,
#   auth.mfa_factors (se existir) e tabelas public.estudo_*; exclui explicitamente
#   auth.sessions, auth.refresh_tokens, auth.mfa_challenges, auth.one_time_tokens e auth.flow_state.
# - Falha fechada e promoção atômica: erros ou interrupções jamais removem o último backup válido.
set -euo pipefail
umask 077

die() {
  echo "ERRO [backup-export]: $*" >&2
  exit 1
}

require_cmd() {
  command -v "$1" >/dev/null 2>&1 || die "Ferramenta obrigatória ausente: $1"
}

for cmd in pg_dump psql age tar gzip sha256sum node; do
  require_cmd "$cmd"
done

: "${ESTUDO_BACKUP_DB_URL:?Defina ESTUDO_BACKUP_DB_URL no ambiente (nunca em argumentos de linha de comando)}"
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

mkdir -p "$ESTUDO_BACKUP_OUT_DIR"
chmod 700 "$ESTUDO_BACKUP_OUT_DIR" || true

WORK_DIR="$(mktemp -d)"
chmod 700 "$WORK_DIR"
TS_UTC="$(date -u +%Y%m%dT%H%M%SZ)"
BASE_NAME="estudo-backup-${TS_UTC}-${LABEL}"
STAGE_PREFIX="${ESTUDO_BACKUP_OUT_DIR}/.tmp-${BASE_NAME}-$$"

cleanup() {
  rm -rf "$WORK_DIR" "${STAGE_PREFIX}"* 2>/dev/null || true
}
trap cleanup EXIT INT TERM

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# Extrai componentes da URI para variáveis PG* sem expor senha em argv/ps/logs
eval "$(node "$SCRIPT_DIR/parse-db-url.cjs" ESTUDO_BACKUP_DB_URL)" || die "ESTUDO_BACKUP_DB_URL inválida"
unset ESTUDO_BACKUP_DB_URL

PG_DUMP_VERSION="$(pg_dump --version | head -n 1)"
PG_SERVER_VERSION="$(psql -X -v ON_ERROR_STOP=1 -At -c "show server_version;")" || die "Falha ao conectar no PostgreSQL de origem"
PG_SERVER_NUM="$(psql -X -v ON_ERROR_STOP=1 -At -c "show server_version_num;")"
PG_SERVER_MAJOR="$((PG_SERVER_NUM / 10000))"

# Verifica presença das tabelas obrigatórias
HAS_REQUIRED="$(psql -X -v ON_ERROR_STOP=1 -At -c "
  select count(*) from information_schema.tables
  where (table_schema = 'auth' and table_name in ('users', 'identities'))
     or (table_schema = 'public' and table_name in ('estudo_admins', 'estudo_bank_questions', 'estudo_student_states', 'estudo_student_state_versions'));
")"
[[ "$HAS_REQUIRED" == "6" ]] || die "Tabelas obrigatórias incompletas na origem (encontradas: $HAS_REQUIRED/6)"

HAS_MFA_FACTORS="$(psql -X -v ON_ERROR_STOP=1 -At -c "
  select count(*) from information_schema.tables
  where table_schema = 'auth' and table_name = 'mfa_factors';
")"

# 1) Reset de privilégios padrão (conforme documentação oficial Supabase para restauração segura)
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

# 2) Dump do schema public (tabelas, constraints, índices, RLS, policies, RPCs e ACLs explícitas)
pg_dump --schema=public --schema-only --no-owner --file="$WORK_DIR/schema.raw.sql"
[[ -s "$WORK_DIR/schema.raw.sql" ]] || die "schema.sql gerado vazio"
# Normaliza declarações gerenciadas do schema public / supabase_admin para restauração limpa como role postgres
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

# 3) Dump transacional único (REPEATABLE READ) de identidades Auth necessárias + dados públicos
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

pg_dump --data-only --format=plain --no-owner "${DATA_TABLES[@]}" --file="$WORK_DIR/data.sql"
[[ -s "$WORK_DIR/data.sql" ]] || die "data.sql gerado vazio"

# Trava de higiene: confirma que nenhuma tabela de sessão/token efêmero foi incluída
if grep -Eq '^COPY auth\.(sessions|refresh_tokens|mfa_challenges|one_time_tokens|flow_state) ' "$WORK_DIR/data.sql"; then
  die "Tabela proibida de sessão/token detectada em data.sql"
fi

# 4) Captura snapshot consistente de verificações (apenas dentro do arquivo criptografado)
psql -X -q -v ON_ERROR_STOP=1 -At > "$WORK_DIR/restore-checks.json" <<'SQL'
begin transaction isolation level repeatable read read only;
select jsonb_build_object(
  'counts', jsonb_build_object(
    'auth_users', (select count(*) from auth.users),
    'auth_identities', (select count(*) from auth.identities),
    'estudo_admins', (select count(*) from public.estudo_admins),
    'estudo_bank_questions', (select count(*) from public.estudo_bank_questions),
    'estudo_student_states', (select count(*) from public.estudo_student_states),
    'estudo_student_state_versions', (select count(*) from public.estudo_student_state_versions)
  ),
  'digests', jsonb_build_object(
    'auth_users', coalesce((select md5(string_agg(id::text || '|' || coalesce(email,'') || '|' || coalesce(encrypted_password,''), E'\n' order by id)) from auth.users), 'empty'),
    'auth_identities', coalesce((select md5(string_agg(id::text || '|' || user_id::text || '|' || provider, E'\n' order by id)) from auth.identities), 'empty'),
    'estudo_admins', coalesce((select md5(string_agg(user_id::text, E'\n' order by user_id)) from public.estudo_admins), 'empty'),
    'estudo_bank_questions', coalesce((select md5(string_agg(id || '|' || origin || '|' || md5(question::text), E'\n' order by id)) from public.estudo_bank_questions), 'empty'),
    'estudo_student_states', coalesce((select md5(string_agg(user_id::text || '|' || revision::text || '|' || md5(data::text), E'\n' order by user_id)) from public.estudo_student_states), 'empty'),
    'estudo_student_state_versions', coalesce((select md5(string_agg(id::text || '|' || conflict_id::text || '|' || user_id::text || '|' || source || '|' || revision::text || '|' || md5(data::text), E'\n' order by id)) from public.estudo_student_state_versions), 'empty')
  )
)::text;
commit;
SQL

psql -X -q -v ON_ERROR_STOP=1 -At > "$WORK_DIR/catalog-checks.json" <<'SQL'
select jsonb_build_object(
  'public_tables', (
    select coalesce(jsonb_agg(jsonb_build_object(
      'table', c.relname,
      'rls', c.relrowsecurity,
      'anon_select', has_table_privilege('anon', c.oid, 'SELECT'),
      'auth_select', has_table_privilege('authenticated', c.oid, 'SELECT'),
      'auth_insert', has_table_privilege('authenticated', c.oid, 'INSERT'),
      'auth_update', has_table_privilege('authenticated', c.oid, 'UPDATE'),
      'auth_delete', has_table_privilege('authenticated', c.oid, 'DELETE')
    ) order by c.relname), '[]'::jsonb)
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind = 'r'
  ),
  'public_functions', (
    select coalesce(jsonb_agg(jsonb_build_object(
      'signature', p.oid::regprocedure::text,
      'secdef', p.prosecdef,
      'config', coalesce(p.proconfig, array[]::text[]),
      'body_md5', md5(regexp_replace(trim(p.prosrc), '\s+', ' ', 'g')),
      'public_exec', has_function_privilege('public', p.oid, 'EXECUTE'),
      'anon_exec', has_function_privilege('anon', p.oid, 'EXECUTE'),
      'auth_exec', has_function_privilege('authenticated', p.oid, 'EXECUTE')
    ) order by p.oid::regprocedure::text), '[]'::jsonb)
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.prokind = 'f'
  ),
  'policy_count', (
    select count(*) from pg_policies where schemaname = 'public'
  )
)::text;
SQL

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

# Manifesto externo estritamente sem dados pessoais (somente contagens agregadas e metadados técnicos)
node -e '
  const fs = require("node:fs");
  const checks = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  const catalog = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
  const manifest = {
    format_version: 1,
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
      estudo_admins: checks.counts.estudo_admins,
      estudo_bank_questions: checks.counts.estudo_bank_questions,
      estudo_student_states: checks.counts.estudo_student_states,
      estudo_student_state_versions: checks.counts.estudo_student_state_versions,
      public_tables: catalog.public_tables.length,
      public_functions: catalog.public_functions.length,
      public_policies: catalog.policy_count
    }
  };
  fs.writeFileSync(process.argv[12], JSON.stringify(manifest, null, 2) + "\n");
' "$WORK_DIR/restore-checks.json" "$WORK_DIR/catalog-checks.json" \
  "$TS_UTC" "$LABEL" "$ENV_TAG" "${BASE_NAME}.tar.gz.age" \
  "$CIPHER_SHA256" "$CIPHER_BYTES" "$PG_SERVER_VERSION" "$PG_SERVER_MAJOR" \
  "$PG_DUMP_VERSION" "$STAGE_MANIFEST"

printf '%s\n' "${BASE_NAME}.tar.gz.age" > "$STAGE_LATEST"

# Promoção atômica (somente após conclusão integral sem erros)
mv "$STAGE_AGE" "$FINAL_AGE"
mv "$STAGE_SHA" "$FINAL_SHA"
mv "$STAGE_MANIFEST" "$FINAL_MANIFEST"
mv "$STAGE_LATEST" "${ESTUDO_BACKUP_OUT_DIR}/LATEST.txt"

echo "PASS [backup-export]: ${BASE_NAME}.tar.gz.age (${CIPHER_BYTES} B, sha256=${CIPHER_SHA256:0:16}...)"
