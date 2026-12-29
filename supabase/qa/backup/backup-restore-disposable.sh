#!/usr/bin/env bash
# Restauração controlada EXCLUSIVAMENTE em instância local descartável — Bloco S2.
# Trava tripla de destino:
#   1) Host estritamente loopback (127.0.0.1 ou localhost) — bloqueia qualquer host remoto.
#   2) Confirmação explícita ESTUDO_RESTORE_CONFIRM_DISPOSABLE=YES_DISPOSABLE_ONLY.
#   3) Sentinela única _estudo_disposable_restore_target.marker gravada na instância descartável
#      E zero linhas em auth.users + zero tabelas public.estudo_* (impede sobrescrever até outra instância local).
set -euo pipefail
umask 077

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

die() {
  echo "ERRO [backup-restore-disposable]: $*" >&2
  exit 1
}

for cmd in psql age tar gzip sha256sum node; do
  command -v "$cmd" >/dev/null 2>&1 || die "Ferramenta obrigatória ausente: $cmd"
done

ARCHIVE="${1:-}"
[[ -n "$ARCHIVE" ]] || die "Uso: backup-restore-disposable.sh <arquivo.tar.gz.age>"
: "${ESTUDO_RESTORE_DB_URL:?Defina ESTUDO_RESTORE_DB_URL no ambiente}"
: "${ESTUDO_BACKUP_AGE_IDENTITY_FILE:?Defina ESTUDO_BACKUP_AGE_IDENTITY_FILE no ambiente}"
[[ "${ESTUDO_RESTORE_CONFIRM_DISPOSABLE:-}" == "YES_DISPOSABLE_ONLY" ]] || die "Confirmação explícita ausente: ESTUDO_RESTORE_CONFIRM_DISPOSABLE=YES_DISPOSABLE_ONLY"
EXPECTED_SENTINEL="${ESTUDO_RESTORE_EXPECTED_SENTINEL:-}"
[[ "$EXPECTED_SENTINEL" =~ ^[a-zA-Z0-9_-]{8,128}$ ]] || die "ESTUDO_RESTORE_EXPECTED_SENTINEL ausente ou inválido"

# Trava 1: host estritamente local (bloqueia Supabase hospedado e qualquer host externo)
eval "$(node -e '
  const raw = process.env.ESTUDO_RESTORE_DB_URL;
  let u;
  try { u = new URL(raw); } catch { process.exit(2); }
  if (!["postgres:", "postgresql:"].includes(u.protocol)) process.exit(3);
  const host = (u.hostname || "").toLowerCase();
  if (host !== "127.0.0.1" && host !== "localhost") {
    console.error("DESTINO RECUSADO: host não-loopback (" + host + ")");
    process.exit(4);
  }
  const q = (s) => "'"'"'" + String(s).replace(/'\''/g, "'\''\\'\'''\''") + "'"'"'";
  const db = decodeURIComponent((u.pathname || "/postgres").replace(/^\/+/, "") || "postgres");
  console.log("export PGHOST=" + q(host));
  console.log("export PGPORT=" + q(u.port || "5432"));
  console.log("export PGUSER=" + q(decodeURIComponent(u.username || "postgres")));
  console.log("export PGDATABASE=" + q(db));
  console.log("export PGPASSWORD=" + q(decodeURIComponent(u.password || "")));
')" || die "ESTUDO_RESTORE_DB_URL recusada pela trava de segurança"
unset ESTUDO_RESTORE_DB_URL

# Trava 2: verifica identidade única da instância descartável (sentinela) antes de tocar qualquer dado
FOUND_SENTINEL="$(psql -X -v ON_ERROR_STOP=1 -At -c "
  select sentinel from _estudo_disposable_restore_target.marker limit 2;
" 2>/dev/null || true)"
[[ "$FOUND_SENTINEL" == "$EXPECTED_SENTINEL" ]] || die "Sentinela descartável divergente ou ausente no destino; restauração abortada para proteger outras instâncias"

# Trava 3: exige instância de destino limpa (0 usuários em auth.users e 0 tabelas public.estudo_*)
TARGET_USERS="$(psql -X -v ON_ERROR_STOP=1 -At -c "select count(*) from auth.users;")"
[[ "$TARGET_USERS" == "0" ]] || die "Destino não está vazio (auth.users=$TARGET_USERS); restauração abortada"

TARGET_APP_TABLES="$(psql -X -v ON_ERROR_STOP=1 -At -c "
  select count(*) from information_schema.tables
  where table_schema = 'public' and table_name like 'estudo_%';
")"
[[ "$TARGET_APP_TABLES" == "0" ]] || die "Destino já possui tabelas public.estudo_* ($TARGET_APP_TABLES); restauração abortada"

now_ms() { node -e 'console.log(Date.now())'; }
T_START="$(now_ms)"

# 1) Verificação prévia obrigatória (ciphertext + manifesto + descriptografia)
"$SCRIPT_DIR/backup-verify.sh" "$ARCHIVE" --identity "$ESTUDO_BACKUP_AGE_IDENTITY_FILE"
T_VERIFIED="$(now_ms)"

WORK_DIR="$(mktemp -d)"
chmod 700 "$WORK_DIR"
trap 'rm -rf "$WORK_DIR" 2>/dev/null || true' EXIT INT TERM

age -d -i "$ESTUDO_BACKUP_AGE_IDENTITY_FILE" -o "$WORK_DIR/bundle.tar.gz" "$ARCHIVE"
tar -xzf "$WORK_DIR/bundle.tar.gz" -C "$WORK_DIR"

# 2) Restauração atômica em transação única
psql -X --single-transaction -v ON_ERROR_STOP=1 \
  -f "$WORK_DIR/privileges.sql" \
  -f "$WORK_DIR/schema.sql" \
  -c "set local session_replication_role = replica;" \
  -f "$WORK_DIR/data.sql" \
  -c "set local session_replication_role = origin;" \
  -c "delete from auth.refresh_tokens; delete from auth.sessions;" \
  -c "drop schema _estudo_disposable_restore_target cascade;" >/dev/null

T_SQL_DONE="$(now_ms)"

# 3) Verificação pós-restauração: dados exatos, sessões zeradas, catálogo, RLS e ACLs
psql -X -v ON_ERROR_STOP=1 -At > "$WORK_DIR/post-restore-checks.json" <<'SQL'
select jsonb_build_object(
  'counts', jsonb_build_object(
    'auth_users', (select count(*) from auth.users),
    'auth_identities', (select count(*) from auth.identities),
    'auth_sessions', (select count(*) from auth.sessions),
    'auth_refresh_tokens', (select count(*) from auth.refresh_tokens),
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
SQL

psql -X -v ON_ERROR_STOP=1 -At > "$WORK_DIR/post-catalog-checks.json" <<'SQL'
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

node -e '
  const assert = require("node:assert/strict");
  const fs = require("node:fs");
  const expData = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  const gotData = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
  const expCat = JSON.parse(fs.readFileSync(process.argv[3], "utf8"));
  const gotCat = JSON.parse(fs.readFileSync(process.argv[4], "utf8"));

  assert.equal(gotData.counts.auth_sessions, 0, "auth.sessions deve estar vazio após restauração");
  assert.equal(gotData.counts.auth_refresh_tokens, 0, "auth.refresh_tokens deve estar vazio após restauração");
  for (const k of Object.keys(expData.counts)) {
    assert.equal(gotData.counts[k], expData.counts[k], "Contagem divergente em " + k);
  }
  assert.deepEqual(gotData.digests, expData.digests, "Digests de conteúdo divergiram após restauração");
  assert.deepEqual(gotCat, expCat, "Catálogo/RLS/funções/ACLs divergiram após restauração");
' "$WORK_DIR/restore-checks.json" "$WORK_DIR/post-restore-checks.json" \
  "$WORK_DIR/catalog-checks.json" "$WORK_DIR/post-catalog-checks.json"

T_END="$(now_ms)"
echo "PASS [backup-restore-disposable]: dados, catálogo, RLS, 8 RPCs e ACLs idênticos à origem (verify_ms=$((T_VERIFIED - T_START)), restore_sql_ms=$((T_SQL_DONE - T_VERIFIED)), post_check_ms=$((T_END - T_SQL_DONE)), total_ms=$((T_END - T_START)))."
