#!/usr/bin/env node
// Converte uma PostgreSQL URI em variável de ambiente para exports PG* seguros,
// bloqueando parâmetros de redirecionamento libpq (hostaddr/host/service/passfile)
// e exigindo estritamente loopback (127.0.0.1 / localhost) quando --loopback-only estiver ativo.
const envName = process.argv[2];
const loopbackOnly = process.argv.includes('--loopback-only');
const raw = envName ? process.env[envName] : '';
if (!raw || /[\r\n\0]/.test(raw)) {
  console.error('URI PostgreSQL ausente ou inválida na variável ' + (envName || '(indefinida)'));
  process.exit(2);
}
let u;
try {
  u = new URL(raw);
} catch {
  console.error('URI PostgreSQL malformada');
  process.exit(3);
}
if (!['postgres:', 'postgresql:'].includes(u.protocol) || !u.hostname) {
  console.error('Protocolo ou host PostgreSQL inválido');
  process.exit(3);
}
// Bloqueia parâmetros libpq capazes de redirecionar host/credenciais silenciosamente
const forbiddenParams = new Set([
  'host', 'hostaddr', 'service', 'passfile', 'sslcert', 'sslkey', 'sslrootcert', 'sslcrl', 'sslcrldir', 'options'
]);
for (const [k] of u.searchParams.entries()) {
  if (forbiddenParams.has(k.toLowerCase())) {
    console.error('Parâmetro libpq proibido na URI: ' + k);
    process.exit(5);
  }
}
const host = u.hostname.toLowerCase();
if (loopbackOnly && host !== '127.0.0.1' && host !== 'localhost') {
  console.error('DESTINO RECUSADO: host não-loopback (' + host + ')');
  process.exit(4);
}
const port = u.port || '5432';
if (!/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) {
  console.error('Porta PostgreSQL inválida: ' + port);
  process.exit(3);
}
const shQuote = (s) => "'" + String(s).replace(/'/g, "'\\''") + "'";
const db = decodeURIComponent((u.pathname || '/postgres').replace(/^\/+/, '') || 'postgres');
const ssl = u.searchParams.get('sslmode') || '';
if (ssl && !/^(disable|allow|prefer|require|verify-ca|verify-full)$/.test(ssl)) {
  console.error('sslmode inválido: ' + ssl);
  process.exit(3);
}
console.log('unset PGHOST PGHOSTADDR PGPORT PGDATABASE PGUSER PGPASSWORD PGPASSFILE PGSERVICE PGSERVICEFILE PGOPTIONS PGSSLMODE PGSSLROOTCERT PGSSLCERT PGSSLKEY PGSSLCRL PGSSLCRLDIR PGCHANNELBINDING PGCONNECT_TIMEOUT PGCLIENTENCODING PGAPPNAME PGSSLMINPROTOCOLVERSION PGSSLMAXPROTOCOLVERSION');
console.log('export PGHOST=' + shQuote(u.hostname));
console.log('export PGPORT=' + shQuote(port));
console.log('export PGUSER=' + shQuote(decodeURIComponent(u.username || 'postgres')));
console.log('export PGDATABASE=' + shQuote(db));
console.log('export PGPASSWORD=' + shQuote(decodeURIComponent(u.password || '')));
if (ssl) console.log('export PGSSLMODE=' + shQuote(ssl));
