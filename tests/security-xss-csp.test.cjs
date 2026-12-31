'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const vm = require('node:vm');

const { parseCloudflareHeaders, resolveHeadersForPath } = require('./helpers/serve-public-with-headers.cjs');

const indexPath = path.join(__dirname, '..', 'public', 'index.html');
const headersPath = path.join(__dirname, '..', 'public', '_headers');
const configPath = path.join(__dirname, '..', 'public', 'config.js');

const html = fs.readFileSync(indexPath, 'utf8');
const headersRaw = fs.readFileSync(headersPath, 'utf8');
const configRaw = fs.readFileSync(configPath, 'utf8');

function extractScriptTags(source) {
  return [...source.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)].map((m) => ({
    attrs: m[1] || '',
    body: m[2] || '',
    src: (m[1].match(/\bsrc=["']([^"']+)["']/i) || [])[1] || null,
    integrity: (m[1].match(/\bintegrity=["']([^"']+)["']/i) || [])[1] || null,
    crossorigin: (m[1].match(/\bcrossorigin=["']([^"']+)["']/i) || [])[1] || null
  }));
}

function sliceFunction(source, name) {
  const re = new RegExp(`(^    (?:async )?function ${name}\\([\\s\\S]*?^    \\})`, 'm');
  const m = source.match(re);
  assert.ok(m, `Function ${name} not found in public/index.html`);
  return m[1];
}

test('A-21: Supabase JS CDN dependency is pinned to exact SemVer with SHA-384 SRI and crossorigin=anonymous', () => {
  const scripts = extractScriptTags(html);
  const external = scripts.filter((s) => s.src && /^https?:\/\//i.test(s.src));
  assert.equal(external.length, 1, 'Expected exactly one external script tag (Supabase JS SDK)');
  const sdk = external[0];
  assert.match(
    sdk.src,
    /^https:\/\/cdn\.jsdelivr\.net\/npm\/@supabase\/supabase-js@\d+\.\d+\.\d+\/dist\/umd\/supabase\.min\.js$/,
    `Supabase SDK URL must be pinned to exact SemVer UMD bundle, got: ${sdk.src}`
  );
  assert.match(sdk.integrity || '', /^sha384-[A-Za-z0-9+/=]{64}$/, 'Supabase SDK must declare valid sha384 SRI integrity');
  assert.equal(sdk.crossorigin, 'anonymous', 'Supabase SDK must declare crossorigin="anonymous" for SRI');
});

test('A-10/A-21: public/_headers enforces strict hash-based CSP without unsafe-inline in script-src and matches live inline script', () => {
  const rules = parseCloudflareHeaders(headersRaw);
  const rootSlashHeaders = resolveHeadersForPath(rules, '/');
  assert.equal(rootSlashHeaders['X-Content-Type-Options'], 'nosniff');
  assert.equal(rootSlashHeaders['X-Frame-Options'], 'DENY');
  assert.equal(rootSlashHeaders['Referrer-Policy'], 'strict-origin-when-cross-origin');
  assert.equal(rootSlashHeaders['Cache-Control'], 'no-cache');

  const rootHeaders = resolveHeadersForPath(rules, '/index.html');
  assert.equal(rootHeaders['X-Content-Type-Options'], 'nosniff');
  assert.equal(rootHeaders['X-Frame-Options'], 'DENY');
  assert.equal(rootHeaders['Referrer-Policy'], 'strict-origin-when-cross-origin');
  assert.equal(rootHeaders['Cache-Control'], 'no-cache');

  const configHeaders = resolveHeadersForPath(rules, '/config.js');
  assert.equal(configHeaders['Cache-Control'], 'no-store');

  const csp = rootHeaders['Content-Security-Policy'] || '';
  assert.ok(csp.length > 0, 'Content-Security-Policy header is missing from public/_headers');

  const directives = Object.fromEntries(
    csp.split(';').map((part) => part.trim()).filter(Boolean).map((part) => {
      const [name, ...values] = part.split(/\s+/);
      return [name.toLowerCase(), values];
    })
  );

  assert.deepEqual(directives['default-src'], ["'self'"]);
  assert.deepEqual(directives['base-uri'], ["'self'"]);
  assert.deepEqual(directives['frame-ancestors'], ["'none'"]);
  assert.deepEqual(directives['object-src'], ["'none'"]);
  assert.deepEqual(directives['form-action'], ["'self'"]);

  const scriptSrc = directives['script-src'] || [];
  assert.ok(scriptSrc.includes("'self'"), 'script-src must include self');
  assert.ok(!scriptSrc.includes("'unsafe-inline'"), 'script-src must NOT allow unsafe-inline');
  assert.ok(!scriptSrc.includes("'unsafe-eval'"), 'script-src must NOT allow unsafe-eval');

  const scripts = extractScriptTags(html);
  const sdk = scripts.find((s) => s.src && /^https?:\/\//i.test(s.src));
  assert.ok(scriptSrc.includes(sdk.src), 'script-src must allow the exact pinned Supabase SDK URL');

  const inlineScripts = scripts.filter((s) => !s.src && s.body.trim());
  assert.equal(inlineScripts.length, 1, 'Expected exactly one inline script block');
  const expectedHash = `'sha256-${crypto.createHash('sha256').update(inlineScripts[0].body, 'utf8').digest('base64')}'`;
  assert.ok(
    scriptSrc.includes(expectedHash),
    `CSP script-src hash mismatch.\nExpected: ${expectedHash}\nActual script-src: ${scriptSrc.join(' ')}`
  );

  const connectSrc = directives['connect-src'] || [];
  assert.ok(connectSrc.includes("'self'"), 'connect-src must include self');
  assert.ok(
    connectSrc.some((v) => /^https:\/\/[a-z0-9-]+\.supabase\.co$/i.test(v)),
    `connect-src must pin an exact Supabase HTTPS origin, got: ${connectSrc.join(' ')}`
  );
  const urlMatch = configRaw.match(/supabaseUrl\s*:\s*["'](https:\/\/[^"']+)["']/);
  if (urlMatch) {
    assert.ok(connectSrc.includes(urlMatch[1]), `connect-src must include configured Supabase origin ${urlMatch[1]}`);
  }
  assert.ok(!connectSrc.some((v) => v.includes('*')), 'connect-src must not use wildcards');
});

test('A-10: public/index.html markup contains zero inline DOM event attributes (on*=)', () => {
  const withoutScriptsAndStyles = html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, '');
  const matches = withoutScriptsAndStyles.match(/\son[a-z]+\s*=/gi) || [];
  assert.deepEqual(matches, [], `Unexpected inline event handlers in HTML: ${matches.join(', ')}`);
});

test('A-10: P7/P9 renderers and PDF/Anki export escape malicious XSS payloads completely', () => {
  const code = [
    'const LETTERS = ["A", "B", "C", "D", "E"];',
    sliceFunction(html, 'escapeHtml'),
    sliceFunction(html, 'renderParagraphs'),
    sliceFunction(html, 'normalizeBancaName'),
    sliceFunction(html, 'questionBancaLabel'),
    sliceFunction(html, 'formatDate'),
    sliceFunction(html, 'formatTime'),
    sliceFunction(html, 'modeName'),
    sliceFunction(html, 'sessionModeLabel'),
    sliceFunction(html, 'buildResultPdfHtml'),
    'module.exports = { escapeHtml, renderParagraphs, questionBancaLabel, buildResultPdfHtml };'
  ].join('\n');

  const ctx = { module: { exports: {} }, exports: {}, Intl };
  vm.runInNewContext(code, ctx);
  const { escapeHtml, buildResultPdfHtml } = ctx.module.exports;

  const payloadImg = '<img src=x onerror="window.__xss=1">';
  const payloadSvg = '"><svg onload=alert(1)>';
  const payloadScript = '</script><script>window.__xss=2</script>';

  const rec = {
    id: 'sim_xss_1',
    title: `Simulado ${payloadImg}`,
    mode: 'estudo',
    finishedAt: '2026-12-30T10:00:00.000Z',
    elapsedSec: 120,
    answers: { 0: 'A' },
    notes: { 0: `Nota pessoal ${payloadScript}` },
    questions: [{
      id: 'q1',
      topico: `Tópico ${payloadSvg}`,
      dificuldade: 'Difícil',
      banca: `FGV ${payloadImg}`,
      origin: `Material ${payloadSvg}`,
      enunciado: `Enunciado ${payloadScript}`,
      alternativas: {
        A: `Alt A ${payloadImg}`,
        B: 'Alt B',
        C: 'Alt C',
        D: 'Alt D',
        E: 'Alt E'
      },
      gabarito: 'A',
      pegadinha_fgv: `Pegadinha ${payloadSvg}`,
      comentario: `Comentário ${payloadImg}`
    }]
  };
  const metrics = {
    pct: 100, correct: 1, total: 1, avgSec: 120, guessCorrect: 0,
    byDiff: {
      'Intermediária': { correct: 0, total: 0 },
      'Difícil': { correct: 1, total: 1 },
      'Cirúrgica': { correct: 0, total: 0 }
    }
  };

  const pdfHtml = buildResultPdfHtml(rec, metrics, [{ q: rec.questions[0], idx: 0 }], {
    summary: true, alts: true, trap: true, comments: true, notes: true, lines: false
  });

  assert.ok(!pdfHtml.includes('<img'), 'Unescaped <img> tag found in PDF HTML');
  assert.ok(!pdfHtml.includes('<svg'), 'Unescaped <svg> tag found in PDF HTML');
  assert.ok(!pdfHtml.includes('<script'), 'Unescaped <script> tag found in PDF HTML');
  assert.ok(!pdfHtml.includes('onerror="window.__xss'), 'Unescaped event handler found in PDF HTML');
  assert.ok(pdfHtml.includes('&lt;img src=x onerror=&quot;window.__xss=1&quot;&gt;'), 'Escaped payload text must remain intact');

  // Verify Anki export template escapes gabarito too
  assert.ok(
    html.includes('<b>Gabarito: ${toAnkiHtml(q.gabarito)}</b>'),
    'Anki export must escape q.gabarito via toAnkiHtml'
  );
  assert.equal(escapeHtml(payloadScript), '&lt;/script&gt;&lt;script&gt;window.__xss=2&lt;/script&gt;');
});
