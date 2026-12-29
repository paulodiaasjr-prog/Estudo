#!/usr/bin/env bash
# Verificação de integridade (ciphertext, manifesto sem PII e descriptografia opcional) — Bloco S2.
set -euo pipefail
umask 077

die() {
  echo "ERRO [backup-verify]: $*" >&2
  exit 1
}

ARCHIVE="${1:-}"
shift || true
IDENTITY_FILE="${ESTUDO_BACKUP_AGE_IDENTITY_FILE:-}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --identity)
      IDENTITY_FILE="${2:-}"
      shift 2
      ;;
    *)
      die "Argumento desconhecido: $1"
      ;;
  esac
done

[[ -n "$ARCHIVE" ]] || die "Uso: backup-verify.sh <arquivo.tar.gz.age> [--identity <chave.key>]"
[[ -f "$ARCHIVE" && -s "$ARCHIVE" ]] || die "Arquivo criptografado ausente ou vazio: $ARCHIVE"
[[ "$ARCHIVE" == *.tar.gz.age ]] || die "Extensão esperada: .tar.gz.age"

BASE="${ARCHIVE%.tar.gz.age}"
SHA_FILE="${BASE}.sha256"
MANIFEST_FILE="${BASE}.manifest.json"

[[ -f "$SHA_FILE" && -s "$SHA_FILE" ]] || die "Arquivo .sha256 ausente: $SHA_FILE"
[[ -f "$MANIFEST_FILE" && -s "$MANIFEST_FILE" ]] || die "Arquivo .manifest.json ausente: $MANIFEST_FILE"

ACTUAL_SHA="$(sha256sum "$ARCHIVE" | awk '{print $1}')"
ACTUAL_BYTES="$(wc -c < "$ARCHIVE" | tr -d '[:space:]')"
FILE_SHA="$(awk '{print $1}' "$SHA_FILE" | head -n 1)"

[[ "$ACTUAL_SHA" == "$FILE_SHA" ]] || die "Divergência SHA-256 entre ciphertext e .sha256"

# Valida estrutura do manifesto e garante ausência de PII/segredos no sidecar
node -e '
  const fs = require("node:fs");
  const raw = fs.readFileSync(process.argv[1], "utf8");
  const m = JSON.parse(raw);
  if (m.format_version !== 1) throw new Error("format_version inesperado");
  if (m.encryption !== "age-v1") throw new Error("encryption inesperado");
  if (m.ciphertext_sha256 !== process.argv[2]) throw new Error("SHA-256 do manifesto diverge do arquivo");
  if (Number(m.ciphertext_bytes) !== Number(process.argv[3])) throw new Error("Tamanho do manifesto diverge do arquivo");
  if (!m.aggregate_counts || typeof m.aggregate_counts.auth_users !== "number") throw new Error("aggregate_counts inválido");
  const { excluded_auth_tables: _ex, ...rest } = m;
  const serialized = JSON.stringify(rest);
  if (/encrypted_password|refresh_token|BEGIN AGE|AGE-SECRET-KEY|@example\.test|postgres(ql)?:\/\/|sb_secret_|eyJ[A-Za-z0-9_-]{10,}/i.test(serialized)) {
    throw new Error("Possível PII ou segredo detectado no manifesto externo");
  }
' "$MANIFEST_FILE" "$ACTUAL_SHA" "$ACTUAL_BYTES" || die "Validação do manifesto falhou"

if [[ -n "$IDENTITY_FILE" ]]; then
  command -v age >/dev/null 2>&1 || die "Ferramenta age ausente"
  [[ -r "$IDENTITY_FILE" ]] || die "Arquivo de chave privada ilegível"

  WORK_DIR="$(mktemp -d)"
  chmod 700 "$WORK_DIR"
  trap 'rm -rf "$WORK_DIR" 2>/dev/null || true' EXIT INT TERM

  age -d -i "$IDENTITY_FILE" -o "$WORK_DIR/bundle.tar.gz" "$ARCHIVE" || die "Falha na descriptografia age (chave incorreta ou arquivo corrompido)"
  gzip -t "$WORK_DIR/bundle.tar.gz" || die "Arquivo gzip corrompido após descriptografia"

  MEMBERS="$(tar -tzf "$WORK_DIR/bundle.tar.gz" | sort)"
  EXPECTED=$'catalog-checks.json\ndata.sql\nprivileges.sql\nrestore-checks.json\nschema.sql'
  [[ "$MEMBERS" == "$EXPECTED" ]] || die "Conteúdo do pacote diverge do esperado"

  tar -xzf "$WORK_DIR/bundle.tar.gz" -C "$WORK_DIR"
  [[ -s "$WORK_DIR/schema.sql" && -s "$WORK_DIR/data.sql" && -s "$WORK_DIR/privileges.sql" ]] || die "SQL obrigatório vazio no pacote"

  if grep -Eq '^COPY auth\.(sessions|refresh_tokens|mfa_challenges|one_time_tokens|flow_state) ' "$WORK_DIR/data.sql"; then
    die "Tabela proibida de sessão/token encontrada dentro de data.sql"
  fi

  node -e '
    const fs = require("node:fs");
    const c = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    const cat = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
    if (!c.counts || !c.digests) throw new Error("restore-checks.json inválido");
    if (!Array.isArray(cat.public_tables) || !Array.isArray(cat.public_functions)) throw new Error("catalog-checks.json inválido");
  ' "$WORK_DIR/restore-checks.json" "$WORK_DIR/catalog-checks.json" || die "JSON interno de verificação inválido"

  echo "PASS [backup-verify]: integridade, manifesto sem PII e descriptografia verificados (${ACTUAL_BYTES} B)."
else
  echo "PASS [backup-verify]: integridade de ciphertext e manifesto sem PII verificados (${ACTUAL_BYTES} B)."
fi
