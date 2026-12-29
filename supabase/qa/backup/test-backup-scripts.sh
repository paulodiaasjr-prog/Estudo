#!/usr/bin/env bash
# Testes negativos e de resiliência dos scripts de backup/restauração — Bloco S2 (Entrega #4):
# - Corrupção de 1 byte no ciphertext;
# - Manifesto adulterado;
# - Chave privada incorreta;
# - Falha de exportação (DB inalcançável) preservando o último backup válido;
# - Interrupção/staging temporário limpo preservando o último backup válido;
# - Travas de segurança da restauração: host remoto recusado, falta de confirmação recusada,
#   sentinela ausente/incorreta recusada e instância local não-vazia recusada.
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

expect_fail() {
  local label="$1"
  shift
  if "$@" >/dev/null 2>&1; then
    echo "FALHA [negative-test]: deveria ter falhado -> $label" >&2
    exit 1
  fi
  echo "PASS [negative-test]: falhou de forma segura -> $label"
}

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
  echo "FALHA [negative-test]: último backup válido foi alterado após falha de exportação" >&2
  exit 1
}
LEFTOVERS="$(find "$OUT_DIR" -maxdepth 1 -name '.tmp-*' | wc -l | tr -d '[:space:]')"
[[ "$LEFTOVERS" == "0" ]] || {
  echo "FALHA [negative-test]: arquivos temporários .tmp-* permaneceram após falha" >&2
  exit 1
}
echo "PASS [negative-test]: último backup válido preservado intacto e zero arquivos .tmp-* após falha."

# 5) Exportação com chave pública inválida (falha antes da promoção) também preserva backup válido
expect_fail "exportação com chave pública inválida" env \
  ESTUDO_BACKUP_DB_URL="$POPULATED_LOCAL_DB_URL" \
  ESTUDO_BACKUP_AGE_RECIPIENT="not-an-age-key" \
  ESTUDO_BACKUP_OUT_DIR="$OUT_DIR" \
  ESTUDO_BACKUP_LABEL="bad-key" \
  "$SCRIPT_DIR/backup-export.sh"
[[ "$(cat "$OUT_DIR/LATEST.txt")" == "$BEFORE_LATEST" ]] || exit 1

# 5b) Interrupção (SIGTERM) durante exportação preserva último backup válido e limpa staging
mkdir -p "$WORK_DIR/fakebin"
cat > "$WORK_DIR/fakebin/pg_dump" <<'FAKE'
#!/usr/bin/env bash
sleep 30
FAKE
chmod +x "$WORK_DIR/fakebin/pg_dump"
PATH="$WORK_DIR/fakebin:$PATH" \
  ESTUDO_BACKUP_DB_URL="$POPULATED_LOCAL_DB_URL" \
  ESTUDO_BACKUP_AGE_RECIPIENT="$VALID_RECIPIENT" \
  ESTUDO_BACKUP_OUT_DIR="$OUT_DIR" \
  ESTUDO_BACKUP_LABEL="interrupted" \
  "$SCRIPT_DIR/backup-export.sh" >/dev/null 2>&1 &
EXP_PID=$!
sleep 1
kill -TERM "$EXP_PID" 2>/dev/null || true
wait "$EXP_PID" 2>/dev/null || true
[[ "$(sha256sum "$BACKUP_FILE" | awk '{print $1}')" == "$BEFORE_SHA" ]] || {
  echo "FALHA [negative-test]: backup anterior alterado após interrupção SIGTERM" >&2
  exit 1
}
[[ "$(cat "$OUT_DIR/LATEST.txt")" == "$BEFORE_LATEST" ]] || exit 1
[[ "$(find "$OUT_DIR" -maxdepth 1 -name '.tmp-*' | wc -l | tr -d '[:space:]')" == "0" ]] || exit 1
echo "PASS [negative-test]: interrupção SIGTERM limpa staging e preserva último backup válido."

# 6) Travas de restauração: host remoto (Supabase hospedado) RECUSADO imediatamente
expect_fail "restauração bloqueia host remoto Supabase" env \
  ESTUDO_RESTORE_DB_URL="postgresql://postgres:dummy@db.qsusiipczbtpgyzzlegl.supabase.co:5432/postgres" \
  ESTUDO_BACKUP_AGE_IDENTITY_FILE="$VALID_KEY" \
  ESTUDO_RESTORE_CONFIRM_DISPOSABLE="YES_DISPOSABLE_ONLY" \
  ESTUDO_RESTORE_EXPECTED_SENTINEL="sentinel-12345678" \
  "$SCRIPT_DIR/backup-restore-disposable.sh" "$BACKUP_FILE"

# 7) Restauração bloqueia falta de confirmação explícita
expect_fail "restauração bloqueia ausência de confirmação explícita" env \
  ESTUDO_RESTORE_DB_URL="$POPULATED_LOCAL_DB_URL" \
  ESTUDO_BACKUP_AGE_IDENTITY_FILE="$VALID_KEY" \
  ESTUDO_RESTORE_CONFIRM_DISPOSABLE="NO" \
  ESTUDO_RESTORE_EXPECTED_SENTINEL="sentinel-12345678" \
  "$SCRIPT_DIR/backup-restore-disposable.sh" "$BACKUP_FILE"

# 8) Restauração bloqueia instância local SEM sentinela (protege outras instâncias locais!)
expect_fail "restauração bloqueia instância local sem sentinela" env \
  ESTUDO_RESTORE_DB_URL="$POPULATED_LOCAL_DB_URL" \
  ESTUDO_BACKUP_AGE_IDENTITY_FILE="$VALID_KEY" \
  ESTUDO_RESTORE_CONFIRM_DISPOSABLE="YES_DISPOSABLE_ONLY" \
  ESTUDO_RESTORE_EXPECTED_SENTINEL="sentinel-mismatch-9999" \
  "$SCRIPT_DIR/backup-restore-disposable.sh" "$BACKUP_FILE"

# 9) Restauração bloqueia instância local NÃO-VAZIA mesmo com sentinela correspondente
SENTINEL_POP="qa-populated-sentinel-12345"
eval "$(node -e '
  const u = new URL(process.env.ESTUDO_POPULATED_LOCAL_DB_URL);
  const q = (s) => "'"'"'" + String(s).replace(/'\''/g, "'\''\\'\'''\''") + "'"'"'";
  console.log("export PGHOST=" + q(u.hostname));
  console.log("export PGPORT=" + q(u.port || "5432"));
  console.log("export PGUSER=" + q(decodeURIComponent(u.username || "postgres")));
  console.log("export PGDATABASE=" + q(decodeURIComponent((u.pathname || "/postgres").replace(/^\/+/, "") || "postgres")));
  console.log("export PGPASSWORD=" + q(decodeURIComponent(u.password || "")));
')"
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

echo "PASS [test-backup-scripts]: todos os 10 cenários negativos, interrupção e travas de segurança aprovados."
