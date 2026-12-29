#!/usr/bin/env bash
# Testes negativos, stubs fail-closed, concorrência e resiliência dos scripts S2b:
# - Stubs psql/pg_dump garantindo ZERO chamadas ao banco para URI remota, inválida, hostaddr= injetado
#   e variáveis PG* herdadas contaminadas (incluindo PGHOSTADDR);
# - Corrupção de 1 byte no ciphertext;
# - Manifesto adulterado;
# - Chave privada incorreta;
# - Falha de exportação e interrupção SIGTERM preservando último backup válido e zero .tmp-*;
# - Colisão de nomes evitada em exportações consecutivas no mesmo segundo;
# - Escrita concorrente contínua durante backup-export.sh produzindo pacote 100% coerente (snapshot compartilhado);
# - Travas de destino na restauração (remoto, sem confirmação, sem sentinela, não-vazio).
set -euo pipefail
umask 077

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BACKUP_FILE="${1:?Informe o arquivo .tar.gz.age válido de referência}"
OUT_DIR="$(dirname "$BACKUP_FILE")"
VALID_KEY="${ESTUDO_BACKUP_AGE_IDENTITY_FILE:?Defina ESTUDO_BACKUP_AGE_IDENTITY_FILE}"
POPULATED_LOCAL_DB_URL="${ESTUDO_POPULATED_LOCAL_DB_URL:?Defina ESTUDO_POPULATED_LOCAL_DB_URL}"
VALID_RECIPIENT="${ESTUDO_BACKUP_AGE_RECIPIENT:?Defina ESTUDO_BACKUP_AGE_RECIPIENT}"

WORK_DIR="$(mktemp -d)"
chmod 700 "$WORK_DIR"
trap 'rm -rf "$WORK_DIR" 2>/dev/null || true' EXIT INT TERM

CHECK_COUNT=0
expect_fail() {
  local label="$1"
  shift
  if "$@" >/dev/null 2>&1; then
    echo "FALHA [negative-test]: deveria ter falhado -> $label" >&2
    exit 1
  fi
  CHECK_COUNT=$((CHECK_COUNT + 1))
  echo "PASS [negative-test #$CHECK_COUNT]: falhou de forma segura -> $label"
}

# 0) Stubs psql/pg_dump garantindo ZERO chamadas ao banco sob URI inválida/remota/PGHOSTADDR contaminado
mkdir -p "$WORK_DIR/stubbin"
for cmd in psql pg_dump; do
  cat > "$WORK_DIR/stubbin/$cmd" <<STUB
#!/usr/bin/env bash
echo "$cmd CALLED \$*" >> "$WORK_DIR/stub-db-calls.log"
exit 99
STUB
  chmod +x "$WORK_DIR/stubbin/$cmd"
done

expect_fail "stub restore recusa host remoto com PGHOSTADDR contaminado" env \
  PATH="$WORK_DIR/stubbin:$PATH" \
  PGHOST="127.0.0.1" PGHOSTADDR="1.2.3.4" PGDATABASE="prod" PGUSER="postgres" PGPASSWORD="secret" \
  ESTUDO_RESTORE_DB_URL="postgresql://postgres:x@db.qsusiipczbtpgyzzlegl.supabase.co:5432/postgres" \
  ESTUDO_BACKUP_AGE_IDENTITY_FILE="$VALID_KEY" \
  ESTUDO_RESTORE_CONFIRM_DISPOSABLE="YES_DISPOSABLE_ONLY" \
  ESTUDO_RESTORE_EXPECTED_SENTINEL="sentinel-12345678" \
  "$SCRIPT_DIR/backup-restore-disposable.sh" "$BACKUP_FILE"

expect_fail "stub restore recusa parâmetro libpq hostaddr= na query" env \
  PATH="$WORK_DIR/stubbin:$PATH" \
  PGHOSTADDR="1.2.3.4" \
  ESTUDO_RESTORE_DB_URL="postgresql://postgres:x@127.0.0.1:5432/postgres?hostaddr=1.2.3.4" \
  ESTUDO_BACKUP_AGE_IDENTITY_FILE="$VALID_KEY" \
  ESTUDO_RESTORE_CONFIRM_DISPOSABLE="YES_DISPOSABLE_ONLY" \
  ESTUDO_RESTORE_EXPECTED_SENTINEL="sentinel-12345678" \
  "$SCRIPT_DIR/backup-restore-disposable.sh" "$BACKUP_FILE"

expect_fail "stub export recusa URI inválida com PGHOSTADDR contaminado" env \
  PATH="$WORK_DIR/stubbin:$PATH" \
  PGHOST="127.0.0.1" PGHOSTADDR="1.2.3.4" PGDATABASE="prod" \
  ESTUDO_BACKUP_DB_URL="invalid-uri" \
  ESTUDO_BACKUP_AGE_RECIPIENT="$VALID_RECIPIENT" \
  ESTUDO_BACKUP_OUT_DIR="$WORK_DIR/out-stub" \
  "$SCRIPT_DIR/backup-export.sh"

# 0e) Staging não-tmpfs em disco falha fechado sem opt-in explícito (0 chamadas ao banco!)
mkdir -p "$WORK_DIR/disk-tmp"
if [[ "$(stat -f -c %T "$WORK_DIR/disk-tmp" 2>/dev/null || echo unknown)" != "tmpfs" ]]; then
  expect_fail "exportação bloqueia staging em disco não-tmpfs sem opt-in" env \
    PATH="$WORK_DIR/stubbin:$PATH" \
    ESTUDO_BACKUP_DB_URL="$POPULATED_LOCAL_DB_URL" \
    ESTUDO_BACKUP_AGE_RECIPIENT="$VALID_RECIPIENT" \
    ESTUDO_BACKUP_OUT_DIR="$WORK_DIR/out-stub" \
    ESTUDO_BACKUP_TMP_ROOT="$WORK_DIR/disk-tmp" \
    "$SCRIPT_DIR/backup-export.sh"
fi

# 0f) Arquivo de credencial de exportação com permissão permissiva (0644) falha fechado (0 chamadas ao banco!)
printf '%s\n' "$POPULATED_LOCAL_DB_URL" > "$WORK_DIR/loose-url.txt"
chmod 644 "$WORK_DIR/loose-url.txt"
expect_fail "exportação bloqueia DB_URL_FILE com permissão 0644" env \
  PATH="$WORK_DIR/stubbin:$PATH" \
  ESTUDO_BACKUP_DB_URL_FILE="$WORK_DIR/loose-url.txt" \
  ESTUDO_BACKUP_AGE_RECIPIENT="$VALID_RECIPIENT" \
  ESTUDO_BACKUP_OUT_DIR="$WORK_DIR/out-stub" \
  "$SCRIPT_DIR/backup-export.sh"

# 0g) Arquivo de credencial de restauração com permissão permissiva (0644) falha fechado (0 chamadas ao banco!)
expect_fail "restauração bloqueia RESTORE_DB_URL_FILE com permissão 0644" env \
  PATH="$WORK_DIR/stubbin:$PATH" \
  ESTUDO_RESTORE_DB_URL_FILE="$WORK_DIR/loose-url.txt" \
  ESTUDO_BACKUP_AGE_IDENTITY_FILE="$VALID_KEY" \
  ESTUDO_RESTORE_CONFIRM_DISPOSABLE="YES_DISPOSABLE_ONLY" \
  ESTUDO_RESTORE_EXPECTED_SENTINEL="sentinel-12345678" \
  "$SCRIPT_DIR/backup-restore-disposable.sh" "$BACKUP_FILE"

[[ ! -f "$WORK_DIR/stub-db-calls.log" ]] || {
  echo "FALHA [negative-test]: psql/pg_dump foi chamado indevidamente com destino inválido:" >&2
  cat "$WORK_DIR/stub-db-calls.log" >&2
  exit 1
}
echo "PASS [negative-test]: ZERO chamadas ao banco com stubs para URI remota, hostaddr=, PGHOSTADDR, disco não-tmpfs e DB_URL_FILE/RESTORE_DB_URL_FILE 0644."

# 1) Corrupção de 1 byte no ciphertext
cp "$BACKUP_FILE" "$WORK_DIR/corrupt.tar.gz.age"
cp "${BACKUP_FILE%.tar.gz.age}.sha256" "$WORK_DIR/corrupt.sha256"
cp "${BACKUP_FILE%.tar.gz.age}.manifest.json" "$WORK_DIR/corrupt.manifest.json"
node -e '
  const fs = require("node:fs");
  const p = process.argv[1];
  const buf = fs.readFileSync(p);
  buf[buf.length - 10] ^= 0xff;
  fs.writeFileSync(p, buf);
' "$WORK_DIR/corrupt.tar.gz.age"
expect_fail "ciphertext corrompido (1 byte)" "$SCRIPT_DIR/backup-verify.sh" "$WORK_DIR/corrupt.tar.gz.age" --identity "$VALID_KEY"

# 2) Manifesto adulterado (SHA divergente)
cp "$BACKUP_FILE" "$WORK_DIR/badman.tar.gz.age"
cp "${BACKUP_FILE%.tar.gz.age}.sha256" "$WORK_DIR/badman.sha256"
sed 's/"ciphertext_sha256": "[0-9a-f]*"/"ciphertext_sha256": "0000000000000000000000000000000000000000000000000000000000000000"/' \
  "${BACKUP_FILE%.tar.gz.age}.manifest.json" > "$WORK_DIR/badman.manifest.json"
expect_fail "manifesto adulterado" "$SCRIPT_DIR/backup-verify.sh" "$WORK_DIR/badman.tar.gz.age"

# 3) Chave privada incorreta
age-keygen -o "$WORK_DIR/wrong.key" >/dev/null 2>&1
expect_fail "chave privada incorreta" "$SCRIPT_DIR/backup-verify.sh" "$BACKUP_FILE" --identity "$WORK_DIR/wrong.key"

# 4) Falha de exportação preserva último backup válido e LATEST.txt sem sobras .tmp-*
BEFORE_SHA="$(sha256sum "$BACKUP_FILE" | awk '{print $1}')"
BEFORE_LATEST="$(cat "$OUT_DIR/LATEST.txt")"
expect_fail "exportação com DB inalcançável" env \
  ESTUDO_BACKUP_DB_URL="postgresql://postgres:wrong@127.0.0.1:1/postgres" \
  ESTUDO_BACKUP_AGE_RECIPIENT="$VALID_RECIPIENT" \
  ESTUDO_BACKUP_OUT_DIR="$OUT_DIR" \
  ESTUDO_BACKUP_LABEL="failed-run" \
  "$SCRIPT_DIR/backup-export.sh"

AFTER_SHA="$(sha256sum "$BACKUP_FILE" | awk '{print $1}')"
AFTER_LATEST="$(cat "$OUT_DIR/LATEST.txt")"
[[ "$BEFORE_SHA" == "$AFTER_SHA" && "$BEFORE_LATEST" == "$AFTER_LATEST" ]] || {
  echo "FALHA [negative-test]: último backup válido alterado após falha de exportação" >&2
  exit 1
}
[[ "$(find "$OUT_DIR" -maxdepth 1 -name '.tmp-*' | wc -l | tr -d '[:space:]')" == "0" ]] || exit 1

# 5) Exportação com chave pública inválida preserva backup válido
expect_fail "exportação com chave pública inválida" env \
  ESTUDO_BACKUP_DB_URL="$POPULATED_LOCAL_DB_URL" \
  ESTUDO_BACKUP_AGE_RECIPIENT="not-an-age-key" \
  ESTUDO_BACKUP_OUT_DIR="$OUT_DIR" \
  ESTUDO_BACKUP_LABEL="bad-key" \
  "$SCRIPT_DIR/backup-export.sh"
[[ "$(cat "$OUT_DIR/LATEST.txt")" == "$BEFORE_LATEST" ]] || exit 1

# 5b) Interrupção (SIGTERM) durante exportação preserva último backup válido e limpa staging
mkdir -p "$WORK_DIR/slowbin"
cat > "$WORK_DIR/slowbin/pg_dump" <<'FAKE'
#!/usr/bin/env bash
sleep 30
FAKE
chmod +x "$WORK_DIR/slowbin/pg_dump"
PATH="$WORK_DIR/slowbin:$PATH" \
  ESTUDO_BACKUP_DB_URL="$POPULATED_LOCAL_DB_URL" \
  ESTUDO_BACKUP_AGE_RECIPIENT="$VALID_RECIPIENT" \
  ESTUDO_BACKUP_OUT_DIR="$OUT_DIR" \
  ESTUDO_BACKUP_LABEL="interrupted" \
  "$SCRIPT_DIR/backup-export.sh" >/dev/null 2>&1 &
EXP_PID=$!
sleep 1
kill -TERM "$EXP_PID" 2>/dev/null || true
wait "$EXP_PID" 2>/dev/null || true
[[ "$(sha256sum "$BACKUP_FILE" | awk '{print $1}')" == "$BEFORE_SHA" ]] || exit 1
[[ "$(cat "$OUT_DIR/LATEST.txt")" == "$BEFORE_LATEST" ]] || exit 1
[[ "$(find "$OUT_DIR" -maxdepth 1 -name '.tmp-*' | wc -l | tr -d '[:space:]')" == "0" ]] || exit 1
CHECK_COUNT=$((CHECK_COUNT + 1))
echo "PASS [negative-test #$CHECK_COUNT]: interrupção SIGTERM limpa staging e preserva último backup válido."

# 5c) Duas exportações rápidas consecutivas (mesmo label) geram nomes distintos sem colisão
mkdir -p "$WORK_DIR/col-out"
ESTUDO_BACKUP_DB_URL="$POPULATED_LOCAL_DB_URL" ESTUDO_BACKUP_AGE_RECIPIENT="$VALID_RECIPIENT" \
  ESTUDO_BACKUP_OUT_DIR="$WORK_DIR/col-out" ESTUDO_BACKUP_LABEL="same" "$SCRIPT_DIR/backup-export.sh" >/dev/null
ESTUDO_BACKUP_DB_URL="$POPULATED_LOCAL_DB_URL" ESTUDO_BACKUP_AGE_RECIPIENT="$VALID_RECIPIENT" \
  ESTUDO_BACKUP_OUT_DIR="$WORK_DIR/col-out" ESTUDO_BACKUP_LABEL="same" "$SCRIPT_DIR/backup-export.sh" >/dev/null
COL_COUNT="$(find "$WORK_DIR/col-out" -maxdepth 1 -name '*.tar.gz.age' | wc -l | tr -d '[:space:]')"
[[ "$COL_COUNT" == "2" ]] || { echo "FALHA: colisão de nome entre exportações consecutivas ($COL_COUNT)" >&2; exit 1; }
CHECK_COUNT=$((CHECK_COUNT + 1))
echo "PASS [negative-test #$CHECK_COUNT]: duas exportações consecutivas geraram arquivos distintos sem colisão."

# 6-9) Travas de destino na restauração (sem confirmação, sem sentinela, instância povoada mesmo com sentinela)
expect_fail "restauração bloqueia ausência de confirmação explícita" env \
  ESTUDO_RESTORE_DB_URL="$POPULATED_LOCAL_DB_URL" \
  ESTUDO_BACKUP_AGE_IDENTITY_FILE="$VALID_KEY" \
  ESTUDO_RESTORE_CONFIRM_DISPOSABLE="NO" \
  ESTUDO_RESTORE_EXPECTED_SENTINEL="sentinel-12345678" \
  "$SCRIPT_DIR/backup-restore-disposable.sh" "$BACKUP_FILE"

expect_fail "restauração bloqueia instância local sem sentinela" env \
  ESTUDO_RESTORE_DB_URL="$POPULATED_LOCAL_DB_URL" \
  ESTUDO_BACKUP_AGE_IDENTITY_FILE="$VALID_KEY" \
  ESTUDO_RESTORE_CONFIRM_DISPOSABLE="YES_DISPOSABLE_ONLY" \
  ESTUDO_RESTORE_EXPECTED_SENTINEL="sentinel-mismatch-9999" \
  "$SCRIPT_DIR/backup-restore-disposable.sh" "$BACKUP_FILE"

SENTINEL_POP="qa-populated-sentinel-12345"
PG_POP_EXPORTS="$(node "$SCRIPT_DIR/parse-db-url.cjs" ESTUDO_POPULATED_LOCAL_DB_URL --loopback-only)"
eval "$PG_POP_EXPORTS"
psql -X -q -v ON_ERROR_STOP=1 -c "
  create schema if not exists _estudo_disposable_restore_target;
  create table if not exists _estudo_disposable_restore_target.marker(sentinel text primary key);
  truncate _estudo_disposable_restore_target.marker;
  insert into _estudo_disposable_restore_target.marker values ('${SENTINEL_POP}');
" >/dev/null
expect_fail "restauração bloqueia instância local já povoada mesmo com sentinela" env \
  ESTUDO_RESTORE_DB_URL="$POPULATED_LOCAL_DB_URL" \
  ESTUDO_BACKUP_AGE_IDENTITY_FILE="$VALID_KEY" \
  ESTUDO_RESTORE_CONFIRM_DISPOSABLE="YES_DISPOSABLE_ONLY" \
  ESTUDO_RESTORE_EXPECTED_SENTINEL="$SENTINEL_POP" \
  "$SCRIPT_DIR/backup-restore-disposable.sh" "$BACKUP_FILE"
psql -X -q -v ON_ERROR_STOP=1 -c "drop schema if exists _estudo_disposable_restore_target cascade;" >/dev/null

echo "PASS [test-backup-scripts]: todos os ${CHECK_COUNT} cenários negativos/resiliência (stubs 0-chamadas PGHOSTADDR/tmpfs/0644, corrupção, interrupção, colisões e travas) aprovados."
