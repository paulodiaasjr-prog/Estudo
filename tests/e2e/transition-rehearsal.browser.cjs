'use strict';

/**
 * ESTUDO — Ensaio operacional final de transição em infraestrutura descartável.
 *
 * Reproduz ponta a ponta a transição real a partir do HTML efetivamente publicado em `main`
 * (`b8b9c6c197bd56eeb82e4107adc4a88f17efc0dd`) sobre o schema pré-S1 até o candidato integrado
 * (P1–P9 + S1 + S2c + Enforcement + CSP/SRI), incluindo:
 *   Fase 1: Operação real em `main` (`b8b9c6c`) com contas sintéticas (limpa, pendente offline,
 *           duas abas concorrentes e conta de rollback).
 *   Fase 2: Corte de manutenção no PostgreSQL descartável (S1 + S2c Fase A + S2c Fase B) ANTES
 *           de promover o frontend; observação empírica real do comportamento de `main` (`b8b9c6c`)
 *           diante de HTTP 403 / SQLSTATE 42501 (incluindo preservação de cache e ausência de UX F5).
 *   Fase 3: Troca do frontend (`main` -> candidato), verificação real de cabeçalhos HTTP
 *           (`/`, `/index.html`, `/config.js`, `/sync-core.js`, CSP/SRI, SHA-256), recarga e
 *           reconciliação das contas limpa e pendente preservando 100% do progresso local.
 *   Fase 4: Gravação de novos campos P7/P9 (`banca`, `modeTransitions`, `notes`, `confirmed`) na
 *           aba atualizada e prova de impossibilidade de sobrescrita por uma aba aberta ainda em
 *           `main` (`b8b9c6c`) via RPC legada ou PATCH direto, seguida de recarga e reconciliação.
 *   Fase 5A: Rollback seguro pré-P7/P9 (após limpeza da conta QA smoke) — Fase B -> Fase A -> S1,
 *            comprovando continuidade integral de `main` (`b8b9c6c`).
 *   Fase 5B: Prova empírica do risco pós-P7/P9 — demonstra que reabrir Fase B com dados P7/P9
 *            ativos permite que `main` (`b8b9c6c`) remova silenciosamente `modeTransitions`/`banca`,
 *            fundamentando a proibição operacional de rollback para `b8b9c6c` após gravações P7/P9.
 */

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { chromium } = require('playwright');

const { parseCloudflareHeaders, resolveHeadersForPath } = require('../helpers/serve-public-with-headers.cjs');

const SUPABASE_URL = process.env.ESTUDO_REHEARSAL_SUPABASE_URL || '';
const ANON_KEY = process.env.ESTUDO_REHEARSAL_ANON_KEY || '';
const SERVICE_KEY = process.env.ESTUDO_REHEARSAL_SERVICE_KEY || '';
const DB_URL = process.env.ESTUDO_REHEARSAL_DB_URL || '';
const MAIN_DIR = process.env.ESTUDO_REHEARSAL_MAIN_DIR || '';
const CANDIDATE_DIR = process.env.ESTUDO_REHEARSAL_CANDIDATE_DIR || path.join(__dirname, '..', '..', 'public');
const EXPECTED_MAIN_SHA256 = process.env.ESTUDO_REHEARSAL_MAIN_HTML_SHA256 || '';
const REPO_ROOT = path.join(__dirname, '..', '..');
const QA_DIR = path.join(REPO_ROOT, 'supabase', 'qa');
const HOST = '127.0.0.1';
const PORT = Number(process.env.ESTUDO_REHEARSAL_PORT || 4174);
const ORIGIN = `http://${HOST}:${PORT}`;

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

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function sha256Buf(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function assertDisposableEnvironment() {
  assert.equal(SUPABASE_URL, 'http://127.0.0.1:54321', 'Fail-closed: SUPABASE_URL deve ser http://127.0.0.1:54321');
  assert.ok(ANON_KEY && SERVICE_KEY, 'Fail-closed: ANON_KEY e SERVICE_KEY locais obrigatórios');
  assert.ok(DB_URL, 'Fail-closed: ESTUDO_REHEARSAL_DB_URL obrigatório');
  const parsedDb = new URL(DB_URL);
  assert.ok(
    parsedDb.hostname === '127.0.0.1' || parsedDb.hostname === 'localhost',
    `Fail-closed: DB_URL deve apontar exclusivamente para PostgreSQL local descartável, recebido ${parsedDb.hostname}`
  );
  assert.ok(MAIN_DIR && fs.existsSync(path.join(MAIN_DIR, 'index.html')), 'Fail-closed: MAIN_DIR inválido');
  assert.ok(fs.existsSync(path.join(CANDIDATE_DIR, 'index.html')), 'Fail-closed: CANDIDATE_DIR inválido');
  const mainHtmlHash = sha256File(path.join(MAIN_DIR, 'index.html'));
  const candHtmlHash = sha256File(path.join(CANDIDATE_DIR, 'index.html'));
  if (EXPECTED_MAIN_SHA256) {
    assert.equal(mainHtmlHash, EXPECTED_MAIN_SHA256, 'Fail-closed: HTML de main diverge do SHA-256 esperado de b8b9c6c');
  }
  assert.notEqual(mainHtmlHash, candHtmlHash, 'Fail-closed: main e candidato não podem ser idênticos');
  return { mainHtmlHash, candHtmlHash };
}

function cleanPgEnv() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('PG')) delete env[key];
  }
  return env;
}

function psqlFile(filePath) {
  execFileSync('psql', [DB_URL, '-v', 'ON_ERROR_STOP=1', '-f', filePath], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: cleanPgEnv()
  });
}

function psqlQuery(sql) {
  return execFileSync('psql', [DB_URL, '-v', 'ON_ERROR_STOP=1', '-t', '-A', '-c', sql], {
    encoding: 'utf8',
    env: cleanPgEnv()
  }).trim();
}

function startSwitchableServer(mainDir, candidateDir, configJsContent) {
  let mode = 'main';
  const loadRules = (dir) => {
    const p = path.join(dir, '_headers');
    return fs.existsSync(p) ? parseCloudflareHeaders(fs.readFileSync(p, 'utf8')) : [];
  };
  const rulesByMode = {
    main: loadRules(mainDir),
    candidate: loadRules(candidateDir)
  };
  const server = http.createServer((req, res) => {
    const urlPath = new URL(req.url || '/', ORIGIN).pathname;
    const activeDir = mode === 'main' ? mainDir : candidateDir;
    const rules = rulesByMode[mode];
    if (urlPath === '/config.js') {
      const hdrs = {
        'Content-Type': 'application/javascript; charset=utf-8',
        ...resolveHeadersForPath(rules, '/config.js', SUPABASE_URL)
      };
      res.writeHead(200, hdrs);
      res.end(configJsContent);
      return;
    }
    const safeRel = path.normalize(urlPath).replace(/^(\.\.[/\\])+/, '').replace(/^[/\\]+/, '');
    let targetPath = path.join(activeDir, safeRel || 'index.html');
    if (fs.existsSync(targetPath) && fs.statSync(targetPath).isDirectory()) {
      targetPath = path.join(targetPath, 'index.html');
    }
    if (!targetPath.startsWith(path.resolve(activeDir)) || !fs.existsSync(targetPath) || path.basename(targetPath) === '_headers') {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
    const ext = path.extname(targetPath).toLowerCase();
    const hdrs = {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      ...resolveHeadersForPath(rules, urlPath, SUPABASE_URL)
    };
    res.writeHead(200, hdrs);
    fs.createReadStream(targetPath).pipe(res);
  });

  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(PORT, HOST, () => {
      resolve({
        server,
        setMode(next) {
          assert.ok(next === 'main' || next === 'candidate', `Modo inválido: ${next}`);
          mode = next;
        },
        getMode() {
          return mode;
        },
        close() {
          return new Promise((done) => server.close(() => done()));
        }
      });
    });
  });
}

async function createDisposableUser(tag) {
  const email = `rehearsal-${tag}-${crypto.randomUUID().slice(0, 8)}@example.test`;
  const password = `QaReh!${crypto.randomBytes(12).toString('hex')}`;
  const res = await fetch(`${SUPABASE_URL}/auth/v1/admin/users`, {
    method: 'POST',
    headers: {
      apikey: SERVICE_KEY,
      authorization: `Bearer ${SERVICE_KEY}`,
      'content-type': 'application/json'
    },
    body: JSON.stringify({ email, password, email_confirm: true })
  });
  const body = await res.json();
  assert.equal(res.status, 200, `Falha ao criar conta sintética ${tag}: ${JSON.stringify(body)}`);
  return { id: body.id, email, password };
}

async function seedSyntheticBank() {
  const rows = [
    {
      id: `rehearsal-q1-${crypto.randomUUID().slice(0, 8)}`,
      origin: 'Material Ensaio Transicao',
      question: {
        enunciado: 'Questão sintética 1 do ensaio operacional de transição.',
        topico: 'Psicologia Juridica',
        dificuldade: 'Intermediária',
        banca: 'CESPE/CEBRASPE',
        origin: 'Material Ensaio Transicao',
        alternativas: { A: 'Op A', B: 'Op B', C: 'Op C', D: 'Op D', E: 'Op E' },
        gabarito: 'A',
        pegadinha_fgv: '',
        comentario: 'Comentário sintético 1.'
      }
    },
    {
      id: `rehearsal-q2-${crypto.randomUUID().slice(0, 8)}`,
      origin: 'Material Ensaio Transicao',
      question: {
        enunciado: 'Questão sintética 2 do ensaio operacional de transição.',
        topico: 'Etica Profissional',
        dificuldade: 'Básica',
        banca: 'FGV',
        origin: 'Material Ensaio Transicao',
        alternativas: { A: 'Op A', B: 'Op B', C: 'Op C', D: 'Op D', E: 'Op E' },
        gabarito: 'B',
        pegadinha_fgv: '',
        comentario: 'Comentário sintético 2.'
      }
    }
  ];
  const res = await fetch(`${SUPABASE_URL}/rest/v1/estudo_bank_questions`, {
    method: 'POST',
    headers: {
      apikey: SERVICE_KEY,
      authorization: `Bearer ${SERVICE_KEY}`,
      'content-type': 'application/json',
      prefer: 'return=minimal'
    },
    body: JSON.stringify(rows)
  });
  assert.ok(res.ok, `Falha ao semear questões sintéticas: HTTP ${res.status} ${await res.text()}`);
}

async function getPgStudentState(userId) {
  const raw = psqlQuery(
    `SELECT COALESCE(row_to_json(t)::text, 'null') FROM (SELECT user_id, revision, updated_at, data FROM public.estudo_student_states WHERE user_id = '${userId}'::uuid) t;`
  );
  return raw && raw !== 'null' ? JSON.parse(raw) : null;
}

async function getPgVersionCount(userId) {
  return Number(psqlQuery(`SELECT count(*) FROM public.estudo_student_state_versions WHERE user_id = '${userId}'::uuid;`));
}

async function getAccessTokenFromPage(page) {
  return page.evaluate(() => {
    const key = Object.keys(localStorage).find((k) => k.startsWith('sb-') && k.endsWith('-auth-token'));
    if (!key) return null;
    try {
      return JSON.parse(localStorage.getItem(key) || '{}').access_token || null;
    } catch {
      return null;
    }
  });
}

async function waitForSyncText(page, regex, timeout = 30000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const text = await page.locator('#syncStatus').textContent().catch(() => '');
    if (regex.test((text || '').trim())) return (text || '').trim();
    await page.waitForTimeout(150);
  }
  const actual = await page.locator('#syncStatus').textContent().catch(() => '<unavailable>');
  throw new Error(`Timeout aguardando #syncStatus =~ ${regex}; valor atual: "${actual}"`);
}

async function waitForVisible(page, selector, timeout = 30000) {
  await page.locator(selector).waitFor({ state: 'visible', timeout });
}

async function waitForHidden(page, selector, timeout = 30000) {
  await page.locator(selector).waitFor({ state: 'hidden', timeout });
}

async function readCache(page, userId) {
  return page.evaluate((uid) => {
    const raw = localStorage.getItem(`estudo_student_cache_v1:${uid}`);
    return raw ? JSON.parse(raw) : null;
  }, userId);
}

async function openAndLogin(browser, user) {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  const cspViolations = [];
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(String(err)));
  page.on('dialog', (dialog) => { dialog.accept().catch(() => {}); });
  await page.addInitScript(() => {
    window.__rehearsalCspViolations = [];
    document.addEventListener('securitypolicyviolation', (e) => {
      window.__rehearsalCspViolations.push({
        directive: e.violatedDirective,
        blockedURI: e.blockedURI
      });
    });
  });
  await page.route('**/*', (route) => {
    const u = new URL(route.request().url());
    return u.hostname === '127.0.0.1' || u.hostname === 'cdn.jsdelivr.net'
      ? route.continue()
      : route.abort();
  });
  await page.goto(ORIGIN, { waitUntil: 'domcontentloaded' });
  await waitForVisible(page, '#authEmail');
  await page.locator('#authEmail').fill(user.email);
  await page.locator('#authPassword').fill(user.password);
  await page.locator('#authSubmit').click();
  await waitForVisible(page, '.app-shell');
  await waitForHidden(page, '#authGate');
  await waitForSyncText(page, /^(Conta )?sincronizad[oa]$/i);
  return { ctx, page, cspViolations, pageErrors };
}

async function addStudyEvent(page, title, date = '2026-12-31') {
  await page.locator('.nav-btn[data-view="plan"]').click();
  await waitForVisible(page, '#studyEventTitle');
  await page.locator('#studyEventTitle').fill(title);
  await page.locator('#studyEventDate').fill(date);
  await page.locator('#studyEventForm button[type="submit"]').click();
}

async function run() {
  const { mainHtmlHash, candHtmlHash } = assertDisposableEnvironment();
  const candSyncCoreHash = sha256File(path.join(CANDIDATE_DIR, 'sync-core.js'));
  const configJsContent = `window.ESTUDO_CONFIG = ${JSON.stringify({ supabaseUrl: SUPABASE_URL, supabaseAnonKey: ANON_KEY })};\n`;
  const srv = await startSwitchableServer(MAIN_DIR, CANDIDATE_DIR, configJsContent);
  const browser = await chromium.launch({ headless: true });

  const contexts = [];
  const track = (entry) => {
    contexts.push(entry.ctx);
    return entry;
  };

  try {
    console.log(`[INIT] main(b8b9c6c) index.html SHA-256 = ${mainHtmlHash}`);
    console.log(`[INIT] candidate index.html     SHA-256 = ${candHtmlHash}`);
    console.log(`[INIT] candidate sync-core.js   SHA-256 = ${candSyncCoreHash}`);

    await seedSyntheticBank();

    // =========================================================================
    // FASE 1: Operação real em `main` (b8b9c6c) sobre o schema pré-S1
    // =========================================================================
    const userClean = await createDisposableUser('clean');
    const userPending = await createDisposableUser('pending');
    const userP7P9 = await createDisposableUser('p7p9');
    const userRollback = await createDisposableUser('rollback');

    // 1A: Conta limpa em main (b8b9c6c)
    const tabClean = track(await openAndLogin(browser, userClean));
    await addStudyEvent(tabClean.page, 'MAIN-CLEAN-E1');
    await waitForSyncText(tabClean.page, /^Sincronizado$/i);
    const cleanPg1 = await getPgStudentState(userClean.id);
    const cleanCache1 = await readCache(tabClean.page, userClean.id);
    assert.equal(cleanPg1?.revision, 1, 'Fase 1: userClean deveria estar na rev 1 em main');
    assert.equal(cleanCache1?.pending, false, 'Fase 1: cache limpo de main deve ter pending=false');
    assert.equal(cleanCache1?.recoveryGeneration, undefined, 'Fase 1: main não possui recoveryGeneration');
    assert.equal(cleanCache1?.syncedDigest, undefined, 'Fase 1: main não possui syncedDigest');

    // 1B: Conta pendente offline em main (b8b9c6c)
    const tabPending = track(await openAndLogin(browser, userPending));
    await addStudyEvent(tabPending.page, 'MAIN-BASE-E1');
    await waitForSyncText(tabPending.page, /^Sincronizado$/i);
    let offlineBlocked = 0;
    const blockOffline = (route) => {
      if (route.request().url().includes('/rest/v1/rpc/save_estudo_state')) offlineBlocked++;
      return route.abort('internetdisconnected');
    };
    await tabPending.ctx.route('**/rest/v1/**', blockOffline);
    await tabPending.page.route('**/rest/v1/**', blockOffline);
    await addStudyEvent(tabPending.page, 'MAIN-PENDING-OFFLINE-E2');
    const waitOfflineStart = Date.now();
    while (Date.now() - waitOfflineStart < 15000) {
      const c = await readCache(tabPending.page, userPending.id);
      if (offlineBlocked > 0 && c?.pending && c.data?.studyEvents?.some((e) => e.title === 'MAIN-PENDING-OFFLINE-E2')) break;
      await tabPending.page.waitForTimeout(150);
    }
    const pendingCacheOffline = await readCache(tabPending.page, userPending.id);
    assert.ok(offlineBlocked > 0, 'Fase 1: save_estudo_state offline deveria ter sido bloqueado');
    assert.equal(pendingCacheOffline?.pending, true, 'Fase 1: cache de main deve preservar pending=true');
    assert.equal(pendingCacheOffline?.revision, 1, 'Fase 1: cache de main deve preservar revision=1');
    assert.ok(pendingCacheOffline.data.studyEvents.some((e) => e.title === 'MAIN-PENDING-OFFLINE-E2'));

    // 1C: Duas abas independentes em main (b8b9c6c) para testar P7/P9 x aba legada aberta
    const tabC1 = track(await openAndLogin(browser, userP7P9));
    await addStudyEvent(tabC1.page, 'MAIN-C-INIT');
    await waitForSyncText(tabC1.page, /^Sincronizado$/i);
    const tabC2 = track(await openAndLogin(browser, userP7P9));
    const c2CacheInit = await readCache(tabC2.page, userP7P9.id);
    assert.equal(c2CacheInit?.revision, 1, 'Fase 1: tabC2 em main deve estar sincronizada na rev 1');

    // 1D: Conta dedicada ao ensaio de rollback
    const tabRollback = track(await openAndLogin(browser, userRollback));
    await addStudyEvent(tabRollback.page, 'ROLLBACK-PRE-E1');
    await waitForSyncText(tabRollback.page, /^Sincronizado$/i);
    assert.equal((await getPgStudentState(userRollback.id))?.revision, 1);

    console.log('PASS Fase 1: Baseline real em main (b8b9c6c) sobre schema pré-S1 validada (4 contas sintéticas).');

    // =========================================================================
    // FASE 2: Corte de manutenção no PostgreSQL (S1 + S2c Fase A + S2c Fase B)
    //         ANTES da promoção do frontend!
    // =========================================================================
    for (const sqlFile of [
      'candidate-state-rpc-only.sql',
      'candidate-rpc-grants.sql',
      'candidate-version-retention.sql',
      'candidate-deprecate-conflict-v1.sql',
      'candidate-recovery-generation.sql',
      'candidate-enforce-recovery-generation.sql'
    ]) {
      psqlFile(path.join(QA_DIR, sqlFile));
    }
    psqlQuery("NOTIFY pgrst, 'reload schema';");
    // Aguarda PostgREST recarregar o cache de schema e expor as novas RPCs S2c (sem PGRST202).
    const pgrstWaitStart = Date.now();
    let s2RpcExposed = false;
    const cleanJwt = await getAccessTokenFromPage(tabClean.page);
    while (Date.now() - pgrstWaitStart < 15000) {
      const probe = await fetch(`${SUPABASE_URL}/rest/v1/rpc/get_estudo_state_snapshot`, {
        method: 'POST',
        headers: { apikey: ANON_KEY, authorization: `Bearer ${cleanJwt}`, 'content-type': 'application/json' },
        body: '{}'
      });
      if (probe.status === 200) { s2RpcExposed = true; break; }
      await new Promise((r) => setTimeout(r, 300));
    }
    assert.ok(s2RpcExposed, 'Fase 2: PostgREST não expôs get_estudo_state_snapshot após NOTIFY pgrst');

    const genG1 = psqlQuery('SELECT recovery_generation::text FROM public.estudo_recovery_state WHERE id = 1;');
    assert.ok(genG1 && genG1.length >= 16, `Fase 2: recovery_generation inválida: ${genG1}`);
    const privCheck = psqlQuery(`
      SELECT json_build_object(
        'save_v1', has_function_privilege('authenticated', 'public.save_estudo_state(jsonb,bigint)', 'EXECUTE'),
        'resolve_v2', has_function_privilege('authenticated', 'public.resolve_estudo_sync_conflict_v2(text,jsonb,jsonb,bigint,bigint)', 'EXECUTE'),
        'restore_v1', has_function_privilege('authenticated', 'public.restore_estudo_state_version(uuid,bigint)', 'EXECUTE'),
        'snap_v2', has_function_privilege('authenticated', 'public.get_estudo_state_snapshot()', 'EXECUTE'),
        'save_v2', has_function_privilege('authenticated', 'public.save_estudo_state_v2(jsonb,bigint,uuid)', 'EXECUTE'),
        'resolve_v3', has_function_privilege('authenticated', 'public.resolve_estudo_sync_conflict_v3(text,jsonb,jsonb,bigint,bigint,uuid)', 'EXECUTE'),
        'restore_v2', has_function_privilege('authenticated', 'public.restore_estudo_state_version_v2(uuid,bigint,uuid)', 'EXECUTE'),
        'direct_update', has_table_privilege('authenticated', 'public.estudo_student_states', 'UPDATE')
      )::text;
    `);
    const privs = JSON.parse(privCheck);
    assert.equal(privs.save_v1, false, 'Fase 2: save_estudo_state legada deve estar bloqueada');
    assert.equal(privs.resolve_v2, false, 'Fase 2: resolve_v2 legada deve estar bloqueada');
    assert.equal(privs.restore_v1, false, 'Fase 2: restore_v1 legada deve estar bloqueada');
    assert.equal(privs.direct_update, false, 'Fase 2: UPDATE direto na tabela deve estar bloqueado (A-04)');
    assert.equal(privs.snap_v2 && privs.save_v2 && privs.resolve_v3 && privs.restore_v2, true, 'Fase 2: 4 RPCs S2c devem estar liberadas');

    // Observação empírica real da aba `main` (b8b9c6c) contra Fase B (42501)
    await tabPending.page.unroute('**/rest/v1/**', blockOffline);
    await tabPending.ctx.unroute('**/rest/v1/**', blockOffline);

    const legacy42501Promise = tabPending.page.waitForResponse(
      (r) => new URL(r.url()).pathname.endsWith('/rest/v1/rpc/save_estudo_state'),
      { timeout: 25000 }
    );
    await addStudyEvent(tabPending.page, 'MAIN-DURING-CUTOVER-E3');
    const legacyResp = await legacy42501Promise;
    const legacyRespJson = await legacyResp.json();
    assert.equal(legacyResp.status(), 403, `Fase 2: esperado HTTP 403 em main->save_estudo_state, obtido ${legacyResp.status()}`);
    assert.equal(legacyRespJson.code, '42501', `Fase 2: esperado SQLSTATE 42501, obtido ${JSON.stringify(legacyRespJson)}`);

    const pillInMainAfter42501 = await waitForSyncText(tabPending.page, /Falha ao sincronizar — nova tentativa/i);
    // Comprova honestamente o comportamento real de main (b8b9c6c): NÃO orienta F5 e agenda retry de 20s,
    // mas preserva 100% do progresso local no cache e não grava nada no banco.
    assert.equal(
      /atualize a página|F5/i.test(pillInMainAfter42501),
      false,
      'Fase 2: main (b8b9c6c) não possui UX de F5 — comportamento registrado sem extrapolar'
    );
    const pendingCacheCutover = await readCache(tabPending.page, userPending.id);
    assert.equal(pendingCacheCutover?.pending, true);
    assert.equal(pendingCacheCutover?.revision, 1);
    const pendingTitles = (pendingCacheCutover?.data?.studyEvents || []).map((e) => e.title);
    assert.ok(
      pendingTitles.includes('MAIN-BASE-E1') &&
      pendingTitles.includes('MAIN-PENDING-OFFLINE-E2') &&
      pendingTitles.includes('MAIN-DURING-CUTOVER-E3'),
      `Fase 2: cache local em main perdeu eventos durante 42501: ${JSON.stringify(pendingTitles)}`
    );
    const pendingPgCutover = await getPgStudentState(userPending.id);
    assert.equal(pendingPgCutover?.revision, 1, 'Fase 2: gravação legada bloqueada não pode alterar revisão no PG');
    assert.equal(pendingPgCutover.data.studyEvents.length, 1, 'Fase 2: PG deve manter apenas MAIN-BASE-E1');

    // Prova direta A-04 com JWT real da aba main (PATCH na tabela)
    const pendingJwt = await getAccessTokenFromPage(tabPending.page);
    assert.ok(pendingJwt, 'Fase 2: JWT da aba main ausente');
    const directPatchRes = await fetch(`${SUPABASE_URL}/rest/v1/estudo_student_states?user_id=eq.${userPending.id}`, {
      method: 'PATCH',
      headers: {
        apikey: ANON_KEY,
        authorization: `Bearer ${pendingJwt}`,
        'content-type': 'application/json'
      },
      body: JSON.stringify({ data: { tampered: true } })
    });
    const directPatchBody = await directPatchRes.json();
    assert.equal(directPatchRes.status, 403, 'Fase 2: PATCH direto na tabela deve retornar 403 (A-04)');
    assert.equal(directPatchBody.code, '42501', 'Fase 2: PATCH direto deve retornar SQLSTATE 42501');

    console.log(`PASS Fase 2: S1+S2c Fase A+B aplicados (gen=${genG1}); main(b8b9c6c) bloqueado com HTTP 403/42501 (pill="${pillInMainAfter42501}"), cache local preservado (3 eventos), PATCH direto bloqueado.`);

    // =========================================================================
    // FASE 3: Troca do frontend (main -> candidato), verificação real de
    //         cabeçalhos/SHA e reconciliação pós-recarga
    // =========================================================================
    srv.setMode('candidate');

    const rootRes = await fetch(`${ORIGIN}/`);
    const rootBuf = Buffer.from(await rootRes.arrayBuffer());
    const idxRes = await fetch(`${ORIGIN}/index.html`);
    const idxBuf = Buffer.from(await idxRes.arrayBuffer());
    const cfgRes = await fetch(`${ORIGIN}/config.js`);
    const syncCoreRes = await fetch(`${ORIGIN}/sync-core.js`);
    const syncCoreBuf = Buffer.from(await syncCoreRes.arrayBuffer());

    assert.equal(rootRes.status, 200);
    assert.equal(rootRes.headers.get('cache-control'), 'no-cache', 'Fase 3: GET / deve responder Cache-Control: no-cache');
    assert.equal(idxRes.headers.get('cache-control'), 'no-cache', 'Fase 3: GET /index.html deve responder Cache-Control: no-cache');
    assert.equal(cfgRes.headers.get('cache-control'), 'no-store', 'Fase 3: GET /config.js deve responder Cache-Control: no-store');
    assert.equal(rootRes.headers.get('x-frame-options'), 'DENY');
    assert.equal(rootRes.headers.get('x-content-type-options'), 'nosniff');
    const rootCsp = rootRes.headers.get('content-security-policy') || '';
    assert.ok(rootCsp.includes("script-src 'self'") && !/script-src[^;]*unsafe-inline/i.test(rootCsp), 'Fase 3: CSP estrita ausente em /');
    assert.equal(sha256Buf(rootBuf), candHtmlHash, 'Fase 3: SHA-256 de GET / diverge do candidato');
    assert.equal(sha256Buf(idxBuf), candHtmlHash, 'Fase 3: SHA-256 de GET /index.html diverge do candidato');
    assert.equal(sha256Buf(syncCoreBuf), candSyncCoreHash, 'Fase 3: SHA-256 de GET /sync-core.js diverge do candidato');

    // 3A: Recarga da conta limpa (main -> candidato)
    await tabClean.page.reload({ waitUntil: 'domcontentloaded' });
    await waitForVisible(tabClean.page, '.app-shell');
    await waitForSyncText(tabClean.page, /^Sincronizado$/i);
    const cleanModalHidden = await tabClean.page.locator('#syncConflictModal').evaluate((el) => el.classList.contains('hidden'));
    assert.equal(cleanModalHidden, true, 'Fase 3A: conta limpa não deve abrir modal de conflito ao migrar para S2c');
    const cleanCacheAfter = await readCache(tabClean.page, userClean.id);
    assert.equal(cleanCacheAfter?.recoveryGeneration, genG1, 'Fase 3A: cache limpo deveria adotar recoveryGeneration G1');
    assert.ok(cleanCacheAfter?.syncedDigest, 'Fase 3A: cache limpo deveria registrar syncedDigest');
    assert.equal(cleanCacheAfter?.pending, false);
    assert.ok(cleanCacheAfter.data.studyEvents.some((e) => e.title === 'MAIN-CLEAN-E1'));
    assert.equal((await tabClean.page.evaluate(() => window.__rehearsalCspViolations.length)), 0, 'Fase 3A: 0 violações CSP');

    // 3B: Recarga da conta pendente (main com 3 eventos locais -> candidato)
    await tabPending.page.reload({ waitUntil: 'domcontentloaded' });
    await waitForVisible(tabPending.page, '.app-shell');
    await waitForVisible(tabPending.page, '#syncConflictModal');
    await waitForVisible(tabPending.page, '#btnKeepLocalVersion');
    const pendingCachePreResolve = await readCache(tabPending.page, userPending.id);
    const preResolveTitles = (pendingCachePreResolve?.data?.studyEvents || []).map((e) => e.title);
    assert.ok(
      preResolveTitles.includes('MAIN-BASE-E1') &&
      preResolveTitles.includes('MAIN-PENDING-OFFLINE-E2') &&
      preResolveTitles.includes('MAIN-DURING-CUTOVER-E3'),
      `Fase 3B: candidato não preservou os 3 eventos locais pendentes de main: ${JSON.stringify(preResolveTitles)}`
    );
    assert.equal(pendingCachePreResolve?.syncConflict?.manualOnly, true, 'Fase 3B: cache pré-S2 pendente exige escolha explícita (manualOnly)');

    const resolveRespPromise = tabPending.page.waitForResponse(
      (r) => new URL(r.url()).pathname.endsWith('/rest/v1/rpc/resolve_estudo_sync_conflict_v3') && r.ok(),
      { timeout: 25000 }
    );
    await tabPending.page.locator('#btnKeepLocalVersion').click();
    await resolveRespPromise;
    await waitForHidden(tabPending.page, '#syncConflictModal');
    await waitForSyncText(tabPending.page, /^Sincronizado$/i);

    const pendingPgAfter = await getPgStudentState(userPending.id);
    const pendingCacheAfter = await readCache(tabPending.page, userPending.id);
    const pendingVersionCount = await getPgVersionCount(userPending.id);
    const pgAfterTitles = (pendingPgAfter?.data?.studyEvents || []).map((e) => e.title);
    assert.equal(pendingPgAfter?.revision, 2, 'Fase 3B: reconciliação deveria promover revisão para 2');
    assert.ok(
      pgAfterTitles.includes('MAIN-BASE-E1') &&
      pgAfterTitles.includes('MAIN-PENDING-OFFLINE-E2') &&
      pgAfterTitles.includes('MAIN-DURING-CUTOVER-E3'),
      `Fase 3B: PostgreSQL não recebeu todos os 3 eventos reconciliados: ${JSON.stringify(pgAfterTitles)}`
    );
    assert.equal(pendingCacheAfter?.pending, false);
    assert.equal(pendingCacheAfter?.recoveryGeneration, genG1);
    assert.ok(pendingVersionCount >= 1, `Fase 3B: snapshot da versão anterior deveria existir no histórico (obtido ${pendingVersionCount})`);
    assert.equal((await tabPending.page.evaluate(() => window.__rehearsalCspViolations.length)), 0, 'Fase 3B: 0 violações CSP');

    console.log(`PASS Fase 3: Cabeçalhos reais validados (/, /index.html=no-cache, /config.js=no-store, CSP estrita, SHA-256 exato); conta limpa adotou S2c sem conflito; conta pendente de main reconciliou 3/3 eventos na rev 2 com ${pendingVersionCount} snapshot(s) preservado(s).`);

    // =========================================================================
    // FASE 4: Gravação de campos P7/P9 na aba atualizada (tabC1) vs tentativas
    //         da aba aberta legada (tabC2 ainda em main b8b9c6c)
    // =========================================================================
    await tabC1.page.reload({ waitUntil: 'domcontentloaded' });
    await waitForVisible(tabC1.page, '.app-shell');
    await waitForSyncText(tabC1.page, /^Sincronizado$/i);

    const p7p9Backup = {
      schemaVersion: 1,
      uiThemeVersion: 2,
      theme: 'dark',
      updatedAt: Date.now(),
      srs: {},
      srsConfig: { preset: 'default', batchLimit: 15, includeUncertain: true },
      studyEvents: [],
      bankStudy: { favorites: {}, review: {}, consulted: {} },
      activeExam: null,
      activeExams: [],
      history: [
        {
          id: 'sim_p7p9_rehearsal_1',
          title: 'Simulado Misto P7/P9 Ensaio',
          mode: 'prova',
          timerType: 'up',
          countdownSec: 3600,
          hideDifficulty: false,
          questions: [
            {
              enunciado: 'Questão sintética 1 do ensaio operacional de transição.',
              topico: 'Psicologia Juridica',
              dificuldade: 'Intermediária',
              banca: 'CESPE/CEBRASPE',
              origin: 'Material Ensaio Transicao',
              alternativas: { A: 'Op A', B: 'Op B', C: 'Op C', D: 'Op D', E: 'Op E' },
              gabarito: 'A',
              pegadinha_fgv: '',
              comentario: 'Comentário sintético 1.'
            }
          ],
          currentIndex: 0,
          answers: { 0: 'A' },
          confirmed: { 0: true },
          eliminated: {},
          flagged: {},
          certainty: {},
          notes: { 0: 'Nota pessoal P9 preservada' },
          errorCauses: {},
          timePerQ: { 0: 42 },
          elapsedSec: 42,
          modeTransitions: [{ from: 'estudo', to: 'prova', at: '2026-12-31T10:02:00.000Z', elapsedSec: 20, questionIndex: 0 }],
          startedAt: '2026-12-31T10:00:00.000Z',
          finishedAt: '2026-12-31T10:05:00.000Z'
        }
      ]
    };

    await tabC1.page.locator('.nav-btn[data-view="backup"]').click();
    await waitForVisible(tabC1.page, '#btnImportBackupMerge');
    const saveV2P7P9Promise = tabC1.page.waitForResponse(
      (r) => new URL(r.url()).pathname.endsWith('/rest/v1/rpc/save_estudo_state_v2') && r.ok(),
      { timeout: 25000 }
    );
    const chooserPromise = tabC1.page.waitForEvent('filechooser');
    await tabC1.page.locator('#btnImportBackupMerge').click();
    await (await chooserPromise).setFiles({
      name: 'p7p9-rehearsal.json',
      mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify(p7p9Backup))
    });
    await saveV2P7P9Promise;
    await waitForSyncText(tabC1.page, /^Sincronizado$/i);

    const p7p9PgBeforeAttack = await getPgStudentState(userP7P9.id);
    assert.equal(p7p9PgBeforeAttack?.revision, 2, 'Fase 4: gravação P7/P9 deveria alcançar rev 2');
    const savedHist = p7p9PgBeforeAttack.data.history.find((h) => h.id === 'sim_p7p9_rehearsal_1');
    assert.equal(savedHist?.questions?.[0]?.banca, 'CESPE/CEBRASPE', 'Fase 4: banca P7 deveria estar persistida no PG');
    assert.equal(savedHist?.modeTransitions?.length, 1, 'Fase 4: modeTransitions P9 deveria estar persistido no PG');
    assert.equal(savedHist?.notes?.['0'], 'Nota pessoal P9 preservada');
    assert.equal(savedHist?.confirmed?.['0'], true);

    // Agora testa a aba aberta legada tabC2 (AINDA rodando main b8b9c6c, sem recarregar!)
    // 1) Edição pela UI de main b8b9c6c -> save_estudo_state rejeitado com 403/42501
    const c2LegacyRespPromise = tabC2.page.waitForResponse(
      (r) => new URL(r.url()).pathname.endsWith('/rest/v1/rpc/save_estudo_state'),
      { timeout: 25000 }
    );
    await addStudyEvent(tabC2.page, 'LEGACY-TAB-C2-EDIT');
    const c2LegacyResp = await c2LegacyRespPromise;
    const c2LegacyJson = await c2LegacyResp.json();
    assert.equal(c2LegacyResp.status(), 403, 'Fase 4: aba legada aberta deve receber 403 em save_estudo_state');
    assert.equal(c2LegacyJson.code, '42501', 'Fase 4: aba legada aberta deve receber 42501');

    // 2) Pior caso: tentativa direta de save_estudo_state com revisão atualizada (2) e payload sem P7/P9
    //    usando o JWT real da aba legada tabC2
    const c2Jwt = await getAccessTokenFromPage(tabC2.page);
    const strippedPayload = JSON.parse(JSON.stringify(p7p9PgBeforeAttack.data));
    delete strippedPayload.history[0].modeTransitions;
    delete strippedPayload.history[0].questions[0].banca;
    const c2ForcedRpcRes = await fetch(`${SUPABASE_URL}/rest/v1/rpc/save_estudo_state`, {
      method: 'POST',
      headers: {
        apikey: ANON_KEY,
        authorization: `Bearer ${c2Jwt}`,
        'content-type': 'application/json'
      },
      body: JSON.stringify({ p_data: strippedPayload, p_expected_revision: 2 })
    });
    const c2ForcedRpcJson = await c2ForcedRpcRes.json();
    assert.equal(c2ForcedRpcRes.status, 403);
    assert.equal(c2ForcedRpcJson.code, '42501', 'Fase 4: chamada forçada a save_estudo_state com rev 2 deve ser bloqueada (42501)');

    // 3) Tentativa de PATCH direto na tabela com JWT de tabC2 -> 42501 (A-04)
    const c2DirectPatch = await fetch(`${SUPABASE_URL}/rest/v1/estudo_student_states?user_id=eq.${userP7P9.id}`, {
      method: 'PATCH',
      headers: {
        apikey: ANON_KEY,
        authorization: `Bearer ${c2Jwt}`,
        'content-type': 'application/json'
      },
      body: JSON.stringify({ data: strippedPayload })
    });
    assert.equal(c2DirectPatch.status, 403);
    assert.equal((await c2DirectPatch.json()).code, '42501');

    // Confirma no PostgreSQL que 100% dos campos P7/P9 permanecem intocados
    const p7p9PgAfterAttack = await getPgStudentState(userP7P9.id);
    assert.equal(p7p9PgAfterAttack?.revision, 2, 'Fase 4: revisão no PG não pode mudar após tentativas legadas');
    const intactHist = p7p9PgAfterAttack.data.history.find((h) => h.id === 'sim_p7p9_rehearsal_1');
    assert.equal(intactHist?.questions?.[0]?.banca, 'CESPE/CEBRASPE', 'Fase 4: banca P7 deve permanecer intacta');
    assert.deepEqual(intactHist?.modeTransitions, p7p9Backup.history[0].modeTransitions, 'Fase 4: modeTransitions P9 deve permanecer intacto');
    assert.equal(intactHist?.notes?.['0'], 'Nota pessoal P9 preservada');
    assert.equal(intactHist?.confirmed?.['0'], true);

    // 4) Recarga final de tabC2 para o candidato -> preserva edição local e reconcilia sem perda silenciosa
    await tabC2.page.reload({ waitUntil: 'domcontentloaded' });
    await waitForVisible(tabC2.page, '.app-shell');
    await waitForVisible(tabC2.page, '#syncConflictModal');
    const c2CachePreResolve = await readCache(tabC2.page, userP7P9.id);
    assert.ok(
      c2CachePreResolve?.data?.studyEvents?.some((e) => e.title === 'LEGACY-TAB-C2-EDIT'),
      'Fase 4: edição local da aba legada deveria ser preservada após atualização'
    );
    const c2ResolvePromise = tabC2.page.waitForResponse(
      (r) => new URL(r.url()).pathname.endsWith('/rest/v1/rpc/resolve_estudo_sync_conflict_v3') && r.ok(),
      { timeout: 25000 }
    );
    await tabC2.page.locator('#btnUseCloudVersion').click();
    await c2ResolvePromise;
    await waitForHidden(tabC2.page, '#syncConflictModal');
    await waitForSyncText(tabC2.page, /^Sincronizado$/i);
    const c2FinalCache = await readCache(tabC2.page, userP7P9.id);
    const c2FinalHist = c2FinalCache?.data?.history?.find((h) => h.id === 'sim_p7p9_rehearsal_1');
    assert.equal(c2FinalHist?.questions?.[0]?.banca, 'CESPE/CEBRASPE');
    assert.equal(c2FinalHist?.modeTransitions?.length, 1);
    assert.ok((await getPgVersionCount(userP7P9.id)) >= 1, 'Fase 4: versão local descartada de tabC2 deve ser salva no histórico');

    console.log('PASS Fase 4: Campos P7/P9 (banca, modeTransitions, notes, confirmed) gravados na rev 2; aba legada b8b9c6c bloqueada em 100% das tentativas (UI/RPC/PATCH -> 42501); após reload, reconciliou preservando histórico.');

    // =========================================================================
    // FASE 5A: Rollback seguro pré-P7/P9 (após limpar conta QA smoke P7/P9)
    // =========================================================================
    srv.setMode('main');

    // Confirma que tabRollback (em main b8b9c6c) ainda está bloqueada pela Fase B
    const rbBlockedPromise = tabRollback.page.waitForResponse(
      (r) => new URL(r.url()).pathname.endsWith('/rest/v1/rpc/save_estudo_state'),
      { timeout: 25000 }
    );
    await addStudyEvent(tabRollback.page, 'ROLLBACK-DURING-ENFORCE');
    const rbBlockedResp = await rbBlockedPromise;
    assert.equal(rbBlockedResp.status(), 403);
    assert.equal((await rbBlockedResp.json()).code, '42501');

    // Simula a regra do roteiro: antes de reabrir Fase B em aborto dentro da janela,
    // limpar quaisquer registros P7/P9 gravados pela conta dedicada de smoke QA!
    psqlQuery(`DELETE FROM public.estudo_student_state_versions WHERE user_id = '${userP7P9.id}'::uuid;`);
    psqlQuery(`DELETE FROM public.estudo_student_states WHERE user_id = '${userP7P9.id}'::uuid;`);
    assert.equal(await getPgStudentState(userP7P9.id), null, 'Fase 5A: estado QA smoke P7/P9 deve ser limpo antes do rollback');

    // Rollback Fase B -> Fase A (mantendo S1 ativo para provar compatibilidade de main com S1)
    psqlFile(path.join(QA_DIR, 'rollback-enforce-recovery-generation.sql'));
    psqlFile(path.join(QA_DIR, 'rollback-recovery-generation.sql'));
    psqlQuery("NOTIFY pgrst, 'reload schema';");
    await new Promise((r) => setTimeout(r, 1000));

    // Recarrega tabRollback em main (b8b9c6c) e comprova que volta a gravar normalmente sobre S1!
    await tabRollback.page.reload({ waitUntil: 'domcontentloaded' });
    await waitForVisible(tabRollback.page, '.app-shell');
    await waitForSyncText(tabRollback.page, /^Sincronizado$/i);
    assert.equal((await getPgStudentState(userRollback.id))?.revision, 2, 'Fase 5A: pendência de main deveria convergir após rollback de Fase B+A (S1 ainda ativo)');
    await addStudyEvent(tabRollback.page, 'ROLLBACK-POST-S1-E2');
    await waitForSyncText(tabRollback.page, /^Sincronizado$/i);
    assert.equal((await getPgStudentState(userRollback.id))?.revision, 3, 'Fase 5A: main b8b9c6c deve operar normalmente após rollback de S2c (com S1 ativo)');

    // Rollback completo do Bloco S1 em ordem reversa -> comprova restauração integral da baseline pré-S1
    for (const rbFile of [
      'rollback-deprecate-conflict-v1.sql',
      'rollback-version-retention.sql',
      'rollback-rpc-grants.sql',
      'rollback-state-rpc-only.sql'
    ]) {
      psqlFile(path.join(QA_DIR, rbFile));
    }
    psqlQuery("NOTIFY pgrst, 'reload schema';");
    await new Promise((r) => setTimeout(r, 1000));
    await addStudyEvent(tabRollback.page, 'ROLLBACK-FULL-BASELINE-E3');
    await waitForSyncText(tabRollback.page, /^Sincronizado$/i);
    const rbFinalPg = await getPgStudentState(userRollback.id);
    assert.equal(rbFinalPg?.revision, 4, 'Fase 5A: main b8b9c6c deve gravar normalmente após rollback integral até baseline');

    console.log('PASS Fase 5A: Rollback pré-P7/P9 (após limpeza de QA smoke) validado em 2 estágios (pós-S2c/com S1 e baseline integral), com main b8b9c6c convergindo até rev 4.');

    // =========================================================================
    // FASE 5B: Prova empírica do perigo de reabrir Fase B com dados P7/P9 ativos
    //          (fundamenta a proibição operacional pós-promoção)
    // =========================================================================
    const userHazard = await createDisposableUser('hazard');
    const hazardPayload = JSON.stringify({
      schemaVersion: 1,
      uiThemeVersion: 2,
      theme: 'dark',
      updatedAt: Date.now(),
      srs: {},
      srsConfig: { preset: 'default', batchLimit: 15, includeUncertain: true },
      studyEvents: [],
      bankStudy: { favorites: {}, review: {}, consulted: {} },
      activeExam: null,
      activeExams: [],
      history: p7p9Backup.history
    }).replace(/'/g, "''");
    psqlQuery(`INSERT INTO public.estudo_student_states (user_id, data, revision) VALUES ('${userHazard.id}'::uuid, '${hazardPayload}'::jsonb, 1);`);
    const hazardBefore = await getPgStudentState(userHazard.id);
    assert.equal(hazardBefore.data.history[0].questions[0].banca, 'CESPE/CEBRASPE');
    assert.equal(hazardBefore.data.history[0].modeTransitions.length, 1);

    const tabHazard = track(await openAndLogin(browser, userHazard));
    await addStudyEvent(tabHazard.page, 'HAZARD-MAIN-EDIT-WITH-FASEB-OPEN');
    await waitForSyncText(tabHazard.page, /^Sincronizado$/i);
    const hazardAfter = await getPgStudentState(userHazard.id);
    assert.equal(hazardAfter.revision, 2);
    const strippedModeTransitions = hazardAfter.data.history[0].modeTransitions;
    const afterBanca = hazardAfter.data.history[0].questions[0].banca;
    assert.equal(strippedModeTransitions, undefined, 'Fase 5B: esperado que main b8b9c6c remova modeTransitions (ensureRecordSchema fixo) quando Fase B está aberta');
    assert.equal(afterBanca, 'CESPE/CEBRASPE', 'Fase 5B: sanitizeQuestion em main b8b9c6c preserva banca via spread ...q');

    console.log('PASS Fase 5B (PROVA EMPÍRICA DE RISCO): Com Fase B aberta sobre dados P7/P9, uma edição trivial em main (b8b9c6c) apagou silenciosamente modeTransitions (P9) na rev 2 (enquanto q.banca passou via ...q em sanitizeQuestion) — confirmando a proibição operacional de rollback para main/Fase B após gravações P7/P9.');
    console.log('ALL REHEARSAL PHASES PASSED (1, 2, 3, 4, 5A, 5B).');
    console.log(`::notice title=Transition Rehearsal Summary::PASS 6/6 fases (1,2,3,4,5A,5B) | main=${mainHtmlHash.slice(0, 12)} cand=${candHtmlHash.slice(0, 12)} gen=${genG1} | main42501Pill="${pillInMainAfter42501}" | pendingReconciled=3/3(rev2,snaps=${pendingVersionCount}) | P7P9IntactUnderLegacyAttack=true | preP7P9Rollback=rev4 | postP7P9ModeTransitionsStripped=true(bancaPassedThrough=true)`);
  } finally {
    for (const ctx of contexts) {
      try { await ctx.unrouteAll({ behavior: 'ignoreErrors' }); } catch (_) {}
      try { await ctx.close(); } catch (_) {}
    }
    await browser.close();
    await srv.close();
  }
}

run().catch((err) => {
  const detail = String(err && err.stack ? err.stack : err).replace(/\r?\n/g, ' | ').slice(0, 1500);
  console.log(`::error title=Transition Rehearsal Failure::${detail}`);
  console.error('TRANSITION REHEARSAL FAILED:', err);
  process.exit(1);
});
