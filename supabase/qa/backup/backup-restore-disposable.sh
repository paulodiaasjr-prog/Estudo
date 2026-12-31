#!/usr/bin/env bash
# Restauração controlada EXCLUSIVAMENTE em instância local descartável — Bloco S2b.
# Trava quádrupla fail-closed:
#   1) Sanitiza todas as variáveis PG* herdadas (incluindo PGHOSTADDR) e valida URI ANTES do eval.
#   2) Host estritamente loopback (127.0.0.1 ou localhost) + confirmação YES_DISPOSABLE_ONLY.
#   3) Sentinela única _estudo_disposable_restore_target.marker + auth.users=0 + 0 tabelas public.estudo_*
#      verificadas tanto antes quanto DENTRO da transação atômica de escrita (sem janela TOCTOU).
#   4) Pós-restauração valida integridade referencial (FKs após replica mode), digests completos de Auth/MFA/public,
#      políticas RLS completas, ACLs reais, rotação de recovery_generation (se presente) e auth.sessions/refresh_tokens=0.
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

# Sanitiza TODAS as variáveis libpq herdadas antes de qualquer validação
unset PGHOST PGHOSTADDR PGPORT PGDATABASE PGUSER PGPASSWORD PGPASSFILE PGSERVICE PGSERVICEFILE \
  PGOPTIONS PGSSLMODE PGSSLROOTCERT PGSSLCERT PGSSLKEY PGSSLCRL PGSSLCRLDIR PGCHANNELBINDING \
  PGCONNECT_TIMEOUT PGCLIENTENCODING PGAPPNAME PGSSLMINPROTOCOLVERSION PGSSLMAXPROTOCOLVERSION

ARCH_ARG="${1:-}"
ARCHIVE="$ARCH_ARG"
[[ -n "$ARCHIVE" ]] || die "Uso: backup-restore-disposable.sh <arquivo.tar.gz.age>"
if [[ -n "${ESTUDO_RESTORE_DB_URL_FILE:-}" ]]; then
  [[ -f "$ESTUDO_RESTORE_DB_URL_FILE" && -r "$ESTUDO_RESTORE_DB_URL_FILE" ]] || die "ESTUDO_RESTORE_DB_URL_FILE ausente ou ilegível"
  node -e 'const m=require("node:fs").statSync(process.argv[1]).mode & 0o077; if(m!==0) process.exit(1);' "$ESTUDO_RESTORE_DB_URL_FILE" \
    || die "ESTUDO_RESTORE_DB_URL_FILE deve ter permissão restrita (chmod 600 ou 400)"
  ESTUDO_RESTORE_DB_URL="$(grep -Ev '^\s*(#|$)' "$ESTUDO_RESTORE_DB_URL_FILE" | head -n 1 | tr -d '\r\n')"
  export ESTUDO_RESTORE_DB_URL
fi
: "${ESTUDO_RESTORE_DB_URL:?Defina ESTUDO_RESTORE_DB_URL ou ESTUDO_RESTORE_DB_URL_FILE no ambiente}"
: "${ESTUDO_BACKUP_AGE_IDENTITY_FILE:?Defina ESTUDO_BACKUP_AGE_IDENTITY_FILE no ambiente}"
[[ "${ESTUDO_RESTORE_CONFIRM_DISPOSABLE:-}" == "YES_DISPOSABLE_ONLY" ]] || die "Confirmação explícita ausente: ESTUDO_RESTORE_CONFIRM_DISPOSABLE=YES_DISPOSABLE_ONLY"
EXPECTED_SENTINEL="${ESTUDO_RESTORE_EXPECTED_SENTINEL:-}"
[[ "$EXPECTED_SENTINEL" =~ ^[a-zA-Z0-9_-]{8,128}$ ]] || die "ESTUDO_RESTORE_EXPECTED_SENTINEL ausente ou inválido"

# Trava de staging em RAM (fail-closed antes de conectar ou descriptografar)
if [[ -n "${ESTUDO_BACKUP_TMP_ROOT:-}" ]]; then
  TMP_ROOT="$ESTUDO_BACKUP_TMP_ROOT"
elif [[ -d /dev/shm && -w /dev/shm ]]; then
  TMP_ROOT="/dev/shm"
else
  TMP_ROOT=""
fi
[[ -n "$TMP_ROOT" && -d "$TMP_ROOT" && -w "$TMP_ROOT" ]] || die "Staging em RAM (/dev/shm) indisponível para restauração"
FS_TYPE="$(stat -f -c %T "$TMP_ROOT" 2>/dev/null || df -T "$TMP_ROOT" 2>/dev/null | awk 'NR==2{print $2}' || echo unknown)"
if [[ "$FS_TYPE" != "tmpfs" && "$FS_TYPE" != "ramfs" ]]; then
  [[ "${ESTUDO_BACKUP_ALLOW_DISK_TMP:-}" == "YES_ENCRYPTED_DISK_ONLY" ]] \
    || die "Staging de restauração em disco ($TMP_ROOT, fs=$FS_TYPE) bloqueado (fail-closed). Use /dev/shm (tmpfs) ou ESTUDO_BACKUP_ALLOW_DISK_TMP=YES_ENCRYPTED_DISK_ONLY"
fi

# Trava 1: validação fail-closed da URI ANTES de qualquer chamada ao banco (captura exit code antes do eval!)
PG_EXPORTS="$(node "$SCRIPT_DIR/parse-db-url.cjs" ESTUDO_RESTORE_DB_URL --loopback-only)" || die "ESTUDO_RESTORE_DB_URL recusada pela trava de segurança"
[[ -n "$PG_EXPORTS" ]] || die "Saída vazia do parser de URI"
eval "$PG_EXPORTS"
unset ESTUDO_RESTORE_DB_URL PG_EXPORTS

# Trava 2 (fast-fail pré-descriptografia): verifica sentinela e destino limpo
FOUND_SENTINEL="$(psql -X -q -v ON_ERROR_STOP=1 -At -c "
  select sentinel from _estudo_disposable_restore_target.marker limit 2;
" 2>/dev/null || true)"
[[ "$FOUND_SENTINEL" == "$EXPECTED_SENTINEL" ]] || die "Sentinela descartável divergente ou ausente no destino; restauração abortada para proteger outras instâncias"

TARGET_USERS="$(psql -X -q -v ON_ERROR_STOP=1 -At -c "select count(*) from auth.users;")"
[[ "$TARGET_USERS" == "0" ]] || die "Destino não está vazio (auth.users=$TARGET_USERS); restauração abortada"

TARGET_APP_TABLES="$(psql -X -q -v ON_ERROR_STOP=1 -At -c "
  select count(*) from information_schema.tables
  where table_schema = 'public' and table_name like 'estudo_%';
")"
[[ "$TARGET_APP_TABLES" == "0" ]] || die "Destino já possui tabelas public.estudo_* ($TARGET_APP_TABLES); restauração abortada"

now_ms() { node -e 'console.log(Date.now())'; }
T_START="$(now_ms)"

# 1) Verificação prévia obrigatória (ciphertext + manifesto + descriptografia)
"$SCRIPT_DIR/backup-verify.sh" "$ARCHIVE" --identity "$ESTUDO_BACKUP_AGE_IDENTITY_FILE"
T_VERIFIED="$(now_ms)"

WORK_DIR="$(mktemp -d "${TMP_ROOT}/estudo-rst-XXXXXX")"
chmod 700 "$WORK_DIR"
trap 'rm -rf "$WORK_DIR" 2>/dev/null || true' EXIT INT TERM

age -d -i "$ESTUDO_BACKUP_AGE_IDENTITY_FILE" -o "$WORK_DIR/bundle.tar.gz" "$ARCHIVE"
tar -xzf "$WORK_DIR/bundle.tar.gz" -C "$WORK_DIR"

# Trava 3 (dentro da transação atômica de escrita — elimina TOCTOU) + validação FK pós-replica
cat > "$WORK_DIR/in-tx-guard.sql" <<SQL
do \$\$
declare
  v_sent text;
  v_users bigint;
  v_tables bigint;
begin
  select sentinel into strict v_sent from _estudo_disposable_restore_target.marker;
  if v_sent <> '${EXPECTED_SENTINEL}' then
    raise exception 'Sentinela divergente dentro da transação de restauração';
  end if;
  select count(*) into v_users from auth.users;
  if v_users <> 0 then
    raise exception 'auth.users não está vazio dentro da transação (%)', v_users;
  end if;
  select count(*) into v_tables from information_schema.tables
  where table_schema = 'public' and table_name like 'estudo_%';
  if v_tables <> 0 then
    raise exception 'Tabelas public.estudo_* já existem dentro da transação (%)', v_tables;
  end if;
end \$\$;
SQL

cat > "$WORK_DIR/post-copy-integrity.sql" <<'SQL'
set local session_replication_role = origin;
delete from auth.refresh_tokens;
delete from auth.sessions;

-- Se estudo_recovery_state existir (candidato S2), rotaciona duravelmente a geração de recuperação
do $$
begin
  if to_regclass('public.estudo_recovery_state') is not null then
    update public.estudo_recovery_state
      set recovery_generation = gen_random_uuid(), restored_at = now()
    where id = 1;
  end if;
end $$;

-- Verificação explícita de integridade referencial após carga com session_replication_role = replica
do $$
declare
  orphans bigint;
begin
  select count(*) into orphans from auth.identities i
  where not exists (select 1 from auth.users u where u.id = i.user_id);
  if orphans > 0 then raise exception 'Integridade referencial violada: % órfãos em auth.identities', orphans; end if;

  if to_regclass('auth.mfa_factors') is not null then
    select count(*) into orphans from auth.mfa_factors m
    where not exists (select 1 from auth.users u where u.id = m.user_id);
    if orphans > 0 then raise exception 'Integridade referencial violada: % órfãos em auth.mfa_factors', orphans; end if;
  end if;

  select count(*) into orphans from public.estudo_admins a
  where not exists (select 1 from auth.users u where u.id = a.user_id);
  if orphans > 0 then raise exception 'Integridade referencial violada: % órfãos em public.estudo_admins', orphans; end if;

  select count(*) into orphans from public.estudo_student_states s
  where not exists (select 1 from auth.users u where u.id = s.user_id);
  if orphans > 0 then raise exception 'Integridade referencial violada: % órfãos em public.estudo_student_states', orphans; end if;

  select count(*) into orphans from public.estudo_student_state_versions v
  where not exists (select 1 from auth.users u where u.id = v.user_id);
  if orphans > 0 then raise exception 'Integridade referencial violada: % órfãos em public.estudo_student_state_versions', orphans; end if;
end $$;

drop schema _estudo_disposable_restore_target cascade;
SQL

# 2) Restauração atômica em transação única
psql -X -q --single-transaction -v ON_ERROR_STOP=1 \
  -f "$WORK_DIR/in-tx-guard.sql" \
  -f "$WORK_DIR/privileges.sql" \
  -f "$WORK_DIR/schema.sql" \
  -c "set local session_replication_role = replica;" \
  -f "$WORK_DIR/data.sql" \
  -f "$WORK_DIR/post-copy-integrity.sql" >/dev/null

T_SQL_DONE="$(now_ms)"

# 3) Verificação pós-restauração abrangente: dados, identidades/MFA, políticas RLS completas, ACLs e geração
HAS_MFA="$(psql -X -q -v ON_ERROR_STOP=1 -At -c "select count(*) from information_schema.tables where table_schema='auth' and table_name='mfa_factors';")"
HAS_REC="$(psql -X -q -v ON_ERROR_STOP=1 -At -c "select count(*) from information_schema.tables where table_schema='public' and table_name='estudo_recovery_state';")"

MFA_COUNT_SQL="0::bigint"
MFA_DIGEST_SQL="'absent'"
if [[ "$HAS_MFA" == "1" ]]; then
  MFA_COUNT_SQL="(select count(*) from auth.mfa_factors)"
  MFA_DIGEST_SQL="coalesce((select md5(string_agg(id::text || '|' || user_id::text || '|' || coalesce(friendly_name,'') || '|' || factor_type::text || '|' || status::text, E'\\n' order by id)) from auth.mfa_factors), 'empty')"
fi
REC_GEN_SQL="null::text"
if [[ "$HAS_REC" == "1" ]]; then
  REC_GEN_SQL="(select recovery_generation::text from public.estudo_recovery_state where id = 1)"
fi

psql -X -q -v ON_ERROR_STOP=1 -At > "$WORK_DIR/post-restore-checks.json" <<SQL
select jsonb_build_object(
  'has_mfa_factors', (${HAS_MFA} = 1),
  'has_recovery_state', (${HAS_REC} = 1),
  'post_restore_recovery_generation', ${REC_GEN_SQL},
  'counts', jsonb_build_object(
    'auth_users', (select count(*) from auth.users),
    'auth_identities', (select count(*) from auth.identities),
    'auth_mfa_factors', ${MFA_COUNT_SQL},
    'auth_sessions', (select count(*) from auth.sessions),
    'auth_refresh_tokens', (select count(*) from auth.refresh_tokens),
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
SQL

psql -X -q -v ON_ERROR_STOP=1 -At > "$WORK_DIR/post-catalog-checks.json" <<'SQL'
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
      'body_md5', md5(regexp_replace(trim(p.prosrc), '\s+', ' ', 'g')),
      'public_exec', has_function_privilege('public', p.oid, 'EXECUTE'),
      'anon_exec', has_function_privilege('anon', p.oid, 'EXECUTE'),
      'auth_exec', has_function_privilege('authenticated', p.oid, 'EXECUTE')
    ) order by p.oid::regprocedure::text), '[]'::jsonb)
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.prokind = 'f'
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
  assert.deepEqual(gotCat, expCat, "Catálogo/políticas RLS/funções/ACLs divergiram após restauração");
  if (expData.has_recovery_state) {
    assert.ok(gotData.post_restore_recovery_generation, "recovery_generation ausente após restauração");
    assert.notEqual(
      gotData.post_restore_recovery_generation,
      expData.pre_restore_recovery_generation,
      "recovery_generation deveria ter sido rotacionada na restauração"
    );
  }
' "$WORK_DIR/restore-checks.json" "$WORK_DIR/post-restore-checks.json" \
  "$WORK_DIR/catalog-checks.json" "$WORK_DIR/post-catalog-checks.json"

T_END="$(now_ms)"
echo "PASS [backup-restore-disposable]: dados, FKs, políticas RLS, catálogo, RPCs, ACLs e geração validados (verify_ms=$((T_VERIFIED - T_START)), restore_sql_ms=$((T_SQL_DONE - T_VERIFIED)), post_check_ms=$((T_END - T_SQL_DONE)), total_ms=$((T_END - T_START)))."
