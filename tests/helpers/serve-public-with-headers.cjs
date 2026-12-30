'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8'
};

function parseCloudflareHeaders(content) {
  const rules = [];
  let current = null;
  for (const rawLine of String(content || '').split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (!/^\s/.test(rawLine)) {
      current = { pattern: trimmed, headers: [] };
      rules.push(current);
    } else if (current) {
      const idx = trimmed.indexOf(':');
      if (idx > 0) {
        current.headers.push([trimmed.slice(0, idx).trim(), trimmed.slice(idx + 1).trim()]);
      }
    }
  }
  return rules;
}

function matchesPattern(pathname, pattern) {
  if (pattern === '/*') return true;
  if (pattern === pathname) return true;
  if (pattern === '/index.html' && pathname === '/') return true;
  if (pattern.endsWith('/*')) {
    const prefix = pattern.slice(0, -1);
    return pathname.startsWith(prefix);
  }
  return false;
}

function resolveHeadersForPath(rules, pathname, extraConnectSrc = '') {
  const out = {};
  for (const rule of rules) {
    if (!matchesPattern(pathname, rule.pattern)) continue;
    for (const [k, v] of rule.headers) {
      out[k] = v;
    }
  }
  if (extraConnectSrc && out['Content-Security-Policy']) {
    out['Content-Security-Policy'] = out['Content-Security-Policy'].replace(
      /(connect-src\s+[^;]+)/i,
      `$1 ${extraConnectSrc.trim()}`
    );
  }
  return out;
}

function startStaticServer({
  publicDir = path.join(__dirname, '..', '..', 'public'),
  host = '127.0.0.1',
  port = 4173,
  extraConnectSrc = process.env.ESTUDO_QA_EXTRA_CONNECT_SRC || ''
} = {}) {
  const headersPath = path.join(publicDir, '_headers');
  const rules = fs.existsSync(headersPath)
    ? parseCloudflareHeaders(fs.readFileSync(headersPath, 'utf8'))
    : [];

  const server = http.createServer((req, res) => {
    const urlPath = new URL(req.url || '/', `http://${host}:${port}`).pathname;
    const safeRel = path.normalize(urlPath).replace(/^(\.\.[/\\])+/, '').replace(/^[/\\]+/, '');
    let targetPath = path.join(publicDir, safeRel || 'index.html');
    if (fs.existsSync(targetPath) && fs.statSync(targetPath).isDirectory()) {
      targetPath = path.join(targetPath, 'index.html');
    }
    if (!targetPath.startsWith(path.resolve(publicDir)) || !fs.existsSync(targetPath) || path.basename(targetPath) === '_headers') {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
    const ext = path.extname(targetPath).toLowerCase();
    const hdrs = {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      ...resolveHeadersForPath(rules, urlPath, extraConnectSrc)
    };
    res.writeHead(200, hdrs);
    fs.createReadStream(targetPath).pipe(res);
  });

  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(port, host, () => resolve({ server, rules, address: server.address() }));
  });
}

if (require.main === module) {
  const port = Number(process.argv[2] || process.env.PORT || 4173);
  const host = process.argv[3] || '127.0.0.1';
  startStaticServer({ host, port })
    .then(() => {
      process.stdout.write(`ESTUDO QA static server listening on http://${host}:${port}\n`);
    })
    .catch((err) => {
      process.stderr.write(`Failed to start QA static server: ${err.message}\n`);
      process.exit(1);
    });
}

module.exports = { parseCloudflareHeaders, resolveHeadersForPath, startStaticServer };
