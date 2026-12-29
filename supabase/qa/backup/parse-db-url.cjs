#!/usr/bin/env node
// Converte uma PostgreSQL URI em variável de ambiente para exports PG* seguros,
// sem jamais expor senhas em argumentos de linha de comando (argv/ps).
const envName = process.argv[2];
const loopbackOnly = process.argv.includes('--loopback-only');
const raw = envName ? process.env[envName] : '';
if (!raw) {
  console.error('URI PostgreSQL ausente na variável ' + (envName || '(indefinida)'));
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
const host = u.hostname.toLowerCase();
if (loopbackOnly && host !== '127.0.0.1' && host !== 'localhost') {
  console.error('DESTINO RECUSADO: host não-loopback (' + host + ')');
  process.exit(4);
}
const shQuote = (s) => "'" + String(s).replace(/'/g, "'\\''") + "'";
const db = decodeURIComponent((u.pathname || '/postgres').replace(/^\/+/, '') || 'postgres');
const ssl = u.searchParams.get('sslmode') || '';
console.log('export PGHOST=' + shQuote(u.hostname));
console.log('export PGPORT=' + shQuote(u.port || '5432'));
console.log('export PGUSER=' + shQuote(decodeURIComponent(u.username || 'postgres')));
console.log('export PGDATABASE=' + shQuote(db));
console.log('export PGPASSWORD=' + shQuote(decodeURIComponent(u.password || '')));
if (ssl) console.log('export PGSSLMODE=' + shQuote(ssl));
