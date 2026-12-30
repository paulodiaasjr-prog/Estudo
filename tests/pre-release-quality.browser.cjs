'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const { chromium } = require('playwright');

const syncCore = require('../public/sync-core.js');
const { parseCloudflareHeaders, resolveHeadersForPath, startStaticServer } = require('./helpers/serve-public-with-headers.cjs');

const publicDir = path.join(__dirname, '..', 'public');
const html = fs.readFileSync(path.join(publicDir, 'index.html'), 'utf8');
const core = fs.readFileSync(path.join(publicDir, 'sync-core.js'), 'utf8');
const headersRaw = fs.readFileSync(path.join(publicDir, '_headers'), 'utf8');
const headerRules = parseCloudflareHeaders(headersRaw);

const INIT_MARKER = '    loadDb();\n  })();';
assert.equal(html.split(INIT_MARKER).length, 2, 'Expected unique init marker in public/index.html');

function buildFixtureHtml(extraInitJs) {
  const patched = html.replace(INIT_MARKER, `\n${extraInitJs}\n  })();`);
  const inlineBlocks = [...patched.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)]
    .filter((m) => !/\bsrc=/i.test(m[1]) && m[2].trim());
  assert.equal(inlineBlocks.length, 1, 'Expected single inline script block in fixture');
  const hash = crypto.createHash('sha256').update(inlineBlocks[0][2], 'utf8').digest('base64');
  const rootHdrs = resolveHeadersForPath(headerRules, '/index.html');
  const strictCsp = rootHdrs['Content-Security-Policy'].replace(/'sha256-[^']+'/, `'sha256-${hash}'`);
  assert.ok(!/script-src[^;]*'unsafe-inline'/i.test(strictCsp), 'Fixture CSP must still forbid unsafe-inline in script-src');
  return { body: patched, headers: { ...rootHdrs, 'Content-Security-Policy': strictCsp } };
}

function relativeLuminanceRgb(r, g, b) {
  const lin = [r, g, b].map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
}

function parseRgb(str) {
  const m = String(str || '').match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/i);
  assert.ok(m, `Could not parse rgb color: ${str}`);
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function contrastRatioRgb(rgbA, rgbB) {
  const l1 = relativeLuminanceRgb(...rgbA);
  const l2 = relativeLuminanceRgb(...rgbB);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

async function run() {
  const browser = await chromium.launch({
    ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}),
    headless: true,
    args: ['--no-sandbox']
  });

  try {
    // =========================================================================
    // 1. A-21 / A-10: REAL unmodified public/index.html + public/_headers CSP
    // =========================================================================
    const { server, address } = await startStaticServer({ publicDir, host: '127.0.0.1', port: 0 });
    try {
      const baseUrl = `http://127.0.0.1:${address.port}`;
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const page = await ctx.newPage();
      const pageErrors = [];
      const cspViolations = [];
      page.on('pageerror', (e) => pageErrors.push(e.message));
      await page.addInitScript(() => {
        window.__cspViolations = [];
        document.addEventListener('securitypolicyviolation', (ev) => {
          window.__cspViolations.push({
            directive: ev.violatedDirective,
            effective: ev.effectiveDirective,
            blocked: ev.blockedURI
          });
        });
      });
      await page.route('https://cdn.jsdelivr.net/**', (route) => route.fulfill({
        status: 200,
        contentType: 'application/javascript',
        body: 'window.supabase = { tampered: true };'
      }));
      const resp = await page.goto(`${baseUrl}/`, { waitUntil: 'domcontentloaded' });
      assert.equal(resp.status(), 200);
      const liveHeaders = resp.headers();
      assert.equal(liveHeaders['x-frame-options'], 'DENY');
      assert.equal(liveHeaders['x-content-type-options'], 'nosniff');
      assert.ok(liveHeaders['content-security-policy'], 'Missing live Content-Security-Policy header');
      assert.ok(!/script-src[^;]*'unsafe-inline'/i.test(liveHeaders['content-security-policy']));
      await page.locator('#authGate').waitFor({ state: 'visible', timeout: 10000 });
      assert.equal(await page.evaluate(() => window.supabase), undefined, 'SRI failed to block tampered CDN script');
      const bootViolations = await page.evaluate(() => window.__cspViolations.slice());
      assert.deepEqual(bootViolations, [], `Unexpected CSP violations during unmodified bootstrap: ${JSON.stringify(bootViolations)}`);
      assert.deepEqual(pageErrors, [], `Unexpected page errors on unmodified bootstrap: ${pageErrors.join('; ')}`);

      // Active proof that Chromium CSP blocks injected inline script & inline event handler
      const cspBlockProof = await page.evaluate(async () => {
        const before = window.__cspViolations.length;
        const s = document.createElement('script');
        s.textContent = 'window.__cspInlineBypass = true;';
        document.head.appendChild(s);
        const holder = document.createElement('div');
        holder.innerHTML = '<img src="x" onerror="window.__cspAttrBypass = true">';
        document.body.appendChild(holder);
        await new Promise((r) => setTimeout(r, 120));
        return {
          inlineBypass: window.__cspInlineBypass === true,
          attrBypass: window.__cspAttrBypass === true,
          newViolations: window.__cspViolations.slice(before)
        };
      });
      assert.equal(cspBlockProof.inlineBypass, false, 'CSP failed to block injected inline <script>');
      assert.equal(cspBlockProof.attrBypass, false, 'CSP failed to block injected inline onerror handler');
      assert.ok(cspBlockProof.newViolations.length >= 1, 'Expected Chromium securitypolicyviolation when testing blocked inline script');
      cspViolations.push(...cspBlockProof.newViolations);
      await ctx.close();
      console.log('PASS A-21/A-10 (live HTTP _headers + unmodified index.html): 0 boot CSP violations, injected inline script blocked (' + cspViolations.length + ' violation(s) caught).');
    } finally {
      server.close();
    }

    // =========================================================================
    // 2. A-10 XSS + A-08 Mobile Logout + A-13/A-26 Modals/Focus + A-01 + A-06
    // =========================================================================
    const fixture = buildFixtureHtml(`
      $('authGate').classList.add('hidden');
      document.querySelector('.app-shell').classList.remove('hidden');
      activeUser = { id: 'qa-pre-release', email: 'qa@example.test' };
      userStorageKey = STORAGE_KEY + ':' + activeUser.id;
      hydratedUserId = activeUser.id;
      cloudReady = true;
      window.print = () => {};
      window.__qa = {
        getDb: () => db,
        showView: (v) => showView(v),
        startExam: (t, qs, opts) => startExam(t, qs, opts),
        finishExam: (skip) => finishExam(skip),
        showSyncConflict: () => {
          pendingSyncConflict = {
            remoteData: serializeStudentState(),
            remoteRevision: 2,
            remoteUpdatedAt: new Date().toISOString(),
            localRevision: 1,
            canResolve: true,
            manualOnly: true
          };
          showSyncConflictModal(true);
        },
        hideSyncConflict: () => {
          pendingSyncConflict = null;
          hideSyncConflictModal();
        },
        seedXssDataset: () => {
          const xImg = '<img src=x onerror="window.__xss=(window.__xss||0)+1">';
          const xSvg = '"><svg onload="window.__xss=(window.__xss||0)+10">';
          const xScr = '<' + '/script><' + 'script>window.__xss=(window.__xss||0)+100<' + '/script>';
          const q = {
            id: 'q-xss-1',
            bankId: 'bq_xss_1',
            origin: 'Material ' + xSvg,
            banca: 'FGV ' + xImg,
            topico: 'Tópico ' + xScr,
            dificuldade: 'Difícil',
            enunciado: 'Enunciado ' + xImg,
            alternativas: { A: 'Alt A ' + xSvg, B: 'Alt B', C: 'Alt C', D: 'Alt D', E: 'Alt E' },
            gabarito: 'A',
            pegadinha_fgv: 'Pegadinha ' + xScr,
            comentario: 'Comentário ' + xImg
          };
          db.bank = [q];
          const rec = ensureRecordSchema({
            id: 'sim_xss_1',
            title: 'Simulado ' + xImg,
            mode: 'estudo',
            questions: [q],
            answers: { 0: 'B' },
            confirmed: { 0: true },
            certainty: { 0: 'Chute' },
            notes: { 0: 'Nota ' + xScr },
            elapsedSec: 95,
            startedAt: '2026-12-29T10:00:00.000Z',
            finishedAt: '2026-12-29T10:05:00.000Z',
            modeTransitions: [{ from: 'prova', to: 'estudo', at: '2026-12-29T10:02:00.000Z', elapsedSec: 40, questionIndex: 0 }]
          });
          db.history = [rec];
          currentResultId = rec.id;
          db.studyEvents = [{ id: 'ev_xss', title: 'Meta ' + xSvg, date: localDateKey(Date.now()), type: 'goal', completed: false, notes: '' }];
          db.srs = { [normalizeKey(q.enunciado)]: { streak: 0, mastered: false, wrongCount: 1, reviewsDone: 0, intervalDays: 1, lastReviewedAt: Date.now() - 86400000, nextReviewAt: startOfLocalDay(Date.now()) } };
          refreshCurrentView();
        },
        seedSrsCalendarCase: () => {
          const now = Date.now();
          const todayStart = startOfLocalDay(now);
          const dayMs = 86400000;
          const mkQ = (idx) => ({
            id: 'srs-q-' + idx,
            bankId: 'bq_srs_' + idx,
            origin: 'Material SRS',
            banca: 'FGV',
            topico: 'Psicologia Clínica',
            dificuldade: 'Intermediária',
            enunciado: 'Questão SRS #' + idx,
            alternativas: { A: 'A', B: 'B', C: 'C', D: 'D', E: 'E' },
            gabarito: 'A',
            pegadinha_fgv: '',
            comentario: 'Comentário ' + idx
          });
          db.bank = [1, 2, 3, 4, 5, 6].map(mkQ);
          db.activeExam = null;
          db.activeExams = [];
          db.srs = {};
          // 2 overdue + 2 due today + 2 future (+5 days)
          [1, 2].forEach((i) => {
            const q = db.bank[i - 1];
            db.srs[normalizeKey(q.enunciado)] = { streak: 0, mastered: false, wrongCount: 2, reviewsDone: 0, intervalDays: 1, lastReviewedAt: todayStart - (2 * dayMs), nextReviewAt: todayStart - (i * dayMs) };
          });
          [3, 4].forEach((i) => {
            const q = db.bank[i - 1];
            db.srs[normalizeKey(q.enunciado)] = { streak: 0, mastered: false, wrongCount: 1, reviewsDone: 0, intervalDays: 1, lastReviewedAt: todayStart - dayMs, nextReviewAt: todayStart };
          });
          [5, 6].forEach((i) => {
            const q = db.bank[i - 1];
            db.srs[normalizeKey(q.enunciado)] = { streak: 2, mastered: false, wrongCount: 0, reviewsDone: 2, intervalDays: 5, lastReviewedAt: todayStart, nextReviewAt: addLocalDays(now, 5) };
          });
          db.srsConfig = { preset: 'default', batchLimit: 2, includeUncertain: true };
          calendarSelectedKey = localDateKey(now);
          refreshCurrentView();
          return {
            todayKey: localDateKey(now),
            futureKey: localDateKey(addLocalDays(now, 5))
          };
        },
        seedVolumeDataset: () => {
          const bancas = ['FGV', 'CESPE/CEBRASPE', 'FCC', 'VUNESP'];
          const now = Date.now();
          const dayMs = 86400000;
          const bank = [];
          for (let i = 0; i < 300; i++) {
            bank.push({
              id: 'vol-q-' + i,
              bankId: 'bq_vol_' + i,
              origin: 'Material Piloto ' + ((i % 10) + 1),
              banca: bancas[i % bancas.length],
              topico: 'Tópico Psicologia ' + ((i % 12) + 1),
              dificuldade: ['Intermediária', 'Difícil', 'Cirúrgica'][i % 3],
              enunciado: 'Enunciado sintético representativo #' + i + ' sobre avaliação psicológica, políticas públicas e código de ética profissional.',
              alternativas: {
                A: 'Alternativa A da questão ' + i,
                B: 'Alternativa B da questão ' + i,
                C: 'Alternativa C da questão ' + i,
                D: 'Alternativa D da questão ' + i,
                E: 'Alternativa E da questão ' + i
              },
              gabarito: ['A', 'B', 'C', 'D', 'E'][i % 5],
              pegadinha_fgv: 'Pegadinha representativa #' + i,
              comentario: 'Comentário pedagógico completo para a questão sintética #' + i + '.'
            });
          }
          db.bank = bank;
          db.history = [];
          for (let s = 0; s < 25; s++) {
            const qs = bank.slice((s * 10) % 280, ((s * 10) % 280) + 20);
            const answers = {};
            const certainty = {};
            const notes = {};
            qs.forEach((q, idx) => {
              answers[idx] = idx % 3 === 0 ? 'B' : q.gabarito;
              certainty[idx] = idx % 4 === 0 ? 'Dúvida' : 'Certeza';
              if (idx % 5 === 0) notes[idx] = 'Anotação de estudo da sessão ' + s + ' questão ' + idx;
            });
            db.history.push(ensureRecordSchema({
              id: 'vol_hist_' + s,
              title: 'Simulado Piloto #' + (s + 1),
              mode: s % 2 === 0 ? 'estudo' : 'prova',
              questions: qs,
              answers,
              certainty,
              notes,
              elapsedSec: 900 + s * 30,
              startedAt: new Date(now - ((26 - s) * dayMs)).toISOString(),
              finishedAt: new Date(now - ((26 - s) * dayMs) + 1200000).toISOString()
            }));
          }
          db.activeExams = Array.from({ length: 5 }, (_, i) => ensureRecordSchema({
            id: 'vol_int_' + i,
            title: 'Sessão Interrompida #' + (i + 1),
            mode: 'estudo',
            questions: bank.slice(i * 10, i * 10 + 10),
            answers: { 0: 'A', 1: 'B' },
            confirmed: { 0: true },
            certainty: { 0: 'Certeza' },
            notes: {},
            currentIndex: 2,
            elapsedSec: 180 + i * 20,
            startedAt: new Date(now - ((i + 1) * 3600000)).toISOString()
          }));
          db.activeExam = null;
          db.srs = {};
          const todayStart = startOfLocalDay(now);
          for (let i = 0; i < 150; i++) {
            const q = bank[i];
            db.srs[normalizeKey(q.enunciado)] = {
              streak: i % 4,
              mastered: i % 10 === 0,
              wrongCount: (i % 3) + 1,
              reviewsDone: i % 4,
              intervalDays: (i % 7) + 1,
              lastReviewedAt: todayStart - dayMs,
              nextReviewAt: todayStart + ((i % 15) - 5) * dayMs
            };
          }
          db.studyEvents = Array.from({ length: 40 }, (_, i) => ({
            id: 'vol_evt_' + i,
            title: 'Compromisso de revisão #' + (i + 1),
            date: localDateKey(now + ((i - 10) * dayMs)),
            type: ['goal', 'law', 'exam'][i % 3],
            completed: i < 10,
            notes: '',
            createdAt: now - (i * 1000)
          }));
          currentResultId = db.history[db.history.length - 1].id;
          writeLocalNow();
          return serializeStudentState();
        },
        reloadFromCache: () => {
          const saved = readUserCache();
          if (!saved || !saved.data) throw new Error('missing cache on reload');
          applyLoadedDb(saved.data);
          refreshCurrentView();
          return {
            historyCount: db.history.length,
            interruptedCount: db.activeExams.length,
            srsCount: Object.keys(db.srs).length,
            eventsCount: db.studyEvents.length
          };
        }
      };
      refreshCurrentView();
    `);

    async function mountFixturePage(browserInstance, viewport) {
      const ctx = await browserInstance.newContext({ viewport });
      const page = await ctx.newPage();
      const pageErrors = [];
      page.on('pageerror', (e) => pageErrors.push(e.message));
      await page.addInitScript(() => {
        window.__cspViolations = [];
        document.addEventListener('securitypolicyviolation', (ev) => {
          window.__cspViolations.push(ev.violatedDirective + ':' + ev.blockedURI);
        });
      });
      await page.route('**/*', (route) => {
        const url = route.request().url();
        if (url === 'http://estudo.test/') {
          return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', headers: fixture.headers, body: fixture.body });
        }
        if (url === 'http://estudo.test/sync-core.js') {
          return route.fulfill({ status: 200, contentType: 'application/javascript; charset=utf-8', body: core });
        }
        if (url === 'http://estudo.test/config.js') {
          return route.fulfill({ status: 200, contentType: 'application/javascript; charset=utf-8', body: 'window.ESTUDO_CONFIG={};' });
        }
        return route.abort();
      });
      await page.goto('http://estudo.test/', { waitUntil: 'domcontentloaded' });
      await page.locator('.app-shell').waitFor({ state: 'visible' });
      return { ctx, page, pageErrors };
    }

    // --- Test 2: A-10 Real Chromium XSS defense across all P7/P9 & core views ---
    {
      const { ctx, page, pageErrors } = await mountFixturePage(browser, { width: 1280, height: 900 });
      await page.evaluate(() => window.__qa.seedXssDataset());
      for (const v of ['home', 'solve', 'results', 'errors', 'plan', 'analytics']) {
        await page.evaluate((viewName) => window.__qa.showView(viewName), v);
        if (v === 'results') {
          await page.locator('#resSubtabs [data-tab="review"]').click();
          await page.locator('#resSubtabs [data-tab="export"]').click();
          await page.locator('#btnPrintPdf').click();
        }
      }
      const xssState = await page.evaluate(() => ({
        xssExecuted: window.__xss,
        cspViolations: window.__cspViolations,
        resTitleText: document.getElementById('resTitle')?.textContent || '',
        printText: document.getElementById('printArea')?.textContent || ''
      }));
      assert.equal(xssState.xssExecuted, undefined, 'XSS payload executed in Chromium DOM!');
      assert.deepEqual(xssState.cspViolations, [], `Unexpected CSP violations during XSS test: ${JSON.stringify(xssState.cspViolations)}`);
      assert.deepEqual(pageErrors, [], `Page errors during XSS test: ${pageErrors.join('; ')}`);
      assert.ok(xssState.resTitleText.includes('<img src=x onerror='), 'Malicious text should render inertly as literal text');
      assert.ok(xssState.printText.includes('<img src=x onerror='), 'Print preview should render escaped literal text');
      await ctx.close();
      console.log('PASS A-10 (real Chromium DOM): XSS payloads inert across Home, Solve, Results/P7/P9, Print PDF, Errors/SRS, Plan, Analytics with 0 CSP violations.');
    }

    // --- Test 3: A-08 & A-26 Mobile Logout reachability, touch target >=44px, and live WCAG AA contrast ---
    for (const width of [320, 360, 390, 412]) {
      const { ctx, page, pageErrors } = await mountFixturePage(browser, { width, height: 844 });
      for (const theme of ['dark', 'light']) {
        const cur = await page.locator('html').getAttribute('data-theme');
        if (cur !== theme) await page.locator('#btnTheme').click();
        assert.equal(await page.locator('html').getAttribute('data-theme'), theme);
        const metrics = await page.evaluate(() => {
          const btn = document.getElementById('btnSignOut');
          const sidebar = document.querySelector('.app-sidebar');
          const r = btn.getBoundingClientRect();
          const btnStyle = getComputedStyle(btn);
          const sbStyle = getComputedStyle(sidebar);
          return {
            visible: r.width > 0 && r.height > 0 && btnStyle.visibility !== 'hidden' && btnStyle.display !== 'none',
            width: r.width,
            height: r.height,
            left: r.left,
            right: r.right,
            docOverflow: document.documentElement.scrollWidth,
            innerWidth: window.innerWidth,
            color: btnStyle.color,
            sidebarBg: sbStyle.backgroundColor
          };
        });
        assert.equal(metrics.visible, true, `Sign-out button hidden at ${width}px (${theme})`);
        assert.ok(metrics.width >= 44 && metrics.height >= 44, `Sign-out touch target too small at ${width}px: ${metrics.width}x${metrics.height}`);
        assert.ok(metrics.left >= 0 && metrics.right <= width + 1, `Sign-out clipped at ${width}px: right=${metrics.right}`);
        assert.ok(metrics.docOverflow <= width + 1, `Horizontal overflow at ${width}px (${theme}): ${metrics.docOverflow}`);
        const ratio = contrastRatioRgb(parseRgb(metrics.color), parseRgb(metrics.sidebarBg));
        assert.ok(ratio >= 4.5, `Sign-out contrast ${ratio.toFixed(2)} < 4.5 at ${width}px (${theme})`);
      }
      // Confirm clickability (dispatches click cleanly on mobile viewport)
      await page.evaluate(() => {
        window.__signOutClicked = false;
        document.getElementById('btnSignOut').addEventListener('click', () => { window.__signOutClicked = true; }, { once: true });
      });
      await page.locator('#btnSignOut').click();
      assert.equal(await page.evaluate(() => window.__signOutClicked), true, `Sign-out click not delivered at ${width}px`);
      assert.deepEqual(pageErrors, [], `Page errors at ${width}px: ${pageErrors.join('; ')}`);
      await ctx.close();
    }
    console.log('PASS A-08/A-26 (real Chromium mobile 320–412px, light & dark): #btnSignOut visible, >=44x44px, 0 overflow, WCAG AA contrast >=4.5:1.');

    // --- Test 4: A-13 & A-26 Modal ARIA, Focus Trap, Escape from input, Focus Restoration, Shortcut Blocking ---
    {
      const { ctx, page, pageErrors } = await mountFixturePage(browser, { width: 1280, height: 900 });
      await page.evaluate(() => window.__qa.seedXssDataset());

      // 4a) Verify ARIA attributes on all 5 modals in live DOM
      const ariaOk = await page.evaluate(() => {
        return ['helpModal', 'redoModal', 'editQuestionModal', 'syncConflictModal', 'confirmModal'].every((id) => {
          const el = document.getElementById(id);
          const lbl = el?.getAttribute('aria-labelledby');
          return el && el.getAttribute('role') === 'dialog' && el.getAttribute('aria-modal') === 'true' && lbl && Boolean(document.getElementById(lbl));
        });
      });
      assert.equal(ariaOk, true, 'Not all 5 modals expose valid dialog ARIA semantics in live DOM');

      // 4b) #helpModal: open from #btnHelp -> focus inside modal -> Tab stays inside -> '?' & Ctrl+K blocked -> Escape closes & restores focus to #btnHelp
      await page.locator('#btnHelp').focus();
      await page.locator('#btnHelp').click();
      assert.equal(await page.locator('#helpModal').isVisible(), true);
      assert.equal(await page.evaluate(() => document.getElementById('helpModal').contains(document.activeElement)), true);
      await page.keyboard.press('Tab');
      assert.equal(await page.evaluate(() => document.getElementById('helpModal').contains(document.activeElement)), true, 'Tab escaped #helpModal');
      await page.keyboard.press('Shift+Tab');
      assert.equal(await page.evaluate(() => document.getElementById('helpModal').contains(document.activeElement)), true, 'Shift+Tab escaped #helpModal');
      await page.keyboard.press('Escape');
      assert.equal(await page.locator('#helpModal').isHidden(), true);
      assert.equal(await page.evaluate(() => document.activeElement?.id), 'btnHelp', 'Focus not restored to #btnHelp after closing #helpModal');

      // 4c) #redoModal: open from #btnOpenRedoModal -> focus on #redoWrong (<input>) -> Tab wraps strictly inside -> Escape FROM INPUT closes & restores focus!
      await page.evaluate(() => window.__qa.showView('results'));
      await page.locator('#btnOpenRedoModal').focus();
      await page.locator('#btnOpenRedoModal').click();
      assert.equal(await page.locator('#redoModal').isVisible(), true);
      assert.equal(await page.evaluate(() => document.activeElement?.id), 'redoWrong');
      for (let i = 0; i < 8; i++) {
        await page.keyboard.press('Tab');
        assert.equal(await page.evaluate(() => document.getElementById('redoModal').contains(document.activeElement)), true, 'Tab escaped #redoModal');
      }
      await page.locator('#redoWrong').focus();
      await page.keyboard.press('Escape');
      assert.equal(await page.locator('#redoModal').isHidden(), true, 'Escape from checkbox inside #redoModal did not close modal');
      assert.equal(await page.evaluate(() => document.activeElement?.id), 'btnOpenRedoModal', 'Focus not restored to #btnOpenRedoModal');

      // 4d) #syncConflictModal: Tab trapped inside, Escape does NOT dismiss unresolved conflict
      await page.evaluate(() => window.__qa.showSyncConflict());
      assert.equal(await page.locator('#syncConflictModal').isVisible(), true);
      assert.equal(await page.evaluate(() => document.getElementById('syncConflictModal').contains(document.activeElement)), true);
      await page.keyboard.press('Tab');
      assert.equal(await page.evaluate(() => document.getElementById('syncConflictModal').contains(document.activeElement)), true, 'Tab escaped #syncConflictModal');
      await page.keyboard.press('Escape');
      assert.equal(await page.locator('#syncConflictModal').isVisible(), true, '#syncConflictModal must NOT dismiss on Escape');
      await page.evaluate(() => window.__qa.hideSyncConflict());

      assert.deepEqual(await page.evaluate(() => window.__cspViolations), []);
      assert.deepEqual(pageErrors, []);
      await ctx.close();
      console.log('PASS A-13/A-26 (real Chromium): all 5 modals ARIA-valid, Tab/Shift+Tab trapped, Escape from inputs works, focus restored, conflict modal non-dismissible.');
    }

    // --- Test 5: A-01 Real Chromium SRS Calendar due queue matches displayed queue & respects batchLimit ---
    {
      const { ctx, page, pageErrors } = await mountFixturePage(browser, { width: 1280, height: 900 });
      const { futureKey } = await page.evaluate(() => window.__qa.seedSrsCalendarCase());
      await page.evaluate(() => window.__qa.showView('plan'));
      await page.locator('#btnCalendarReviewNow').waitFor({ state: 'visible' });
      const btnText = await page.locator('#btnCalendarReviewNow').innerText();
      assert.equal(btnText.trim(), 'Revisar agora (2)', `Expected batchLimit=2 button label, got: ${btnText}`);

      // Select future day (+5 days): must NOT expose #btnCalendarReviewNow
      const futureCell = page.locator(`[data-calendar-day="${futureKey}"]`);
      if (await futureCell.count()) {
        await futureCell.click();
        assert.equal(await page.locator('#btnCalendarReviewNow').count(), 0, 'Future day must not show Revisar agora button');
        await page.locator('[data-calendar-nav="today"]').click();
        await page.locator('#btnCalendarReviewNow').waitFor({ state: 'visible' });
      }

      // Click Revisar agora -> starts exam with EXACTLY 2 due items, zero future items (srs-q-5, srs-q-6)
      await page.locator('#btnCalendarReviewNow').click();
      await page.locator('#qCounter').waitFor({ state: 'visible' });
      assert.equal(await page.locator('#qCounter').innerText(), 'Questão 1 de 2');
      const startedIds = await page.evaluate(() => window.__qa.getDb().activeExam.questions.map((q) => q.id));
      assert.equal(startedIds.length, 2);
      assert.ok(startedIds.every((id) => ['srs-q-1', 'srs-q-2', 'srs-q-3', 'srs-q-4'].includes(id)), `Future question leaked into due batch: ${startedIds.join(',')}`);
      assert.deepEqual(pageErrors, []);
      await ctx.close();
      console.log('PASS A-01 (real Chromium): SRS calendar queue matches due items, respects batchLimit=2, excludes future items (' + startedIds.join(', ') + ').');
    }

    // --- Test 6: A-06 Real Chromium timer expiration vs manual finish race -> single history + single SRS update ---
    {
      const { ctx, page, pageErrors } = await mountFixturePage(browser, { width: 1280, height: 900 });
      await page.evaluate(() => {
        const q = {
          id: 'race-q-1',
          bankId: 'bq_race_1',
          origin: 'Material Race',
          banca: 'FGV',
          topico: 'Ética',
          dificuldade: 'Intermediária',
          enunciado: 'Questão de corrida entre timer e finalização manual.',
          alternativas: { A: 'Alt A', B: 'Alt B', C: 'Alt C', D: 'Alt D', E: 'Alt E' },
          gabarito: 'A',
          pegadinha_fgv: '',
          comentario: 'Comentário race'
        };
        const d = window.__qa.getDb();
        d.history = [];
        d.srs = {};
        d.activeExam = null;
        window.__qa.startExam('Simulado Corrida A-06', [q], { mode: 'prova', timerType: 'down', timeLimitSec: 120 });
      });
      await page.locator('[data-alt="B"]').click();
      // Open manual finish confirmation modal
      await page.locator('#btnFinishExam').click();
      await page.locator('#confirmModal').waitFor({ state: 'visible' });
      // While modal is awaiting user confirmation, timer expires and calls finishExam(true)!
      await page.evaluate(() => window.__qa.finishExam(true));
      // Now user ALSO clicks Confirmar in the open modal!
      await page.locator('#btnConfirmOk').click();
      await page.locator('#view-results').waitFor({ state: 'visible' });
      const afterRace = await page.evaluate(() => {
        const d = window.__qa.getDb();
        const srsEntries = Object.values(d.srs);
        return {
          historyCount: d.history.length,
          activeExam: d.activeExam,
          srsCount: srsEntries.length,
          wrongCount: srsEntries[0]?.wrongCount ?? null,
          reviewsDone: srsEntries[0]?.reviewsDone ?? null
        };
      });
      assert.equal(afterRace.historyCount, 1, `Duplicate history created on finish race: ${afterRace.historyCount}`);
      assert.equal(afterRace.activeExam, null);
      assert.equal(afterRace.srsCount, 1);
      assert.equal(afterRace.wrongCount, 1, `SRS recorded twice on finish race: wrongCount=${afterRace.wrongCount}`);
      assert.equal(afterRace.reviewsDone, 0, `SRS recorded twice on finish race: reviewsDone=${afterRace.reviewsDone}`);
      // Verify reload from local cache preserves exactly 1 record
      const reloaded = await page.evaluate(() => window.__qa.reloadFromCache());
      assert.equal(reloaded.historyCount, 1);
      assert.equal(reloaded.srsCount, 1);
      assert.deepEqual(pageErrors, []);
      await ctx.close();
      console.log('PASS A-06 (real Chromium): timer expiration + manual finish confirmation race produced exactly 1 history entry and 1 SRS update (survives reload).');
    }

    // --- Test 7: A-25 Synthetic pilot volume performance & payload size smoke ---
    {
      const { ctx, page, pageErrors } = await mountFixturePage(browser, { width: 1280, height: 900 });
      const t0 = Date.now();
      const serialized = await page.evaluate(() => window.__qa.seedVolumeDataset());
      const seedMs = Date.now() - t0;

      const compactBytes = syncCore.measureJsonBytes(serialized);
      const jsonbBytes = syncCore.measurePostgresJsonbTextBytes(serialized);
      assert.ok(compactBytes < 8 * 1024 * 1024, `Compact payload exceeded 8 MiB: ${compactBytes}`);
      assert.ok(jsonbBytes < 8 * 1024 * 1024, `Estimated jsonb::text payload exceeded 8 MiB: ${jsonbBytes}`);

      const timings = {};
      for (const viewName of ['home', 'solve', 'results', 'analytics', 'plan', 'errors']) {
        const s = Date.now();
        await page.evaluate((v) => window.__qa.showView(v), viewName);
        if (viewName === 'results') {
          await page.locator('#resSubtabs [data-tab="review"]').click();
        }
        timings[viewName] = Date.now() - s;
        assert.ok(timings[viewName] < 2500, `View ${viewName} render exceeded 2500ms budget: ${timings[viewName]}ms`);
      }

      const tReload = Date.now();
      const recovered = await page.evaluate(() => window.__qa.reloadFromCache());
      const reloadMs = Date.now() - tReload;
      assert.equal(recovered.historyCount, 25);
      assert.equal(recovered.interruptedCount, 5);
      assert.equal(recovered.srsCount, 150);
      assert.equal(recovered.eventsCount, 40);
      assert.ok(reloadMs < 2500, `Volume cache reload exceeded 2500ms budget: ${reloadMs}ms`);
      assert.deepEqual(await page.evaluate(() => window.__cspViolations), []);
      assert.deepEqual(pageErrors, []);
      await ctx.close();
      const summary =
        `PASS A-25 (real Chromium pilot volume: 300 bank, 25 history, 5 interrupted, 150 SRS, 40 events): ` +
        `compact=${compactBytes}B, jsonbEst=${jsonbBytes}B (${((jsonbBytes / (8 * 1024 * 1024)) * 100).toFixed(1)}% of 8MiB), ` +
        `seed=${seedMs}ms, reload=${reloadMs}ms, views=${JSON.stringify(timings)}`;
      console.log(summary);
      if (process.env.GITHUB_ACTIONS === 'true') console.log(`::notice::${summary}`);
    }
  } finally {
    await browser.close();
  }
}

run().catch((err) => {
  const msg = err && err.stack ? err.stack : String(err);
  console.error('FAIL pre-release-quality.browser.cjs:', msg);
  if (process.env.GITHUB_ACTIONS === 'true') {
    console.log(`::error::pre-release-quality.browser.cjs failed: ${String(err && err.message ? err.message : err).replace(/\r?\n/g, ' ')}`);
  }
  process.exitCode = 1;
});
