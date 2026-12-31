const { test, expect } = require('@playwright/test');

const baseUrl = process.env.ESTUDO_E2E_URL || '';
const email = process.env.ESTUDO_E2E_EMAIL || '';
const password = process.env.ESTUDO_E2E_PASSWORD || '';
const localQA = process.env.ESTUDO_E2E_LOCAL === 'true';
const writesAllowed = process.env.ESTUDO_E2E_ALLOW_WRITES === 'true';
const s2Active = process.env.ESTUDO_E2E_S2 === 'true';

const SAVE_RPC_NAME = s2Active ? 'save_estudo_state_v2' : 'save_estudo_state';
const RESOLVE_RPC_NAME = s2Active ? 'resolve_estudo_sync_conflict_v3' : 'resolve_estudo_sync_conflict_v2';
const RESTORE_RPC_NAME = s2Active ? 'restore_estudo_state_version_v2' : 'restore_estudo_state_version';
const SAVE_RPC_PATH = '/rest/v1/rpc/' + SAVE_RPC_NAME;
const RESOLVE_RPC_PATH = '/rest/v1/rpc/' + RESOLVE_RPC_NAME;
const RESTORE_RPC_PATH = '/rest/v1/rpc/' + RESTORE_RPC_NAME;
const SAVE_ROUTE_GLOB = '**' + SAVE_RPC_PATH;
const RESOLVE_ROUTE_GLOB = '**' + RESOLVE_RPC_PATH;
const RESTORE_ROUTE_GLOB = '**' + RESTORE_RPC_PATH;
const STATE_READ_PATH = s2Active ? 'rpc/get_estudo_state_snapshot' : 'estudo_student_states';
const STATE_READ_METHOD = s2Active ? 'POST' : 'GET';
const STATE_ROUTE_GLOB = s2Active ? '**/rest/v1/rpc/get_estudo_state_snapshot' : '**/rest/v1/estudo_student_states?*';

function mapRestPath(path) {
  if (path === 'rpc/save_estudo_state') return 'rpc/' + SAVE_RPC_NAME;
  if (path === 'rpc/resolve_estudo_sync_conflict_v2') return 'rpc/' + RESOLVE_RPC_NAME;
  if (path === 'rpc/restore_estudo_state_version') return 'rpc/' + RESTORE_RPC_NAME;
  if (path === 'estudo_student_states') return STATE_READ_PATH;
  return path;
}

async function seedStateViaRpc(authHeaders, payload, expectedRevision) {
  if (!s2Active) {
    return fetch('http://127.0.0.1:54321/rest/v1/rpc/save_estudo_state', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ p_data: payload, p_expected_revision: expectedRevision })
    });
  }
  const snapRes = await fetch('http://127.0.0.1:54321/rest/v1/rpc/get_estudo_state_snapshot', {
    method: 'POST',
    headers: authHeaders,
    body: '{}'
  });
  const snapBody = await snapRes.json();
  const gen = Array.isArray(snapBody) ? snapBody[0]?.recovery_generation : snapBody?.recovery_generation;
  check(snapRes.ok && typeof gen === 'string' && gen.length > 0, 'Falha ao obter recovery_generation para seed QA S2c');
  return fetch('http://127.0.0.1:54321/rest/v1/rpc/save_estudo_state_v2', {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ p_data: payload, p_expected_revision: expectedRevision, p_expected_recovery_generation: gen })
  });
}

test.skip(
  !baseUrl || !email || !password || !writesAllowed,
  'E2E de sincronização desabilitado: configure URL de preview, credenciais da conta exclusiva de QA e ESTUDO_E2E_ALLOW_WRITES=true.'
);

const { readFileSync } = require('node:fs');
const { isDeepStrictEqual: equal } = require('node:util');
const { randomUUID } = require('node:crypto');
const { mergeIndependentStudentVersions } = require('../../public/sync-core.js');

test.use({ trace: 'off', screenshot: 'off', video: 'off' });
test.describe.configure({ mode: 'serial', timeout: 165000 });

function check(ok, message) {
  if (!ok) throw new Error(message);
}

async function login(page, creds = { email, password }) {
  check((localQA && baseUrl === 'http://127.0.0.1:4173') || (!localQA && /^https:\/\/[a-f0-9]{8}-estudo\.paulo-diaas-jr\.workers\.dev\/?$/.test(baseUrl)), 'Preview inválido');
  const root = new URL(baseUrl).origin;
  if (localQA) {
    check(readFileSync(__dirname + '/../../public/config.js', 'utf8').includes('http://127.0.0.1:54321'), 'Configuração QA não local');
    await page.route('**/*', route => {
      const u = new URL(route.request().url());
      return u.hostname === '127.0.0.1' || u.hostname === 'cdn.jsdelivr.net'
        ? route.continue() : route.abort();
    });
  }
  const assets = ['config.js', 'sync-core.js'].map(name =>
    page.waitForResponse(root + '/' + name));
  const html = await page.goto(root, { waitUntil: 'domcontentloaded' });
  for (const [i, response] of [html, ...await Promise.all(assets)].entries()) {
    const file = ['index.html', 'config.js', 'sync-core.js'][i];
    check(response.ok() && new URL(response.url()).origin === root &&
      (await response.body()).equals(readFileSync(__dirname + '/../../public/' + file)),
    'Preview divergente: ' + file);
  }
  check(page.url() === root + '/', 'Redirecionamento inesperado');
  await page.locator('#authEmail').fill(creds.email);
  await page.locator('#authPassword').fill(creds.password);
  await page.locator('#authSubmit').click();
  await synced(page);
}

async function synced(page) {
  try {
    await expect(page.locator('.app-shell')).toBeVisible({ timeout: 45000 });
  } catch (err) {
    const diag = await page.evaluate(() => ({
      authFeedback: document.getElementById('authFeedback')?.textContent?.trim() || '',
      authTitle: document.getElementById('authTitle')?.textContent?.trim() || '',
      syncStatus: document.getElementById('syncStatus')?.textContent?.trim() || '',
      authGateHidden: document.getElementById('authGate')?.classList?.contains('hidden') ?? null
    })).catch(() => null);
    if (diag) err.message += '\n[QA diag] ' + JSON.stringify(diag);
    throw err;
  }
  try {
    await expect(page.locator('#syncStatus')).toHaveText(/^(Conta )?sincronizad[oa]$/i);
  } catch (err) {
    const diag = await page.evaluate(() => {
      const keys = Object.keys(localStorage).filter((k) => k.startsWith('estudo_student_cache_v1:'));
      const raw = keys.length === 1 ? JSON.parse(localStorage.getItem(keys[0]) || '{}') : null;
      return {
        syncStatus: document.getElementById('syncStatus')?.textContent?.trim() || '',
        conflictModalHidden: document.getElementById('syncConflictModal')?.classList?.contains('hidden') ?? null,
        conflictDesc: document.getElementById('syncConflictDescription')?.textContent?.trim() || '',
        cacheMeta: raw ? {
          revision: raw.revision,
          pending: raw.pending,
          hasGen: Boolean(raw.recoveryGeneration),
          hasDigest: Boolean(raw.syncedDigest),
          conflict: raw.syncConflict ? { remoteRevision: raw.syncConflict.remoteRevision, manualOnly: raw.syncConflict.manualOnly } : null
        } : null
      };
    }).catch(() => null);
    if (diag) err.message += '\n[QA sync diag] ' + JSON.stringify(diag);
    throw err;
  }
}

async function cache(page) {
  return page.evaluate(() => {
    const keys = Object.keys(localStorage).filter(k => k.startsWith('estudo_student_cache_v1:'));
    if (keys.length !== 1) throw new Error('Cache sem identidade exclusiva');
    return { owner: keys[0].split(':')[1], ...JSON.parse(localStorage.getItem(keys[0])) };
  });
}

async function cacheFor(page, ownerId) {
  return page.evaluate((uid) => {
    const raw = localStorage.getItem('estudo_student_cache_v1:' + uid);
    return raw ? { owner: uid, ...JSON.parse(raw) } : null;
  }, ownerId);
}

function withTimeout(promise, ms, label) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Timeout (' + ms + 'ms): ' + label)), ms);
    })
  ]).finally(() => clearTimeout(timer));
}

async function createDisposableUser() {
  check(localQA, 'Criação de identidade sintética secundária reservada à stack descartável');
  const cfg = readFileSync(__dirname + '/../../public/config.js', 'utf8');
  const anonMatch = cfg.match(/"supabaseAnonKey"\s*:\s*"([^"]+)"/);
  const anonKey = process.env.QA_ANON_KEY || (anonMatch && anonMatch[1]) || '';
  check(anonKey, 'QA_ANON_KEY ausente');
  const secondEmail = 'qa-second-' + randomUUID() + '@example.test';
  const secondPassword = 'QaSecond!' + randomUUID();
  const res = await fetch('http://127.0.0.1:54321/auth/v1/signup', {
    method: 'POST',
    headers: { apikey: anonKey, Authorization: 'Bearer ' + anonKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: secondEmail, password: secondPassword })
  });
  const body = await res.json();
  const userId = body?.user?.id || body?.id || null;
  check(res.ok && userId, 'Falha ao criar segunda identidade sintética QA');
  if (!body?.access_token && !body?.session) {
    let message;
    for (let i = 0; i < 20 && !message; i++) {
      const list = await (await fetch('http://127.0.0.1:54324/api/v1/messages')).json();
      message = list.messages?.find(m => m.To?.some(x => x.Address === secondEmail));
      if (!message) await new Promise(r => setTimeout(r, 500));
    }
    if (message) {
      const msg = await (await fetch('http://127.0.0.1:54324/api/v1/message/' + message.ID)).json();
      const html = msg.HTML || msg.Text || '';
      const link = html.match(/https?:\/\/(?:127\.0\.0\.1|localhost):54321\/auth\/v1\/verify\?[^"'\s<>]+/)?.[0]?.replaceAll('&amp;', '&');
      if (link) await fetch(link, { redirect: 'manual' });
    }
  }
  const verifyLogin = await fetch('http://127.0.0.1:54321/auth/v1/token?grant_type=password', {
    method: 'POST',
    headers: { apikey: anonKey, Authorization: 'Bearer ' + anonKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: secondEmail, password: secondPassword })
  });
  check(verifyLogin.ok, 'Segunda identidade sintética QA não autenticou via password grant');
  return { id: userId, email: secondEmail, password: secondPassword };
}

async function openAuthDriver(page) {
  await page.evaluate(() => {
    window.__qaAuth = window.supabase.createClient(
      window.ESTUDO_CONFIG.supabaseUrl,
      window.ESTUDO_CONFIG.supabaseAnonKey,
      { auth: { autoRefreshToken: false, persistSession: true, detectSessionInUrl: false } }
    );
  });
  return {
    async signIn(creds) {
      await withTimeout(page.evaluate(async (c) => {
        const { error } = await window.__qaAuth.auth.signInWithPassword(c);
        if (error) throw error;
      }, creds), 30000, 'driver signInWithPassword(' + creds.email + ')');
    },
    async refreshSession() {
      await withTimeout(page.evaluate(async () => {
        const { error } = await window.__qaAuth.auth.refreshSession();
        if (error) throw error;
      }), 30000, 'driver refreshSession()');
    },
    async close() {
      try { await page.evaluate(() => { delete window.__qaAuth; }); } catch (_) {}
    }
  };
}

async function observe(page, path, action) {
  const actualPath = mapRestPath(path);
  const [response] = await Promise.all([
    page.waitForResponse(r => new URL(r.url()).pathname === '/rest/v1/' + actualPath &&
      r.request().method() === (actualPath.startsWith('rpc/') ? 'POST' : 'GET'), {timeout: 40000}),
    action()
  ]);
  check(response.ok(), 'Falhou ' + actualPath);
  const body = await response.json();
  return { rows: Array.isArray(body) ? body : [body], url: new URL(response.url()) };
}

async function reload(page, owner) {
  const {rows, url} = await observe(page, 'estudo_student_states', () => page.reload());
  await synced(page);
  const c = await cache(page);
  if (s2Active) {
    check(c.owner === owner && rows.length === 1 && rows[0].has_state === true &&
      typeof rows[0].recovery_generation === 'string' && c.recoveryGeneration === rows[0].recovery_generation &&
      !c.pending && !c.syncConflict && c.revision === rows[0].revision &&
      equal(c.data, rows[0].data), 'Cache e snapshot atômico S2c divergiram após reload');
  } else {
    check(url.searchParams.get('user_id') === 'eq.' + owner && c.owner === owner &&
      rows.length === 1 && !c.pending && !c.syncConflict && c.revision === rows[0].revision &&
      equal(c.data, rows[0].data), 'Cache e leitura autenticada divergiram após reload');
  }
  return c;
}

const view = (p, name) => p.locator('[data-view="' + name + '"]').click();
const versions = async p => (await observe(p, 'rpc/get_estudo_state_versions', () => view(p, 'backup'))).rows;
const preset = (p, value) => p.locator('#srsPreset').selectOption(value);
async function add(p, name) {
  await p.locator('#studyEventTitle').fill(name);
  await p.locator('#studyEventForm button[type=submit]').click();
}

async function cleanup(p, initial, markers) {
  let current = await reload(p, initial.owner);
  const extras = current.data.studyEvents.filter(e => markers.includes(e.title));
  if (extras.length) {
    await view(p, 'plan');
    for (const event of extras) {
      await p.locator('[data-calendar-event-delete="' + event.id + '"]').click();
      await synced(p);
    }
  }
  if (current.data.srsConfig.preset !== initial.data.srsConfig.preset) {
    await view(p, 'errors');
    await preset(p, initial.data.srsConfig.preset);
    await synced(p);
  }
  current = await reload(p, initial.owner);
  const normalizedCurrent = { ...current.data, updatedAt: initial.data.updatedAt };
  if (!equal(normalizedCurrent, initial.data)) {
    const diffKeys = Object.keys(initial.data).filter(k => !equal(normalizedCurrent[k], initial.data[k]));
    throw new Error('Falha na recomposição da conta QA (chaves divergentes: ' + diffKeys.join(', ') +
      '; events=' + JSON.stringify((current.data.studyEvents || []).map(e => e.title)) + ')');
  }
  console.log('QA recomposta, revisão', current.revision);
}

async function run(browser, choice, fault) {
  const a = await browser.newPage();
  const b = await browser.newPage();
  const markers = ['A-', 'B-'].map(prefix => 'QA52-' + prefix + randomUUID());
  const auto = choice === 'merged';
  let initial;
  try {
    await login(a);
    await login(b);
    const start = await cache(a);
    const base = await reload(b, start.owner);
    check(!start.pending && start.revision === base.revision && equal(start.data, base.data),
      'Sessões com bases diferentes');
    const old = await versions(b);
    const [local, remote] = ['default','intensive','longterm'].filter(v => v !== base.data.srsConfig.preset);
    console.log('Preview conferido, revisão inicial', base.revision, 'versões', old.length);
    for (const p of [a,b]) await view(p, auto ? 'plan' : 'errors');
    await a.context().setOffline(true);
    await expect.poll(() => a.evaluate(() => navigator.onLine)).toBe(false);
    if (auto) await add(a, markers[0]);
    else await preset(a, local);
    await expect.poll(async () => {
      const c = await cache(a);
      return c.pending && (auto ? c.data.studyEvents.some(e => e.title === markers[0]) : c.data.srsConfig.preset === local);
    }).toBe(true);
    const device = await cache(a);
    initial = base;
    if (auto) await add(b, markers[1]);
    else await preset(b, remote);
    await synced(b);
    const cloud = await reload(b, base.owner);
    check(cloud.revision === base.revision + 1 && (auto ?
      cloud.data.studyEvents.some(e => e.title === markers[1]) : cloud.data.srsConfig.preset === remote),
    'A alteração de B não foi confirmada');
    let failures = 0, resolutions = 0;
    a.on('request', req => {
      if (req.method() === 'POST' && req.url().endsWith(RESOLVE_RPC_PATH)) resolutions++;
    });
    const filter = STATE_ROUTE_GLOB;
    if (fault) {
      await a.route(filter, route => {
        if (route.request().method() !== STATE_READ_METHOD) return route.continue();
        failures++;
        return route.fulfill({status: 400, json: {message: 'QA leitura indisponível'}});
      });
    }
    const result = await observe(a, 'rpc/resolve_estudo_sync_conflict_v2', async () => {
      await a.context().setOffline(false);
      await expect.poll(() => a.evaluate(() => navigator.onLine)).toBe(true);
      if (fault) {
        await expect(a.locator('#btnRetrySyncConflict')).toBeEnabled();
        await expect(a.locator('#btnKeepLocalVersion')).toBeDisabled();
        await expect(a.locator('#btnUseCloudVersion')).toBeDisabled();
        await expect(a.locator('#syncStatus')).toContainText('aguardando conexão');
        const pending = await cache(a);
        check(failures > 0 && resolutions === 0 && pending.pending && pending.revision === base.revision &&
          pending.syncConflict?.remoteRevision === cloud.revision && equal(device.data, pending.data),
        'Falha de consulta sem preservação do cache');
        check((await reload(b, base.owner)).revision === cloud.revision, 'Escrita indevida durante a falha');
        await a.unroute(filter);
        await a.locator('#btnRetrySyncConflict').click();
      }
      if (!auto) {
        await expect(a.locator('#syncConflictModal')).toBeVisible();
        await a.locator(choice === 'cloud' ? '#btnUseCloudVersion' : '#btnKeepLocalVersion').click();
      }
    });
    const [rpc] = result.rows;
    await synced(a);
    await expect(a.locator('#syncConflictModal')).toBeHidden();
    const expected = auto ? mergeIndependentStudentVersions(device.data, cloud.data, base.data).data :
      choice === 'cloud' ? cloud.data : device.data;
    check(rpc.ok && rpc.conflict_id && rpc.revision === cloud.revision + Number(choice !== 'cloud') &&
      expected && equal({...rpc.latest_data, updatedAt: expected.updatedAt}, expected), 'Resolução inesperada');
    for (const p of [a,b]) {
      const final = await reload(p, base.owner);
      check(final.revision === rpc.revision && equal(final.data, rpc.latest_data), 'Convergência falhou');
      if (auto) {
        await view(p, 'plan');
        for (const title of markers) await expect(p.locator('#studyCalendarPanel .calendar-event-row').filter({hasText: title})).toHaveCount(1);
      } else {
        await view(p, 'errors');
        await expect(p.locator('#srsPreset')).toHaveValue(expected.srsConfig.preset);
      }
    }
    const history = await versions(b);
    const fresh = history.filter(v => !old.some(o => o.id === v.id));
    check(resolutions === 1 && fresh.length === 2 && fresh.every(v => v.conflict_id === rpc.conflict_id),
      'Conflito duplicado ou snapshots ausentes');
    for (const [source, state] of Object.entries({device, cloud})) {
      const v = fresh.find(row => row.source === source);
      check(v?.revision === state.revision && equal(v.data, state.data), 'Snapshot incorreto: ' + source);
    }
    console.log('Revisões local, nuvem e final', device.revision, cloud.revision, rpc.revision, 'par privado confirmado');
    if (choice === 'device') {
      const id = fresh.find(v => v.source === 'cloud').id;
      await b.locator('[data-restore-version="' + id + '"]').click();
      const restored = await observe(b, 'rpc/restore_estudo_state_version', () => b.locator('#btnConfirmOk').click());
      const after = await reload(b, base.owner);
      check(restored.rows[0].ok && after.revision === rpc.revision + 1 && equal(after.data, cloud.data),
        'Restauração não confirmada');
      const list = await versions(b);
      check(list.some(v => v.source === 'before_restore' && v.revision === rpc.revision && equal(v.data, rpc.latest_data))
        && fresh.every(v => list.some(w => w.id === v.id)), 'Histórico anterior não preservado');
    }
  } finally {
    try {
      await a.context().close();
      if (initial) await cleanup(b, initial, markers);
    } finally {
      await b.context().close();
    }
  }
}

test('Mesclagem automática de compromissos independentes', ({browser}) => run(browser, 'merged', false));
test('Falha de leitura online, cache e retentativa com revisão nova', ({browser}) => run(browser, 'merged', true));
test('Manter esta versão, conferir snapshots e restaurar a nuvem', ({browser}) => run(browser, 'device', false));
test('Manter versão da nuvem e conferir snapshots', ({browser}) => run(browser, 'cloud', false));

// Importação exclusivamente na stack descartável: nunca substituir dados da conta hospedada.
test('Backup pessoal: rejeição atômica, quota, cache pendente e retentativa real', async ({browser}) => {
  test.skip(!localQA, 'Importação de backup reservada à stack Supabase descartável.');
  const a = await browser.newPage();
  const b = await browser.newPage();
  const marker = 'QA-BACKUP-' + randomUUID();
  let initial;
  const file = value => ({name:'qa-pessoal.json', mimeType:'application/json', buffer:Buffer.from(JSON.stringify(value))});
  async function upload(value, replace = false) {
    const chooser = a.waitForEvent('filechooser');
    await a.locator(replace ? '#btnImportBackupReplace' : '#btnImportBackupMerge').click();
    if (replace) await a.locator('#btnConfirmOk').click();
    await (await chooser).setFiles(file(value));
  }
  try {
    await login(a); await login(b);
    initial = await cache(a);
    check(equal(initial.data,(await reload(b,initial.owner)).data), 'Bases QA diferentes');
    await view(a,'backup');
    await upload({history:[],activeExam:null},true);
    await expect(a.locator('#toast')).toContainText('Backup não aplicado');
    check(equal(await cache(a),initial), 'Backup incompleto alterou o cache');
    check((await reload(b,initial.owner)).revision===initial.revision, 'Backup incompleto alterou revisão');
    const day = await a.evaluate(() => {
      const d=new Date(); return [d.getFullYear(),String(d.getMonth()+1).padStart(2,'0'),String(d.getDate()).padStart(2,'0')].join('-');
    });
    const event = {id:'qa-backup-'+randomUUID(),title:marker,date:day,type:'goal',completed:false,notes:'',createdAt:Date.now()};
    const payload = {studyEvents:[event]};
    await a.evaluate(() => {
      const original=Storage.prototype.setItem;
      Storage.prototype.setItem=function(key,value) {
        if (key.startsWith('estudo_student_cache_v1:')) throw new DOMException('QA quota','QuotaExceededError');
        return original.call(this,key,value);
      };
      window.__qaRestoreStorage=()=>{Storage.prototype.setItem=original; delete window.__qaRestoreStorage;};
    });
    try {
      await upload(payload);
      // Não aceitar a mensagem do teste anterior enquanto file.text() ainda aguarda.
      await expect(a.locator('#toast')).toContainText('Backup não aplicado: QA quota');
      check(equal(await cache(a),initial),'Falha de quota modificou cache');
    } finally {
      await a.evaluate(() => window.__qaRestoreStorage());
    }
    check((await reload(b,initial.owner)).revision===initial.revision,'Falha de quota alterou revisão');
    let failures=0;
    const rpcFilter=SAVE_ROUTE_GLOB;
    await a.route(rpcFilter, route => {
      failures++;
      return route.fulfill({status:503,json:{message:'QA falha temporária de gravação'}});
    });
    await upload(payload);
    await expect.poll(async () => {
      const c=await cache(a);
      return failures>0 && c.pending && c.revision===initial.revision &&
        c.data.studyEvents.some(e=>e.id===event.id);
    }).toBe(true);
    const pending=await cache(a);
    check(equal({...pending.data,updatedAt:initial.data.updatedAt,studyEvents:pending.data.studyEvents.filter(e=>e.id!==event.id)},initial.data),
      'O candidato modificou dados alheios à importação');
    check((await reload(b,initial.owner)).revision===initial.revision,'Falha simulada alterou o remoto');
    const acceptLeave = (d) => d.accept().catch(() => {});
    a.on('dialog', acceptLeave);
    try {
      await a.goto('about:blank');
    } finally {
      a.off('dialog', acceptLeave);
    }
    await a.unroute(rpcFilter);
    await observe(a,'estudo_student_states',()=>a.goto(new URL(baseUrl).origin, { waitUntil: 'domcontentloaded' }));
    await synced(a);
    const recovered=await cache(a);
    check(!recovered.pending && recovered.owner===initial.owner && recovered.revision===initial.revision+1 && equal(recovered.data,pending.data),'Retentativa não convergiu');
    const remote=await reload(b,initial.owner);
    check(equal(remote.data,recovered.data) && remote.revision===recovered.revision,'Cache e nuvem divergiram');
    // Substituição com o próprio backup completo mantém todos os dados; apenas o timestamp/revisão avança.
    await view(a,'backup');
    const beforeReplace=await cache(a);
    const result=await observe(a,'rpc/save_estudo_state',()=>upload(beforeReplace.data,true));
    check(result.rows[0]?.ok===true,'RPC não confirmou substituição completa');
    await synced(a);
    const after=await reload(b,initial.owner);
    check(after.revision===beforeReplace.revision+1 &&
      equal({...after.data,updatedAt:beforeReplace.data.updatedAt},beforeReplace.data),'Round-trip completo alterou o conteúdo');
    console.log('Backup QA: rejeições atômicas, pendência, retentativa e round-trip, revisões',initial.revision,recovered.revision,after.revision);
  } finally {
    try {
      await a.context().close();
      if (initial) await cleanup(b,initial,[marker]);
    } finally {
      await b.context().close();
    }
  }
});

test('Exclusão offline de compromisso não reaparece ao combinar inclusão independente', async ({browser}) => {
  test.skip(!localQA,'Cenário de exclusão reservado à stack descartável.');
  const a=await browser.newPage(), b=await browser.newPage();
  const markers=['QA-DELETE-'+randomUUID(),'QA-ADD-'+randomUUID()];
  let initial;
  try {
    await login(a); await login(b);
    initial=await cache(a);
    await view(a,'plan'); await add(a,markers[0]); await synced(a);
    const base=await reload(b,initial.owner);
    const event=base.data.studyEvents.find(e=>e.title===markers[0]);
    check(event && base.revision===initial.revision+1,'Compromisso descartável não confirmado');
    await reload(a,initial.owner); await view(a,'plan');
    await a.context().setOffline(true);
    await a.locator('[data-calendar-event-delete="'+event.id+'"]').click();
    await expect.poll(async()=>{
      const c=await cache(a);
      return c.pending && !c.data.studyEvents.some(e=>e.id===event.id);
    }).toBe(true);
    const device=await cache(a);
    await view(b,'plan'); await add(b,markers[1]); await synced(b);
    const cloud=await reload(b,initial.owner);
    check(cloud.data.studyEvents.some(e=>e.id===event.id) && cloud.data.studyEvents.some(e=>e.title===markers[1]),'Base concorrente inesperada');
    const result=await observe(a,'rpc/resolve_estudo_sync_conflict_v2',()=>a.context().setOffline(false));
    await synced(a);
    const expected=mergeIndependentStudentVersions(device.data,cloud.data,base.data);
    check(expected.ok && result.rows[0]?.ok && equal({...result.rows[0].latest_data,updatedAt:expected.data.updatedAt},expected.data),'Mesclagem divergente');
    for(const p of [a,b]){
      const final=await reload(p,initial.owner);
      check(!final.data.studyEvents.some(e=>e.id===event.id) && final.data.studyEvents.filter(e=>e.title===markers[1]).length===1,
        'Compromisso excluído reapareceu ou inclusão foi perdida');
    }
    console.log('Excluir + incluir: exclusão preservada, inclusão confirmada; revisão',result.rows[0].revision);
  } finally {
    try {
      await a.context().close();
      if(initial) await cleanup(b,initial,markers);
    } finally {
      await b.context().close();
    }
  }
});

test('Restauração: confirmação obsoleta e resposta perdida preservam progresso local', async ({browser}) => {
  test.skip(!localQA, 'Restauração concorrente reservada à stack descartável.');
  const a=await browser.newPage(), b=await browser.newPage();
  const marker='QA-RESTORE-'+randomUUID();
  let initial, release, restored, restores=0, saves=0;
  const gate=new Promise(r=>{release=r;});
  const filter=RESTORE_ROUTE_GLOB;
  try {
    await login(a); await login(b);
    initial=await cache(a);
    const snapshots=await versions(a);
    check(snapshots.length>0,'Fixture sem versões preservadas');
    const target=snapshots[0];
    const button=a.locator('[data-restore-version="'+target.id+'"]');
    a.on('request',req=>{
      if(req.method()==='POST' && req.url().endsWith(RESTORE_RPC_PATH)) restores++;
      if(req.method()==='POST' && req.url().endsWith(SAVE_RPC_PATH)) saves++;
    });
    await button.click();
    // Simular handler disparado enquanto confirmação está aberta (corrida local).
    await a.locator('#btnTheme').evaluate(el=>el.click());
    await synced(a);
    await a.locator('#btnConfirmOk').click();
    await expect(a.locator('#toast')).toContainText('O progresso mudou durante a confirmação');
    check(restores===0,'Confirmação obsoleta disparou restauração');
    const toggled=await reload(b,initial.owner);
    check(toggled.revision===initial.revision+1 && toggled.data.theme!==initial.data.theme,'Alteração local não confirmada');
    await a.locator('#btnTheme').click(); await synced(a);
    const base=await reload(b,initial.owner);
    check(equal({...base.data,updatedAt:initial.data.updatedAt},initial.data),'Recomposição antes da restauração falhou');
    // Executar a RPC real em loopback e reter a resposta para reproduzir
    // uma alteração local após o servidor já ter restaurado a versão.
    await a.route(filter,async route=>{
      check(new URL(route.request().url()).origin==='http://127.0.0.1:54321','RPC fora do ambiente descartável');
      const response=await route.fetch();
      const body=await response.json();
      restored=Array.isArray(body)?body[0]:body;
      await gate;
      // O servidor confirmou a operação, mas o navegador recebe erro de transporte.
      await route.fulfill({status:503,json:{message:'QA resposta da restauração perdida'}});
    });
    await expect(button).toBeEnabled(); await button.click();
    await a.locator('#btnConfirmOk').click();
    await expect.poll(()=>Boolean(restored?.ok)).toBe(true);
    check(restored.revision===base.revision+1,'RPC não avançou a revisão esperada');
    const beforeEdit=await cache(a);
    check(beforeEdit.restorePending===true && beforeEdit.pending && beforeEdit.revision===base.revision,'Intenção não persistida antes da RPC');
    const savesBefore=saves;
    await view(a,'plan'); await add(a,marker);
    await expect.poll(async()=>{
      const c=await cache(a);
      return c.restorePending===true && c.pending && c.data.studyEvents.some(e=>e.title===marker);
    }).toBe(true);
    const device=await cache(a);
    check(saves===savesBefore,'Gravação concorrente à restauração');
    const remote=await reload(b,initial.owner);
    check(remote.revision===restored.revision && equal(remote.data,restored.state_data),'Estado restaurado não confirmado no servidor');
    release();
    await expect(a.locator('#btnRetrySyncConflict')).toBeEnabled();
    await expect(a.locator('#btnKeepLocalVersion')).toBeDisabled();
    const uncertain=await cache(a);
    check(uncertain.syncConflict?.manualOnly===true && equal(device.data,uncertain.data),'Falha de resposta descartou o progresso local');
    await a.unroute(filter);
    await a.locator('#btnRetrySyncConflict').click();
    await expect(a.locator('#btnKeepLocalVersion')).toBeEnabled();
    await expect(a.locator('#syncConflictModal')).toBeVisible();
    const chosen=await observe(a,'rpc/resolve_estudo_sync_conflict_v2',()=>a.locator('#btnKeepLocalVersion').click());
    await synced(a);
    const final=await reload(b,initial.owner);
    check(chosen.rows[0]?.ok && final.revision===restored.revision+1 && equal(final.data,device.data),
      'Escolha local não preservou dados após resposta perdida');
    console.log('Restauração concorrente QA: confirmação bloqueada, resposta perdida, versão local recuperada; revisão',final.revision);
  } finally {
    release();
    try {
      await a.context().close();
      if(initial) await cleanup(b,initial,[marker]);
    } finally { await b.context().close(); }
  }
});

test('Reabertura offline com cache, fail-closed de admin, edição durante consulta e reconexão não bloqueante', async ({browser}) => {
  test.skip(!localQA, 'Reabertura offline e reconexão reservadas à stack descartável.');
  const a=await browser.newPage(), b=await browser.newPage();
  const markers=['QA-OFFLINE-BEFORE-'+randomUUID(), 'QA-OFFLINE-DURING-'+randomUUID()];
  let initial, releaseGet=()=>{}, releaseAdmin=()=>{};
  let adminReleased=false;
  try {
    await login(a); await login(b);
    initial=await cache(a);
    check(equal(initial.data,(await reload(b,initial.owner)).data),'Bases QA diferentes');
    await view(a,'plan');
    // Simula indisponibilidade da API Supabase durante recarga (reabertura offline com cache local e da biblioteca).
    const restFilter='**/rest/v1/**';
    await a.route(restFilter, route => route.abort('internetdisconnected'));
    await a.reload({ waitUntil: 'domcontentloaded' });
    await expect(a.locator('.app-shell')).toBeVisible({ timeout: 30000 });
    await expect(a.locator('#authGate')).toBeHidden();
    await expect(a.locator('#navAdmin')).toBeHidden();
    await expect(a.locator('#profileRole')).toHaveText('Estudante');
    const reopened=await cache(a);
    check(reopened.owner===initial.owner && equal(reopened.data,initial.data),'Reabertura offline não preservou dados locais');

    // Edição offline anterior à reconexão.
    await view(a,'plan');
    await add(a,markers[0]);
    await expect.poll(async()=>{
      const c=await cache(a);
      return c.pending && c.data.studyEvents.some(e=>e.title===markers[0]);
    }).toBe(true);

    // Prepara reconexão: retém is_estudo_admin (não pode bloquear sync) e o 1º GET para editar durante a consulta.
    await a.unroute(restFilter);
    let markAdminStarted, markGetStarted;
    const adminStarted=new Promise(r=>{markAdminStarted=r;});
    const adminGate=new Promise(r=>{releaseAdmin=()=>{adminReleased=true;r();};});
    const getStarted=new Promise(r=>{markGetStarted=r;});
    const getGate=new Promise(r=>{releaseGet=r;});
    let heldGet=false;
    const adminFilter='**/rest/v1/rpc/is_estudo_admin';
    const stateFilter=STATE_ROUTE_GLOB;
    await a.route(adminFilter, async route => {
      markAdminStarted();
      await adminGate;
      await route.continue();
    });
    await a.route(stateFilter, async route => {
      if (!heldGet && route.request().method()===STATE_READ_METHOD) {
        heldGet=true;
        markGetStarted();
        await getGate;
      }
      await route.continue();
    });

    await a.evaluate(()=>window.dispatchEvent(new Event('online')));
    await Promise.all([adminStarted, getStarted]);
    // Segunda edição local enquanto o GET remoto está em voo (R-01).
    await add(a,markers[1]);
    releaseGet();

    // Sincronização pessoal deve concluir mesmo com is_estudo_admin ainda pendente (R-02).
    await synced(a);
    check(adminReleased===false,'Reconsulta administrativa bloqueou a sincronização');
    const adminResp=a.waitForResponse(r=>new URL(r.url()).pathname==='/rest/v1/rpc/is_estudo_admin',{timeout:30000});
    releaseAdmin();
    check((await adminResp).ok(),'Falha na reconsulta administrativa');
    await expect(a.locator('#navAdmin')).toBeHidden();
    await expect(a.locator('#profileRole')).toHaveText('Estudante');

    const final=await reload(b,initial.owner);
    for (const title of markers) {
      check(final.data.studyEvents.filter(e=>e.title===title).length===1,'Alteração local perdida na reconexão: '+title);
    }
    console.log('Reabertura offline + reconexão QA: fail-closed, sync não bloqueada e edições preservadas; revisão',final.revision);
  } finally {
    releaseGet();
    releaseAdmin();
    try {
      await a.context().close();
      if(initial) await cleanup(b,initial,markers);
    } finally { await b.context().close(); }
  }
});

test('Reabertura offline e reconexão preservam conflito manual de restauração incerta (A-14)', async ({browser}) => {
  test.skip(!localQA, 'Preservação de conflito manual reservada à stack descartável.');
  const a=await browser.newPage(), b=await browser.newPage();
  let initial, restored, releaseRestore=()=>{}, releaseGet=()=>{};
  let saves=0, resolutions=0;
  const restoreGate=new Promise(r=>{releaseRestore=r;});
  const restoreFilter=RESTORE_ROUTE_GLOB;
  const restFilter='**/rest/v1/**';
  const stateFilter=STATE_ROUTE_GLOB;
  try {
    await login(a); await login(b);
    initial=await cache(a);
    const snapshots=await versions(a);
    check(snapshots.length>0,'Fixture sem versões preservadas');
    const target=snapshots[0];
    a.on('request',req=>{
      if(req.method()==='POST' && req.url().endsWith(SAVE_RPC_PATH)) saves++;
      if(req.method()==='POST' && req.url().endsWith(RESOLVE_RPC_PATH)) resolutions++;
    });

    // Executa restauração no servidor e retém a resposta para produzir restorePending durável no cache.
    await a.route(restoreFilter, async route => {
      check(new URL(route.request().url()).origin==='http://127.0.0.1:54321','RPC fora do ambiente descartável');
      const response=await route.fetch();
      const body=await response.json();
      restored=Array.isArray(body)?body[0]:body;
      await restoreGate;
      await route.abort('internetdisconnected');
    });
    const button=a.locator('[data-restore-version="'+target.id+'"]');
    await expect(button).toBeEnabled();
    await button.click();
    await a.locator('#btnConfirmOk').click();
    await expect.poll(()=>Boolean(restored?.ok)).toBe(true);
    const beforeReload=await cache(a);
    check(beforeReload.restorePending===true && beforeReload.pending,'restorePending não persistido antes da recarga');

    // Reabertura offline com restorePending ainda no cache: abre o app sem authGate e preserva conflito manual.
    await a.route(restFilter, route => route.abort('internetdisconnected'));
    await a.reload({ waitUntil: 'domcontentloaded' });
    releaseRestore();
    await expect(a.locator('.app-shell')).toBeVisible({ timeout: 30000 });
    await expect(a.locator('#authGate')).toBeHidden();
    await expect(a.locator('#syncConflictModal')).toBeVisible();
    await expect(a.locator('#btnRetrySyncConflict')).toBeEnabled();
    await expect(a.locator('#btnKeepLocalVersion')).toBeDisabled();
    await expect(a.locator('#btnUseCloudVersion')).toBeDisabled();
    const afterOfflineReload=await cache(a);
    check((afterOfflineReload.restorePending===true || afterOfflineReload.syncConflict?.manualOnly===true) &&
      equal(afterOfflineReload.data,beforeReload.data),
      'Reabertura offline não preservou restauração incerta ou descartou progresso local');
    check(saves===0 && resolutions===0,'Escrita ou mesclagem automática indevida durante reabertura offline');

    // Reconexão com edição local durante o GET de comparação: mantém manualOnly, sem push nem auto-merge.
    await a.unroute(restFilter);
    await a.unroute(restoreFilter);
    let markGetStarted;
    const getStarted=new Promise(r=>{markGetStarted=r;});
    const getGate=new Promise(r=>{releaseGet=r;});
    let heldGet=false;
    await a.route(stateFilter, async route => {
      if (!heldGet && route.request().method()===STATE_READ_METHOD) {
        heldGet=true;
        markGetStarted();
        await getGate;
      }
      await route.continue();
    });
    await a.evaluate(()=>window.dispatchEvent(new Event('online')));
    await getStarted;
    await a.locator('#btnTheme').evaluate(el=>el.click());
    releaseGet();

    await expect(a.locator('#syncConflictModal')).toBeVisible();
    await expect(a.locator('#btnKeepLocalVersion')).toBeEnabled();
    await expect(a.locator('#btnUseCloudVersion')).toBeEnabled();
    await a.waitForTimeout(800);
    check(saves===0 && resolutions===0,'Edição durante reconexão disparou push ou mesclagem automática sobre conflito manual');
    const duringConflict=await cache(a);
    check(duringConflict.syncConflict?.manualOnly===true && duringConflict.data.theme!==initial.data.theme,
      'Conflito manual ou edição local durante GET não foram preservados');

    // Escolha explícita preserva o estado local (inclusive edição durante GET) e converge; depois recompõe tema.
    const chosen=await observe(a,'rpc/resolve_estudo_sync_conflict_v2',()=>a.locator('#btnKeepLocalVersion').click());
    await synced(a);
    await expect(a.locator('#syncConflictModal')).toBeHidden();
    const afterChoice=await reload(b,initial.owner);
    check(chosen.rows[0]?.ok && resolutions===1 && afterChoice.revision===restored.revision+1 &&
      afterChoice.data.theme!==initial.data.theme,'Escolha manual não preservou edição local');
    await a.locator('#btnTheme').click();
    await synced(a);
    console.log('Conflito manual offline + reconexão QA: manualOnly preservado sem auto-merge; revisão',afterChoice.revision);
  } finally {
    releaseRestore();
    releaseGet();
    try {
      await a.context().close();
      if(initial) await cleanup(b,initial,[]);
    } finally { await b.context().close(); }
  }
});

test('Resolução de conflito: bloqueia chamadas duplicadas e preserva edição local durante a RPC (R-03)', async ({browser}) => {
  test.skip(!localQA, 'Resolução concorrente reservada à stack descartável.');
  const a=await browser.newPage(), b=await browser.newPage();
  let initial, releaseRpc=()=>{};
  let resolutions=0, heldResolve=false;
  const resolveFilter=RESOLVE_ROUTE_GLOB;
  try {
    await login(a); await login(b);
    initial=await cache(a);
    check(equal(initial.data,(await reload(b,initial.owner)).data),'Bases QA diferentes');
    const [localPreset, remotePreset]=['default','intensive','longterm'].filter(v=>v!==initial.data.srsConfig.preset);
    for (const p of [a,b]) await view(p,'errors');
    await a.context().setOffline(true);
    await preset(a,localPreset);
    await expect.poll(async()=>{
      const c=await cache(a);
      return c.pending && c.data.srsConfig.preset===localPreset;
    }).toBe(true);
    await preset(b,remotePreset);
    await synced(b);
    const cloud=await reload(b,initial.owner);
    check(cloud.revision===initial.revision+1 && cloud.data.srsConfig.preset===remotePreset,'Alteração de B não confirmada');

    await a.context().setOffline(false);
    await expect(a.locator('#syncConflictModal')).toBeVisible();
    await expect(a.locator('#btnKeepLocalVersion')).toBeEnabled();
    await expect(a.locator('#btnUseCloudVersion')).toBeEnabled();

    a.on('request',req=>{
      if(req.method()==='POST' && req.url().endsWith(RESOLVE_RPC_PATH)) resolutions++;
    });
    let markRpcInFlight;
    const rpcInFlight=new Promise(r=>{markRpcInFlight=r;});
    const rpcGate=new Promise(r=>{releaseRpc=r;});
    await a.route(resolveFilter, async route => {
      if (!heldResolve) {
        heldResolve=true;
        check(new URL(route.request().url()).origin==='http://127.0.0.1:54321','RPC fora do ambiente descartável');
        const response=await route.fetch();
        markRpcInFlight();
        await rpcGate;
        await route.fulfill({ response });
        return;
      }
      await route.continue();
    });

    await a.locator('#btnKeepLocalVersion').click();
    // Tenta disparo concorrente enquanto a 1ª resolução está em voo.
    await a.locator('#btnUseCloudVersion').evaluate(el=>el.click());
    await a.locator('#btnKeepLocalVersion').evaluate(el=>el.click());
    await rpcInFlight;
    await expect(a.locator('#btnKeepLocalVersion')).toBeDisabled();
    await expect(a.locator('#btnUseCloudVersion')).toBeDisabled();
    check(resolutions===1,'Disparo concorrente produziu RPC duplicada');

    // Altera estado local em memória enquanto a RPC ainda aguarda resposta.
    await a.locator('#btnTheme').evaluate(el=>el.click());
    releaseRpc();

    // Resposta ok:true da RPC não pode sobrescrever a edição feita durante a operação; exige escolha manual.
    await expect(a.locator('#syncConflictModal')).toBeVisible();
    await expect(a.locator('#btnKeepLocalVersion')).toBeEnabled();
    await expect(a.locator('#btnUseCloudVersion')).toBeEnabled();
    await a.waitForTimeout(600);
    check(resolutions===1,'Edição durante RPC disparou resolução automática');
    const during=await cache(a);
    check(during.syncConflict?.manualOnly===true && during.syncConflict?.remoteRevision===cloud.revision+1 &&
      during.data.theme!==initial.data.theme,'Edição feita durante RPC foi perdida ou manualOnly não foi ativado');

    await a.unroute(resolveFilter);
    const chosen=await observe(a,'rpc/resolve_estudo_sync_conflict_v2',()=>a.locator('#btnKeepLocalVersion').click());
    await synced(a);
    await expect(a.locator('#syncConflictModal')).toBeHidden();
    const afterChoice=await reload(b,initial.owner);
    check(chosen.rows[0]?.ok && resolutions===2 && afterChoice.revision===cloud.revision+2 &&
      afterChoice.data.theme!==initial.data.theme && afterChoice.data.srsConfig.preset===localPreset,
      'Escolha explícita não preservou edição feita durante a RPC');
    await a.locator('#btnTheme').click();
    await synced(a);
    console.log('Resolução concorrente R-03 QA: duplicidade bloqueada e edição durante RPC preservada; revisão',afterChoice.revision);
  } finally {
    releaseRpc();
    try {
      await a.context().close();
      if(initial) await cleanup(b,initial,[]);
    } finally { await b.context().close(); }
  }
});

test('Resolução de conflito: resposta de rede perdida exige nova consulta remota sem presumir falha (R-03)', async ({browser}) => {
  test.skip(!localQA, 'Resposta perdida na resolução reservada à stack descartável.');
  const a=await browser.newPage(), b=await browser.newPage();
  let initial, committed, resolutions=0, failedOnce=false;
  const resolveFilter=RESOLVE_ROUTE_GLOB;
  try {
    await login(a); await login(b);
    initial=await cache(a);
    check(equal(initial.data,(await reload(b,initial.owner)).data),'Bases QA diferentes');
    const [localPreset, remotePreset]=['default','intensive','longterm'].filter(v=>v!==initial.data.srsConfig.preset);
    for (const p of [a,b]) await view(p,'errors');
    await a.context().setOffline(true);
    await preset(a,localPreset);
    await expect.poll(async()=>{
      const c=await cache(a);
      return c.pending && c.data.srsConfig.preset===localPreset;
    }).toBe(true);
    await preset(b,remotePreset);
    await synced(b);
    const cloud=await reload(b,initial.owner);

    await a.context().setOffline(false);
    await expect(a.locator('#syncConflictModal')).toBeVisible();
    await expect(a.locator('#btnKeepLocalVersion')).toBeEnabled();

    a.on('request',req=>{
      if(req.method()==='POST' && req.url().endsWith(RESOLVE_RPC_PATH)) resolutions++;
    });
    // O servidor efetivamente comita a resolução, mas a resposta HTTP é perdida (503 simulado).
    await a.route(resolveFilter, async route => {
      if (!failedOnce) {
        failedOnce=true;
        check(new URL(route.request().url()).origin==='http://127.0.0.1:54321','RPC fora do ambiente descartável');
        const response=await route.fetch();
        const body=await response.json();
        committed=Array.isArray(body)?body[0]:body;
        await route.fulfill({status:503,json:{message:'QA resposta perdida na resolução'}});
        return;
      }
      await route.continue();
    });

    await a.locator('#btnKeepLocalVersion').click();
    await expect(a.locator('#btnRetrySyncConflict')).toBeEnabled();
    await expect(a.locator('#btnKeepLocalVersion')).toBeDisabled();
    await expect(a.locator('#btnUseCloudVersion')).toBeDisabled();
    check(committed?.ok===true && committed.revision===cloud.revision+1 && resolutions===1,
      'RPC não comitou ou disparou múltiplas vezes antes da resposta perdida');
    const uncertain=await cache(a);
    check(uncertain.syncConflict?.manualOnly===true && uncertain.pending,'Resposta perdida não travou manualOnly no cache');
    const serverAfter=await reload(b,initial.owner);
    check(serverAfter.revision===cloud.revision+1 && serverAfter.data.srsConfig.preset===localPreset,
      'Estado comitado no servidor divergente');

    // Nova consulta remota atualiza a comparação sem mesclagem automática e permite escolha explícita.
    await a.unroute(resolveFilter);
    await a.locator('#btnRetrySyncConflict').click();
    await expect(a.locator('#btnUseCloudVersion')).toBeEnabled();
    await expect(a.locator('#btnKeepLocalVersion')).toBeEnabled();
    await a.waitForTimeout(600);
    check(resolutions===1,'Consulta após resposta perdida disparou resolução automática');

    const chosen=await observe(a,'rpc/resolve_estudo_sync_conflict_v2',()=>a.locator('#btnUseCloudVersion').click());
    await synced(a);
    await expect(a.locator('#syncConflictModal')).toBeHidden();
    const final=await reload(b,initial.owner);
    check(chosen.rows[0]?.ok && final.revision===cloud.revision+1 && final.data.srsConfig.preset===localPreset,
      'Escolha explícita após consulta remota não convergiu');
    console.log('Resposta perdida R-03 QA: escolhas bloqueadas até nova consulta, manualOnly preservado; revisão',final.revision);
  } finally {
    try {
      await a.context().close();
      if(initial) await cleanup(b,initial,[]);
    } finally { await b.context().close(); }
  }
});

test('Persistência: edição concorrente durante save_estudo_state e falha de quota pós-ACK no localStorage (R-09)', async ({browser}) => {
  test.skip(!localQA, 'Persistência concorrente e quota pós-ACK reservadas à stack descartável.');
  const a=await browser.newPage(), b=await browser.newPage();
  const markers=['QA-R09-A-'+randomUUID(), 'QA-R09-B-'+randomUUID(), 'QA-R09-QUOTA-'+randomUUID()];
  let initial, releaseFirstSave=()=>{};
  let heldFirst=false, saveCount=0;
  const saveFilter=SAVE_ROUTE_GLOB;
  try {
    await login(a); await login(b);
    initial=await cache(a);
    check(equal(initial.data,(await reload(b,initial.owner)).data),'Bases QA diferentes');
    await view(a,'plan');

    a.on('request',req=>{
      if(req.method()==='POST' && req.url().endsWith(SAVE_RPC_PATH)) saveCount++;
    });
    let markFirstInFlight;
    const firstInFlight=new Promise(r=>{markFirstInFlight=r;});
    const firstGate=new Promise(r=>{releaseFirstSave=r;});
    await a.route(saveFilter, async route => {
      if (!heldFirst) {
        heldFirst=true;
        check(new URL(route.request().url()).origin==='http://127.0.0.1:54321','RPC fora do ambiente descartável');
        const response=await route.fetch();
        markFirstInFlight();
        await firstGate;
        await route.fulfill({ response });
        return;
      }
      await route.continue();
    });

    await add(a,markers[0]);
    await firstInFlight;
    // Segunda edição local enquanto a 1ª RPC save_estudo_state ainda aguarda resposta.
    await add(a,markers[1]);
    releaseFirstSave();
    await synced(a);
    await a.unroute(saveFilter);

    const afterConcurrent=await reload(b,initial.owner);
    check(saveCount>=2 && afterConcurrent.revision===initial.revision+2 &&
      afterConcurrent.data.studyEvents.some(e=>e.title===markers[0]) &&
      afterConcurrent.data.studyEvents.some(e=>e.title===markers[1]),
      'Edição concorrente durante save_estudo_state não foi drenada corretamente');

    // Simula falha de quota no localStorage durante gravação remota bem-sucedida (pós-ACK).
    const beforeQuota=await cache(a);
    await a.evaluate(()=>{
      const original=Storage.prototype.setItem;
      Storage.prototype.setItem=function(key,value){
        if(key.startsWith('estudo_student_cache_v1:')) throw new DOMException('QA quota pós-ACK','QuotaExceededError');
        return original.call(this,key,value);
      };
      window.__qaRestoreR09Storage=()=>{Storage.prototype.setItem=original; delete window.__qaRestoreR09Storage;};
    });
    try {
      const ack=await observe(a,'rpc/save_estudo_state',()=>add(a,markers[2]));
      check(ack.rows[0]?.ok===true && ack.rows[0]?.revision===beforeQuota.revision+1,'Servidor não confirmou gravação sob quota local');
      await expect(a.locator('#syncStatus')).toHaveText(/Salvo na nuvem — cache local não atualizado/i);
      await expect(a.locator('#toast')).toContainText('cache deste dispositivo não pôde ser atualizado');
      check(equal(await cache(a),beforeQuota),'Falha de quota pós-ACK apagou ou corrompeu cache anterior');
    } finally {
      await a.evaluate(()=>{ if(window.__qaRestoreR09Storage) window.__qaRestoreR09Storage(); });
    }

    const afterQuota=await reload(b,initial.owner);
    check(afterQuota.revision===beforeQuota.revision+1 &&
      afterQuota.data.studyEvents.some(e=>e.title===markers[2]),
      'Alteração confirmada na nuvem sob quota local não convergiu em B');
    console.log('Persistência R-09 QA: edição durante save drenada e quota pós-ACK reportada com precisão; revisão',afterQuota.revision);
  } finally {
    releaseFirstSave();
    try {
      await a.context().close();
      if(initial) await cleanup(b,initial,markers);
    } finally { await b.context().close(); }
  }
});

test('Autenticação: logout durante gravação pendente por debounce realiza flush real antes de encerrar sessão (R-04)', async ({browser}) => {
  test.skip(!localQA, 'Logout durante debounce reservado à stack descartável.');
  const a=await browser.newPage(), b=await browser.newPage();
  const marker='QA-R04-LOGOUT-'+randomUUID();
  let initial;
  try {
    await login(a); await login(b);
    initial=await cache(a);
    check(equal(initial.data,(await reload(b,initial.owner)).data),'Bases QA diferentes');
    await view(a,'plan');

    // Cria compromisso (debounce de 300ms/550ms) e aciona logout imediatamente com clique concorrente.
    const saved=await observe(a,'rpc/save_estudo_state',async()=>{
      await add(a,marker);
      await a.locator('#btnSignOut').click();
      await a.locator('#btnSignOut').evaluate(el=>el.click());
    });
    check(saved.rows[0]?.ok===true && saved.rows[0]?.revision===initial.revision+1,'Flush no logout não confirmou gravação pendente');
    await expect(a.locator('#authGate')).toBeVisible({ timeout: 30000 });
    await expect(a.locator('.app-shell')).toBeHidden();
    const remainingKeys=await a.evaluate(()=>Object.keys(localStorage).filter(k=>k.startsWith('estudo_student_cache_v1:')));
    check(remainingKeys.length===0,'Cache pessoal não foi limpo após logout sincronizado');

    const remote=await reload(b,initial.owner);
    check(remote.revision===initial.revision+1 && remote.data.studyEvents.some(e=>e.title===marker),
      'Alteração pendente no debounce foi perdida durante o logout');
    console.log('Autenticação R-04 QA: flush no logout durante debounce confirmado; revisão',remote.revision);
  } finally {
    try {
      await a.context().close();
      if(initial) await cleanup(b,initial,[marker]);
    } finally { await b.context().close(); }
  }
});

test('Autenticação (duas identidades): transição A -> B com RPC atrasada e quota bloqueia escrita cruzada e isola contas (R-04/R-09)', async ({browser}) => {
  test.skip(!localQA, 'Transição entre duas identidades sintéticas reservada à stack descartável.');
  const userB = await createDisposableUser();
  const ctxA = await browser.newContext();
  const a = await ctxA.newPage();
  const aVerify = await browser.newPage();
  const bVerify = await browser.newPage();
  const markerA1 = 'QA-R04-A1-' + randomUUID();
  const markerA2 = 'QA-R04-A2-' + randomUUID();
  const markerAQuota = 'QA-R04-AQUOTA-' + randomUUID();
  const markerB = 'QA-R04-B1-' + randomUUID();
  let initialA, aAuth = null, releaseFirstSave = () => {};
  const saveFilter = SAVE_ROUTE_GLOB;
  const decodeSub = (authHeader) => {
    try {
      const token = String(authHeader || '').replace(/^Bearer\s+/i, '').trim();
      const parts = token.split('.');
      if (parts.length !== 3) return null;
      return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'))?.sub || null;
    } catch { return null; }
  };
  const observedSaves = [];
  try {
    await login(a);
    aAuth = await openAuthDriver(a);
    await login(aVerify);
    await login(bVerify, userB);
    initialA = await cache(a);
    check(initialA.owner !== userB.id, 'As duas identidades sintéticas devem ser distintas');
    check(equal(initialA.data, (await reload(aVerify, initialA.owner)).data), 'Bases QA de A diferentes');

    await view(a, 'plan');
    let heldFirst = false, markFirstInFlight;
    const firstInFlight = new Promise(r => { markFirstInFlight = r; });
    const firstGate = new Promise(r => { releaseFirstSave = r; });

    await a.route(saveFilter, async route => {
      const req = route.request();
      const sub = decodeSub(req.headers()['authorization']);
      let titles = [];
      try { titles = (JSON.parse(req.postData() || '{}')?.p_data?.studyEvents || []).map(e => e.title); } catch {}
      observedSaves.push({ sub, titles });
      if (!heldFirst && sub === initialA.owner) {
        heldFirst = true;
        check(new URL(req.url()).origin === 'http://127.0.0.1:54321', 'RPC fora do ambiente descartável');
        const response = await route.fetch();
        markFirstInFlight();
        await firstGate;
        try { await route.fulfill({ response }); } catch (_) {}
        return;
      }
      try { await route.continue(); } catch (_) {}
    });

    // Conta A inicia gravação (retida em voo) e faz segunda edição local enquanto a RPC aguarda resposta.
    await add(a, markerA1);
    await withTimeout(firstInFlight, 30000, 'primeira RPC save_estudo_state de A não entrou em voo');
    await add(a, markerA2);

    // Enquanto a RPC de A ainda está pendente, autentica a Conta B no mesmo contexto/origem (troca real de JWT).
    await aAuth.signIn({ email: userB.email, password: userB.password });

    await expect(a.locator('#profileEmail')).toHaveText(userB.email, { timeout: 45000 });
    await synced(a);

    // Resposta tardia da RPC de A chega agora com B ativa: não pode contaminar B.
    releaseFirstSave();
    await a.waitForTimeout(400);

    await view(a, 'plan');
    await add(a, markerB);
    await synced(a);

    // Nenhuma gravação autenticada com JWT de B pode conter dados de A.
    check(observedSaves.every(s => !(s.sub === userB.id && (s.titles.includes(markerA1) || s.titles.includes(markerA2)))),
      'Dados da conta A vazaram em RPC autenticada com JWT da conta B');

    const cacheA = await cacheFor(a, initialA.owner);
    const cacheB = await cacheFor(a, userB.id);
    check(cacheA && cacheA.pending && cacheA.data.studyEvents.some(e => e.title === markerA2),
      'Alteração pendente de A não foi preservada no cache exclusivo de A durante troca para B');
    check(cacheB && !cacheB.pending && cacheB.data.studyEvents.some(e => e.title === markerB) &&
      !cacheB.data.studyEvents.some(e => e.title === markerA1 || e.title === markerA2),
      'Cache da conta B contaminado ou sem alteração própria');

    const remoteB = await reload(bVerify, userB.id);
    check(remoteB.data.studyEvents.some(e => e.title === markerB) &&
      !remoteB.data.studyEvents.some(e => e.title === markerA1 || e.title === markerA2),
      'Estado remoto da conta B contaminado por dados da conta A');
    const remoteA1 = await reload(aVerify, initialA.owner);
    check(remoteA1.data.studyEvents.some(e => e.title === markerA1) &&
      !remoteA1.data.studyEvents.some(e => e.title === markerB),
      'Estado remoto da conta A contaminado por dados da conta B');

    // Retorna para Conta A: sem base confirmada em memória após troca de conta, exige resolução manual segura.
    await a.unroute(saveFilter);
    await aAuth.signIn({ email, password });
    await expect(a.locator('#profileEmail')).toHaveText(email, { timeout: 45000 });
    await expect(a.locator('#syncConflictModal')).toBeVisible({ timeout: 45000 });
    await expect(a.locator('#btnKeepLocalVersion')).toBeEnabled();
    await a.locator('#btnKeepLocalVersion').click();
    await synced(a);

    const remoteA2 = await reload(aVerify, initialA.owner);
    check(remoteA2.data.studyEvents.some(e => e.title === markerA1) &&
      remoteA2.data.studyEvents.some(e => e.title === markerA2) &&
      !remoteA2.data.studyEvents.some(e => e.title === markerB),
      'Retorno para conta A não preservou ambas as alterações locais sem contaminação');

    // Quota na troca A -> B: fallback volátil segregado por identidade sem vazar para B e recuperado ao voltar para A.
    await a.route(saveFilter, route => route.fulfill({ status: 503, json: { message: 'QA indisponível sob quota' } }));
    await a.evaluate(() => {
      const original = Storage.prototype.setItem;
      Storage.prototype.setItem = function(key, value) {
        if (key.startsWith('estudo_student_cache_v1:')) throw new DOMException('QA quota troca', 'QuotaExceededError');
        return original.call(this, key, value);
      };
      window.__qaRestoreSwitchQuota = () => { Storage.prototype.setItem = original; delete window.__qaRestoreSwitchQuota; };
    });
    try {
      await view(a, 'plan');
      await add(a, markerAQuota);
      await expect(a.locator('#syncStatus')).toContainText(/Falha ao sincronizar|cache/i, { timeout: 20000 });

      await aAuth.signIn({ email: userB.email, password: userB.password });
      await expect(a.locator('#profileEmail')).toHaveText(userB.email, { timeout: 45000 });
      await expect(a.locator('.app-shell')).toBeVisible({ timeout: 45000 });
      const toastText = (await a.locator('#toast').textContent()) || '';
      check(/apenas nesta aba|cache/i.test(toastText), 'Aviso de falha de cache sob quota na troca não foi exibido: ' + toastText);
    } finally {
      await a.evaluate(() => { if (window.__qaRestoreSwitchQuota) window.__qaRestoreSwitchQuota(); });
      await a.unroute(saveFilter);
    }

    // Volta para A na mesma aba -> recupera snapshot volátil exclusivo de A e sincroniza.
    await aAuth.signIn({ email, password });
    await expect(a.locator('#profileEmail')).toHaveText(email, { timeout: 45000 });
    await synced(a);

    const remoteAFinal = await reload(aVerify, initialA.owner);
    const remoteBFinal = await reload(bVerify, userB.id);
    check(remoteAFinal.data.studyEvents.some(e => e.title === markerAQuota),
      'Snapshot volátil de A sob quota não foi recuperado ao retornar para a conta A');
    check(!remoteBFinal.data.studyEvents.some(e => e.title === markerAQuota),
      'Snapshot volátil de A vazou para a conta B');
    console.log('Duas identidades R-04/R-09 QA: isolamento JWT, preservação de A e fallback volátil confirmados; revisão A', remoteAFinal.revision);
  } finally {
    releaseFirstSave();
    try {
      if (aAuth) await aAuth.close();
      try { await a.unrouteAll({ behavior: 'ignoreErrors' }); } catch (_) {}
      await a.context().close();
      await bVerify.context().close();
      if (initialA) await cleanup(aVerify, initialA, [markerA1, markerA2, markerAQuota]);
    } finally {
      await aVerify.context().close();
    }
  }
});

test('Autenticação e persistência: recuperação após 401/JWT via TOKEN_REFRESHED e preservação de edição pós-aceite no logout (R-04/R-09)', async ({browser}) => {
  test.skip(!localQA, 'Recuperação 401/TOKEN_REFRESHED e edição pós-aceite no logout reservadas à stack descartável.');
  const ctxA = await browser.newContext();
  const a = await ctxA.newPage();
  const b = await browser.newPage();
  const marker401 = 'QA-R09-401-' + randomUUID();
  const markerPending = 'QA-R04-PEND-' + randomUUID();
  const markerAfterConfirm = 'QA-R04-POSTCONFIRM-' + randomUUID();
  let initial, aAuth = null, releaseLogout = () => {};
  const saveFilter = SAVE_ROUTE_GLOB;
  const logoutFilter = /\/auth\/v1\/logout/;
  try {
    await login(a);
    aAuth = await openAuthDriver(a);
    await login(b);
    initial = await cache(a);
    check(equal(initial.data, (await reload(b, initial.owner)).data), 'Bases QA diferentes');
    await view(a, 'plan');

    // 1) Erro 401/JWT -> preserva cache local sem loop, e refreshSession() (TOKEN_REFRESHED) retoma sync automaticamente.
    let failed401 = false;
    await a.route(saveFilter, route => {
      if (!failed401) {
        failed401 = true;
        return route.fulfill({ status: 401, json: { message: 'JWT expired' } });
      }
      return route.continue();
    });
    await add(a, marker401);
    await expect(a.locator('#syncStatus')).toContainText(/Sessão expirada/i, { timeout: 20000 });
    const cached401 = await cache(a);
    check(failed401 && cached401.pending && cached401.data.studyEvents.some(e => e.title === marker401),
      'Alteração não preservada no cache local após 401/JWT');

    await a.unroute(saveFilter);
    const recovered401 = await observe(a, 'rpc/save_estudo_state', async () => {
      await aAuth.refreshSession();
    });
    check(recovered401.rows[0]?.ok === true, 'TOKEN_REFRESHED não retomou gravação pendente após 401');
    await synced(a);
    await aAuth.close();
    aAuth = null;
    const after401 = await reload(b, initial.owner);
    check(after401.data.studyEvents.some(e => e.title === marker401), 'Alteração pós-401 não convergiu no servidor');

    // 2) Logout com alterações pendentes + edição DEPOIS do aceite enquanto /auth/v1/logout está em voo.
    await a.route(saveFilter, route => route.fulfill({ status: 503, json: { message: 'QA indisponível antes do logout' } }));
    await add(a, markerPending);
    await expect.poll(async () => {
      const c = await cache(a);
      return c.pending && c.data.studyEvents.some(e => e.title === markerPending);
    }).toBe(true);

    let markLogoutStarted;
    const logoutStarted = new Promise(r => { markLogoutStarted = r; });
    const logoutGate = new Promise(r => { releaseLogout = r; });
    await a.route(logoutFilter, async route => {
      markLogoutStarted();
      await logoutGate;
      try { await route.continue(); } catch (_) {}
    });

    await a.locator('#btnSignOut').click();
    await expect(a.locator('#confirmModal')).toBeVisible({ timeout: 15000 });
    await a.locator('#btnConfirmOk').click();
    await withTimeout(logoutStarted, 30000, 'requisição /auth/v1/logout não foi interceptada');

    // Edição nova realizada APÓS o aceite do descarte enquanto /auth/v1/logout aguarda resposta.
    await add(a, markerAfterConfirm);
    releaseLogout();
    await expect(a.locator('#authGate')).toBeVisible({ timeout: 30000 });

    const preservedAfterLogout = await cacheFor(a, initial.owner);
    check(preservedAfterLogout && preservedAfterLogout.pending &&
      preservedAfterLogout.data.studyEvents.some(e => e.title === markerAfterConfirm),
      'Edição realizada após aceite do logout foi descartada indevidamente');

    // Reautentica como A sem bloqueios -> sincroniza markerPending e markerAfterConfirm.
    await a.unroute(logoutFilter);
    await a.unroute(saveFilter);
    await a.locator('#authEmail').fill(email);
    await a.locator('#authPassword').fill(password);
    await a.locator('#authSubmit').click();
    await synced(a);

    const finalRemote = await reload(b, initial.owner);
    check(finalRemote.data.studyEvents.some(e => e.title === markerPending) &&
      finalRemote.data.studyEvents.some(e => e.title === markerAfterConfirm),
      'Edição pós-aceite no logout não sincronizou ao entrar novamente');
    console.log('401/TOKEN_REFRESHED + logout pós-aceite QA: recuperação e preservação confirmadas; revisão', finalRemote.revision);
  } finally {
    releaseLogout();
    try {
      if (aAuth) await aAuth.close();
      try { await a.unrouteAll({ behavior: 'ignoreErrors' }); } catch (_) {}
      await a.context().close();
      if (initial) await cleanup(b, initial, [marker401, markerPending, markerAfterConfirm]);
    } finally {
      await b.context().close();
    }
  }
});

test('Persistência D8: carregamento inicial atrasado com visibilitychange, pagehide e online preserva revisão, restorePending e conflito manual', async ({browser}) => {
  test.skip(!localQA, 'Homologação D8 de carregamento inicial atrasado reservada à stack descartável.');
  const a = await browser.newPage();
  const b = await browser.newPage();
  const markerD8 = 'QA-D8-PREHYDRATE-' + randomUUID();
  let initial, restored, primaryErr = null, releaseRestore = () => {}, releaseGet = () => {};
  const restoreFilter = RESTORE_ROUTE_GLOB;
  const stateFilter = STATE_ROUTE_GLOB;
  try {
    await login(a);
    await login(b);
    initial = await cache(a);
    check(equal(initial.data, (await reload(b, initial.owner)).data), 'Bases QA diferentes');

    // Cria revisão confirmada com markerD8 para garantir snapshot anterior restaurável.
    await view(a, 'plan');
    await add(a, markerD8);
    await synced(a);
    const savedState = await cache(a);
    check(savedState.revision === initial.revision + 1 && savedState.data.studyEvents.some(e => e.title === markerD8),
      'Revisão base para teste D8 não foi confirmada');

    const snapshots = await versions(a);
    check(snapshots.length > 0, 'Fixture sem versões preservadas para D8');
    const target = snapshots[0];

    // Produz restorePending durável (operação incerta) no cache pessoal com revisão > 0 e markerD8 preservado.
    const restoreGate = new Promise(r => { releaseRestore = r; });
    await a.route(restoreFilter, async route => {
      check(new URL(route.request().url()).origin === 'http://127.0.0.1:54321', 'RPC fora do ambiente descartável');
      const response = await route.fetch();
      const body = await response.json();
      restored = Array.isArray(body) ? body[0] : body;
      await restoreGate;
      try { await route.abort('internetdisconnected'); } catch (_) {}
    });

    const restoreBtn = a.locator('[data-restore-version="' + target.id + '"]');
    await expect(restoreBtn).toBeEnabled();
    await restoreBtn.click();
    await a.locator('#btnConfirmOk').click();
    await expect.poll(() => Boolean(restored?.ok)).toBe(true);

    const beforeReload = await cache(a);
    check(beforeReload.revision === savedState.revision && beforeReload.pending === true &&
      beforeReload.restorePending === true && beforeReload.data.studyEvents.some(e => e.title === markerD8),
      'Estado pendente/incerto esperado antes da recarga não foi persistido no cache');

    // Recarrega retendo o GET inicial antes de a hidratação concluir e dispara visibilitychange, pagehide e online.
    await a.unroute(restoreFilter);
    let heldGet = false, markGetInFlight;
    const getInFlight = new Promise(r => { markGetInFlight = r; });
    const getGate = new Promise(r => { releaseGet = r; });
    const preHydrationCalls = [];
    let watchingPreHydration = true;
    a.on('request', req => {
      if (!watchingPreHydration) return;
      const pathname = new URL(req.url()).pathname;
      if ([SAVE_RPC_PATH, RESOLVE_RPC_PATH,
        '/rest/v1/rpc/get_estudo_questions', '/rest/v1/rpc/is_estudo_admin'].includes(pathname)) {
        preHydrationCalls.push(pathname);
      }
    });
    await a.route(stateFilter, async route => {
      if (!heldGet && route.request().method() === STATE_READ_METHOD) {
        heldGet = true;
        markGetInFlight();
        await getGate;
      }
      try { await route.continue(); } catch (_) {}
    });

    await a.reload({ waitUntil: 'domcontentloaded' });
    releaseRestore();
    await withTimeout(getInFlight, 30000, 'GET inicial de estudo_student_states não entrou em voo');
    await expect(a.locator('.app-shell')).toBeHidden();

    const onDelayedGetStart = await cache(a);
    const hasUncertainMarker = Boolean(onDelayedGetStart.restorePending === true || onDelayedGetStart.syncConflict?.manualOnly === true);
    check(onDelayedGetStart.revision === savedState.revision && onDelayedGetStart.pending === true &&
      hasUncertainMarker && equal(onDelayedGetStart.data, beforeReload.data),
      'Cache pendente/incerto divergiu na entrada da recarga antes dos eventos de ciclo de vida');

    await a.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
      window.dispatchEvent(new Event('online'));
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
    });
    await a.waitForTimeout(400);

    const duringDelay = await cache(a);
    check(equal(duringDelay, onDelayedGetStart),
      'Eventos visibilitychange/pagehide/online durante GET inicial atrasado alteraram ou sobrescreveram o cache pendente');
    check(preHydrationCalls.length === 0,
      'Evento online antes da hidratação inicial disparou RPCs indevidas: ' + preHydrationCalls.join(', '));

    // Libera GET inicial: hidratação deve abrir conflito manual (manualOnly) sem push/merge automático.
    watchingPreHydration = false;
    let autoWrites = 0;
    a.on('request', req => {
      if (req.method() === 'POST' && (req.url().endsWith(SAVE_RPC_PATH) || req.url().endsWith(RESOLVE_RPC_PATH))) {
        autoWrites++;
      }
    });
    releaseGet();
    await a.unroute(stateFilter);
    await expect(a.locator('.app-shell')).toBeVisible({ timeout: 45000 });
    await expect(a.locator('#syncConflictModal')).toBeVisible({ timeout: 30000 });
    await expect(a.locator('#btnKeepLocalVersion')).toBeEnabled();
    await expect(a.locator('#btnUseCloudVersion')).toBeEnabled();
    await a.waitForTimeout(500);
    check(autoWrites === 0, 'Conflito manual de restauração incerta disparou gravação/mesclagem automática');

    const afterHydration = await cache(a);
    check(afterHydration.pending === true && afterHydration.syncConflict?.manualOnly === true &&
      afterHydration.data.studyEvents.some(e => e.title === markerD8),
      'Marcador manualOnly ou conteúdo pendente não preservados após hidratação');

    // Escolha explícita confirma convergência no servidor.
    await a.locator('#btnKeepLocalVersion').click();
    await synced(a);
    await expect(a.locator('#syncConflictModal')).toBeHidden();

    const finalRemote = await reload(b, initial.owner);
    check(finalRemote.revision === restored.revision + 1 &&
      finalRemote.data.studyEvents.some(e => e.title === markerD8),
      'Progresso pendente preservado em D8 não convergiu no servidor após escolha explícita');
    console.log('D8 carregamento inicial atrasado QA: cache, revisão, restorePending e conflito manual preservados; revisão', finalRemote.revision);
  } catch (err) {
    primaryErr = err;
    throw err;
  } finally {
    releaseRestore();
    releaseGet();
    try {
      try { await a.unrouteAll({ behavior: 'ignoreErrors' }); } catch (_) {}
      await a.context().close();
      if (initial) {
        if (primaryErr) {
          try { await cleanup(b, initial, [markerD8]); } catch (_) {}
        } else {
          await cleanup(b, initial, [markerD8]);
        }
      }
    } finally {
      await b.context().close();
    }
  }
});

test('Autenticação D8/D8b: PASSWORD_RECOVERY real (Mailpit) com visibilitychange, pagehide e online preserva cache pendente até concluir nova senha', async ({browser}) => {
  test.skip(!localQA, 'Homologação D8/D8b de PASSWORD_RECOVERY via Mailpit reservada à stack descartável.');
  const userRec = await createDisposableUser();
  const newPassword = 'QaRecNew!' + randomUUID();
  const a = await browser.newPage();
  const b = await browser.newPage();
  const markerInit = 'QA-D8-REC-INIT-' + randomUUID();
  const markerPending = 'QA-D8-REC-PEND-' + randomUUID();
  const markerPostRec = 'QA-D8-REC-POST-' + randomUUID();
  const saveFilter = SAVE_ROUTE_GLOB;
  try {
    await login(a, userRec);
    await view(a, 'plan');
    await add(a, markerInit);
    await synced(a);
    const rev1 = await cacheFor(a, userRec.id);
    check(rev1 && rev1.revision === 1 && rev1.data.studyEvents.some(e => e.title === markerInit),
      'Estado inicial da conta sintética de recuperação não foi confirmado');

    // Gera alteração local pendente (sem confirmar no servidor) no cache exclusivo de userRec.
    await a.route(saveFilter, route => route.fulfill({ status: 503, json: { message: 'QA indisponível pré-recovery' } }));
    await add(a, markerPending);
    await expect.poll(async () => {
      const c = await cacheFor(a, userRec.id);
      return Boolean(c && c.pending && c.revision === 1 && c.data.studyEvents.some(e => e.title === markerPending));
    }).toBe(true);
    const cachedBeforeRecovery = await cacheFor(a, userRec.id);

    // Solicita recuperação real de senha e captura o link via Mailpit local (mantém saveFilter 503 durante unload).
    const cfg = readFileSync(__dirname + '/../../public/config.js', 'utf8');
    const anonMatch = cfg.match(/"supabaseAnonKey"\s*:\s*"([^"]+)"/);
    const anonKey = process.env.QA_ANON_KEY || (anonMatch && anonMatch[1]) || '';
    check(anonKey, 'QA_ANON_KEY ausente');
    const recRes = await fetch('http://127.0.0.1:54321/auth/v1/recover?redirect_to=' + encodeURIComponent(new URL(baseUrl).origin), {
      method: 'POST',
      headers: { apikey: anonKey, Authorization: 'Bearer ' + anonKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: userRec.email })
    });
    check(recRes.ok, 'Falha ao solicitar e-mail de recuperação de senha na stack local');

    let recoveryLink = null;
    for (let i = 0; i < 30 && !recoveryLink; i++) {
      const list = await (await fetch('http://127.0.0.1:54324/api/v1/messages')).json();
      const candidates = (list.messages || []).filter(m => m.To?.some(x => x.Address === userRec.email));
      for (const m of candidates) {
        const msg = await (await fetch('http://127.0.0.1:54324/api/v1/message/' + m.ID)).json();
        const html = msg.HTML || msg.Text || '';
        const match = html.match(/https?:\/\/(?:127\.0\.0\.1|localhost):54321\/auth\/v1\/verify\?[^"'\s<>]+/);
        const candidateLink = match?.[0]?.replaceAll('&amp;', '&') || '';
        if (candidateLink.includes('type=recovery')) {
          recoveryLink = candidateLink.replace('://localhost:', '://127.0.0.1:');
          break;
        }
      }
      if (!recoveryLink) await new Promise(r => setTimeout(r, 1000));
    }
    check(recoveryLink, 'Link de recuperação (type=recovery) não chegou ao Mailpit');

    await a.goto(recoveryLink, { waitUntil: 'domcontentloaded' });
    await expect(a.locator('#authTitle')).toHaveText('Definir nova senha', { timeout: 30000 });
    await expect(a.locator('.app-shell')).toBeHidden();
    await expect(a.locator('#syncConflictModal')).toBeHidden();

    // Agora libera a rede (unroute saveFilter) em modo PASSWORD_RECOVERY e monitora qualquer chamada /rest/v1/.
    await a.unroute(saveFilter);
    const cachedOnRecoveryEntry = await cacheFor(a, userRec.id);
    check(cachedOnRecoveryEntry && cachedOnRecoveryEntry.pending === true && cachedOnRecoveryEntry.revision === 1 &&
      equal(cachedOnRecoveryEntry.data, cachedBeforeRecovery.data),
      'Cache pendente não estava intacto ao entrar em PASSWORD_RECOVERY');

    const recoveryRestCalls = [];
    let watchingRecovery = true;
    a.on('request', req => {
      if (!watchingRecovery) return;
      const pathname = new URL(req.url()).pathname;
      if (pathname.startsWith('/rest/v1/')) recoveryRestCalls.push(pathname);
    });

    // Dispara visibilitychange, pagehide e online durante PASSWORD_RECOVERY com rede liberada.
    await a.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
      window.dispatchEvent(new Event('online'));
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
    });
    await a.waitForTimeout(500);

    const cachedDuringRecovery = await cacheFor(a, userRec.id);
    check(equal(cachedDuringRecovery, cachedOnRecoveryEntry),
      'Cache pendente foi alterado ou perdido por visibilitychange/pagehide/online durante PASSWORD_RECOVERY');
    check(recoveryRestCalls.length === 0,
      'Evento online durante PASSWORD_RECOVERY disparou chamadas /rest/v1/ indevidas: ' + recoveryRestCalls.join(', '));
    await expect(a.locator('#authTitle')).toHaveText('Definir nova senha');
    await expect(a.locator('.app-shell')).toBeHidden();
    await expect(a.locator('#syncConflictModal')).toBeHidden();

    // Conclui a definição da nova senha -> sai de recovery, reidrata e sincroniza markerPending.
    watchingRecovery = false;
    await a.locator('#authPassword').fill(newPassword);
    await a.locator('#authSubmit').click();
    await synced(a);

    await login(b, { email: userRec.email, password: newPassword });
    const remoteAfterRec = await reload(b, userRec.id);
    check(remoteAfterRec.revision === 2 &&
      remoteAfterRec.data.studyEvents.some(e => e.title === markerInit) &&
      remoteAfterRec.data.studyEvents.some(e => e.title === markerPending),
      'Alteração pendente pré-recovery não convergiu no servidor após redefinir senha');

    // Confirma que após sair do modo recovery novas edições voltam a persistir normalmente.
    await view(a, 'plan');
    await add(a, markerPostRec);
    await synced(a);
    const remotePostRec = await reload(b, userRec.id);
    check(remotePostRec.revision === 3 &&
      remotePostRec.data.studyEvents.some(e => e.title === markerPostRec),
      'Persistência pós-recovery não funcionou após sair do modo recovery');
    console.log('D8/D8b PASSWORD_RECOVERY QA: cache pendente preservado sob visibilitychange/pagehide/online e sincronizado; revisão', remotePostRec.revision);
  } finally {
    try {
      try { await a.unrouteAll({ behavior: 'ignoreErrors' }); } catch (_) {}
      await a.context().close();
    } finally {
      await b.context().close();
    }
  }
});

test('Substituição de backup R-05: concorrência entre dispositivos sem auto-merge, falha 503 + recarregamento e escolha explícita', async ({browser}) => {
  test.skip(!localQA, 'Homologação R-05 de substituição de backup reservada à stack descartável.');
  const userR05 = await createDisposableUser();
  const a = await browser.newPage();
  const b = await browser.newPage();
  const markerBase = 'QA-R05-BASE-' + randomUUID();
  const markerOther1 = 'QA-R05-OTHER1-' + randomUUID();
  const markerBackup1 = 'QA-R05-BKP1-' + randomUUID();
  const markerBackup2 = 'QA-R05-BKP2-' + randomUUID();
  const markerOther2 = 'QA-R05-OTHER2-' + randomUUID();
  const markerBackup3 = 'QA-R05-BKP3-' + randomUUID();
  const saveFilter = SAVE_ROUTE_GLOB;
  const file = value => ({ name: 'qa-r05-backup.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(value)) });
  async function uploadReplace(value) {
    const chooser = a.waitForEvent('filechooser');
    await a.locator('#btnImportBackupReplace').click();
    await expect(a.locator('#confirmModal')).toBeVisible();
    await a.locator('#btnConfirmOk').click();
    await (await chooser).setFiles(file(value));
  }
  const makeBackup = (baseData, id, title) => ({
    ...baseData,
    studyEvents: [{ id, title, date: '2027-03-15', type: 'goal', completed: false, notes: '', createdAt: Date.now() }]
  });
  let autoResolveRequests = 0;
  let countAutoResolve = false;
  a.on('request', req => {
    if (countAutoResolve && new URL(req.url()).pathname.endsWith(RESOLVE_RPC_PATH)) {
      autoResolveRequests++;
    }
  });
  try {
    await login(a, userR05);
    await login(b, userR05);
    await view(a, 'plan');
    await add(a, markerBase);
    await synced(a);
    const baseA = await cacheFor(a, userR05.id);
    const baseB = await reload(b, userR05.id);
    check(baseA.revision === 1 && baseB.revision === 1 && baseB.data.studyEvents.some(e => e.title === markerBase),
      'Base inicial R-05 não sincronizada entre dispositivos');

    // Fase A: outro dispositivo (B) adiciona compromisso independente (rev 2); A substitui por backup (esperando rev 1).
    await view(b, 'plan');
    await add(b, markerOther1);
    await synced(b);
    const rev2B = await cacheFor(b, userR05.id);
    check(rev2B.revision === 2 && rev2B.data.studyEvents.some(e => e.title === markerOther1),
      'Alteração concorrente no dispositivo B não atingiu rev 2');

    await view(a, 'backup');
    autoResolveRequests = 0;
    countAutoResolve = true;
    const backup1 = makeBackup(baseA.data, 'r05-bkp-1-' + randomUUID(), markerBackup1);
    const staleRpc = await observe(a, 'rpc/save_estudo_state', () => uploadReplace(backup1));
    check(staleRpc.rows[0]?.stale === true && Number(staleRpc.rows[0]?.revision) === 2,
      'Substituição concorrente não recebeu stale=true na rev 2');
    await expect(a.locator('#syncConflictModal')).toBeVisible({ timeout: 20000 });
    await expect(a.locator('#btnKeepLocalVersion')).toBeEnabled();
    await a.waitForTimeout(500);
    check(autoResolveRequests === 0, 'Substituição por backup disparou mesclagem automática indevida');
    const conflictA = await cacheFor(a, userR05.id);
    check(conflictA.manualSyncIntent === 'replace' && conflictA.syncConflict?.manualOnly === true &&
      conflictA.data.studyEvents.some(e => e.title === markerBackup1) &&
      !conflictA.data.studyEvents.some(e => e.title === markerOther1),
      'Conflito de substituição não preservou manualOnly/manualSyncIntent ou misturou dados da nuvem');

    // Escolha explícita: manter o backup aplicado neste dispositivo -> rev 3.
    countAutoResolve = false;
    const chosen1 = await observe(a, 'rpc/resolve_estudo_sync_conflict_v2', () => a.locator('#btnKeepLocalVersion').click());
    check(chosen1.rows[0]?.ok === true && Number(chosen1.rows[0]?.revision) === 3,
      'Escolha explícita da substituição não confirmou rev 3');
    await synced(a);
    const afterChoice1A = await cacheFor(a, userR05.id);
    const afterChoice1B = await reload(b, userR05.id);
    check(!afterChoice1A.manualSyncIntent && !afterChoice1A.pending && afterChoice1B.revision === 3 &&
      afterChoice1B.data.studyEvents.some(e => e.title === markerBackup1) &&
      !afterChoice1B.data.studyEvents.some(e => e.title === markerOther1),
      'Nuvem não convergiu para o backup escolhido após resolução explícita');

    // Fase B: falha 503 durante substituição, alteração concorrente em B (rev 4), recarregamento de A -> conflito manual sem auto-merge.
    let failCount = 0;
    await a.route(saveFilter, route => {
      failCount++;
      return route.fulfill({ status: 503, json: { message: 'QA R-05 503 temporário' } });
    });
    await view(a, 'backup');
    const backup2 = makeBackup(afterChoice1A.data, 'r05-bkp-2-' + randomUUID(), markerBackup2);
    await uploadReplace(backup2);
    await expect.poll(async () => {
      const c = await cacheFor(a, userR05.id);
      return Boolean(failCount > 0 && c?.pending && c.revision === 3 && c.manualSyncIntent === 'replace' &&
        c.data.studyEvents.some(e => e.title === markerBackup2));
    }).toBe(true);

    await view(b, 'plan');
    await add(b, markerOther2);
    await synced(b);
    const rev4B = await cacheFor(b, userR05.id);
    check(rev4B.revision === 4, 'Alteração concorrente em B durante falha 503 não atingiu rev 4');

    await a.unroute(saveFilter);
    autoResolveRequests = 0;
    countAutoResolve = true;
    await observe(a, 'estudo_student_states', () => a.reload());
    await expect(a.locator('#syncConflictModal')).toBeVisible({ timeout: 30000 });
    await expect(a.locator('#btnKeepLocalVersion')).toBeEnabled();
    await a.waitForTimeout(500);
    check(autoResolveRequests === 0, 'Recarregamento com replace pendente disparou auto-merge');
    const conflictAfterReload = await cacheFor(a, userR05.id);
    check(conflictAfterReload.manualSyncIntent === 'replace' && conflictAfterReload.syncConflict?.manualOnly === true &&
      conflictAfterReload.data.studyEvents.some(e => e.title === markerBackup2),
      'Intenção de substituição não sobreviveu ao recarregamento após 503');

    countAutoResolve = false;
    await observe(a, 'rpc/resolve_estudo_sync_conflict_v2', () => a.locator('#btnKeepLocalVersion').click());
    await synced(a);
    const afterChoice2B = await reload(b, userR05.id);
    check(afterChoice2B.revision === 5 && afterChoice2B.data.studyEvents.some(e => e.title === markerBackup2) &&
      !afterChoice2B.data.studyEvents.some(e => e.title === markerOther2),
      'Escolha explícita pós-reload não convergiu na rev 5');

    // Fase C: recuperação limpa após falha 503 (sem revisão concorrente) -> reload conclui substituição na rev 6.
    failCount = 0;
    await a.route(saveFilter, route => {
      failCount++;
      return route.fulfill({ status: 503, json: { message: 'QA R-05 503 recuperável' } });
    });
    await view(a, 'backup');
    const backup3 = makeBackup(afterChoice2B.data, 'r05-bkp-3-' + randomUUID(), markerBackup3);
    await uploadReplace(backup3);
    await expect.poll(async () => {
      const c = await cacheFor(a, userR05.id);
      return Boolean(failCount > 0 && c?.pending && c.revision === 5 && c.manualSyncIntent === 'replace' &&
        c.data.studyEvents.some(e => e.title === markerBackup3));
    }).toBe(true);
    await a.unroute(saveFilter);
    await observe(a, 'rpc/save_estudo_state', () => a.reload());
    await synced(a);
    const afterRecoverA = await cacheFor(a, userR05.id);
    const afterRecoverB = await reload(b, userR05.id);
    check(!afterRecoverA.pending && !afterRecoverA.manualSyncIntent && afterRecoverB.revision === 6 &&
      afterRecoverB.data.studyEvents.some(e => e.title === markerBackup3),
      'Recuperação de substituição após falha de rede 503 não convergiu na rev 6');
    console.log('R-05 substituição de backup QA: concorrência manualOnly, 503+reload e recuperação validados; revisão', afterRecoverB.revision);
  } finally {
    try {
      try { await a.unrouteAll({ behavior: 'ignoreErrors' }); } catch (_) {}
      await a.context().close();
    } finally {
      await b.context().close();
    }
  }
});

test('Exclusão transacional R-07 (btnWipeAll): falha de quota, alteração durante confirmação, concorrência sem auto-merge e preservação de preferências/biblioteca', async ({browser}) => {
  test.skip(!localQA, 'Homologação R-07 de btnWipeAll reservada à stack descartável.');
  const userR07 = await createDisposableUser();
  const a = await browser.newPage();
  const b = await browser.newPage();
  const markerKeep = 'QA-R07-KEEP-' + randomUUID();
  const markerOther = 'QA-R07-OTHER-' + randomUUID();
  let saveCalls = 0;
  let watchSaves = false;
  let autoResolveRequests = 0;
  let countAutoResolve = false;
  a.on('request', req => {
    const pathname = new URL(req.url()).pathname;
    if (watchSaves && pathname.endsWith(SAVE_RPC_PATH)) saveCalls++;
    if (countAutoResolve && pathname.endsWith(RESOLVE_RPC_PATH)) autoResolveRequests++;
  });
  try {
    await login(a, userR07);
    await login(b, userR07);
    await view(a, 'plan');
    await add(a, markerKeep);
    await synced(a);
    const baseA = await cacheFor(a, userR07.id);
    const baseB = await reload(b, userR07.id);
    check(baseA.revision === 1 && baseB.revision === 1 && baseB.data.studyEvents.some(e => e.title === markerKeep),
      'Base inicial R-07 não sincronizada');

    // Fase A: falha de armazenamento (QuotaExceededError) no btnWipeAll aborta sem apagar memória, cache ou nuvem.
    await view(a, 'backup');
    await a.evaluate(() => {
      const original = Storage.prototype.setItem;
      Storage.prototype.setItem = function(key, value) {
        if (key.startsWith('estudo_student_cache_v1:')) throw new DOMException('QA R07 quota', 'QuotaExceededError');
        return original.call(this, key, value);
      };
      window.__qaRestoreR07Storage = () => { Storage.prototype.setItem = original; delete window.__qaRestoreR07Storage; };
    });
    saveCalls = 0;
    watchSaves = true;
    try {
      await a.locator('#btnWipeAll').click();
      await expect(a.locator('#confirmModal')).toBeVisible();
      await a.locator('#btnConfirmOk').click();
      await expect(a.locator('#toast')).toContainText('Exclusão não aplicada');
      await a.waitForTimeout(400);
      check(saveCalls === 0, 'Falha de quota no btnWipeAll enviou RPC save_estudo_state indevidamente');
      const cacheAfterQuota = await cacheFor(a, userR07.id);
      check(equal(cacheAfterQuota, baseA), 'Falha de quota no btnWipeAll alterou o cache local');
    } finally {
      watchSaves = false;
      await a.evaluate(() => window.__qaRestoreR07Storage && window.__qaRestoreR07Storage());
    }
    const remoteAfterQuota = await reload(b, userR07.id);
    check(remoteAfterQuota.revision === 1 && remoteAfterQuota.data.studyEvents.some(e => e.title === markerKeep),
      'Falha de quota no btnWipeAll alterou os dados remotos');

    // Fase B: alteração durante a confirmação aberta (já sincronizada na nuvem, avançando revisão e snapshot) cancela o wipe.
    await a.locator('#btnWipeAll').click();
    await expect(a.locator('#confirmModal')).toBeVisible();
    await observe(a, 'rpc/save_estudo_state', () => a.evaluate(() => document.getElementById('btnTheme').click()));
    await synced(a);
    const themeAfterChange = (await cacheFor(a, userR07.id)).data.theme;
    check(themeAfterChange !== baseA.data.theme, 'Alteração de tema durante confirmação não foi aplicada');
    saveCalls = 0;
    watchSaves = true;
    await a.locator('#btnConfirmOk').click();
    await expect(a.locator('#toast')).toContainText('Exclusão cancelada');
    await a.waitForTimeout(400);
    watchSaves = false;
    check(saveCalls === 0, 'Wipe cancelado por mudança durante confirmação enviou RPC indevida');
    const cacheAfterCancel = await cacheFor(a, userR07.id);
    const remoteAfterCancel = await reload(b, userR07.id);
    check(cacheAfterCancel.revision === 2 && remoteAfterCancel.revision === 2 &&
      cacheAfterCancel.data.studyEvents.some(e => e.title === markerKeep) &&
      remoteAfterCancel.data.studyEvents.some(e => e.title === markerKeep),
      'Dados modificados durante a confirmação do wipe foram excluídos indevidamente');

    // Fase C: alteração concorrente em B (rev 3) durante wipe deliberado em A (rev 2) -> bloqueia auto-merge e preserva tema/srsConfig/biblioteca.
    const bankCountBefore = Number((await a.locator('#bankCountBadge').textContent() || '0').trim());
    const libraryCacheBefore = await a.evaluate(() => localStorage.getItem('estudo_library_cache_v1'));
    const srsConfigBefore = cacheAfterCancel.data.srsConfig;

    await view(b, 'plan');
    await add(b, markerOther);
    await synced(b);
    const rev3B = await cacheFor(b, userR07.id);
    check(rev3B.revision === 3 && rev3B.data.studyEvents.some(e => e.title === markerOther),
      'Alteração concorrente em B não atingiu rev 3');

    await view(a, 'backup');
    autoResolveRequests = 0;
    countAutoResolve = true;
    await a.locator('#btnWipeAll').click();
    await expect(a.locator('#confirmModal')).toBeVisible();
    const wipeStale = await observe(a, 'rpc/save_estudo_state', () => a.locator('#btnConfirmOk').click());
    check(wipeStale.rows[0]?.stale === true && Number(wipeStale.rows[0]?.revision) === 3,
      'Wipe concorrente não recebeu stale=true na rev 3');
    await expect(a.locator('#syncConflictModal')).toBeVisible({ timeout: 20000 });
    await expect(a.locator('#btnKeepLocalVersion')).toBeEnabled();
    await a.waitForTimeout(500);
    check(autoResolveRequests === 0, 'Exclusão deliberada disparou mesclagem automática indevida');
    const conflictWipe = await cacheFor(a, userR07.id);
    check(conflictWipe.manualSyncIntent === 'wipe' && conflictWipe.syncConflict?.manualOnly === true &&
      conflictWipe.data.studyEvents.length === 0 && conflictWipe.data.theme === themeAfterChange,
      'Conflito de wipe não preservou manualOnly/manualSyncIntent/tema ou reintroduziu dados');

    // Escolha explícita: manter exclusão deste dispositivo -> rev 4, preservando tema, srsConfig e biblioteca.
    countAutoResolve = false;
    const chosenWipe = await observe(a, 'rpc/resolve_estudo_sync_conflict_v2', () => a.locator('#btnKeepLocalVersion').click());
    check(chosenWipe.rows[0]?.ok === true && Number(chosenWipe.rows[0]?.revision) === 4,
      'Escolha explícita do wipe não confirmou rev 4');
    await synced(a);
    const finalA = await cacheFor(a, userR07.id);
    const finalB = await reload(b, userR07.id);
    const bankCountAfter = Number((await a.locator('#bankCountBadge').textContent() || '0').trim());
    const libraryCacheAfter = await a.evaluate(() => localStorage.getItem('estudo_library_cache_v1'));
    check(!finalA.pending && !finalA.manualSyncIntent && finalB.revision === 4 &&
      finalB.data.studyEvents.length === 0 && finalB.data.history.length === 0 &&
      finalB.data.theme === themeAfterChange && equal(finalB.data.srsConfig, srsConfigBefore) &&
      bankCountAfter === bankCountBefore && libraryCacheAfter === libraryCacheBefore,
      'Estado final pós-wipe não preservou preferências/biblioteca ou deixou dados pessoais');
    console.log('R-07 wipe transacional QA: quota, mudança durante confirmação, concorrência manualOnly e preservação validados; revisão', finalB.revision);
  } finally {
    try {
      await a.evaluate(() => window.__qaRestoreR07Storage && window.__qaRestoreR07Storage()).catch(() => {});
      await a.context().close();
    } finally {
      await b.context().close();
    }
  }
});

test('Pós-commit real e R-06: perda de resposta após commit real em substituição/wipe exige escolha manual e quota pós-ACK preserva edição de outra aba', async ({browser}) => {
  test.skip(!localQA, 'Homologação R-06 e pós-commit real reservada à stack descartável.');
  const userR06 = await createDisposableUser();
  const ctxA = await browser.newContext();
  const a = await ctxA.newPage();
  const b = await browser.newPage();
  const markerBase = 'QA-R06-BASE-' + randomUUID();
  const markerReplaceCommit = 'QA-R06-REPLACE-COMMIT-' + randomUUID();
  const markerQuotaPostAck = 'QA-R06-QUOTA-ACK-' + randomUUID();
  const saveFilter = SAVE_ROUTE_GLOB;
  const file = value => ({ name: 'qa-r06-backup.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(value)) });
  async function uploadReplace(value) {
    const chooser = a.waitForEvent('filechooser');
    await a.locator('#btnImportBackupReplace').click();
    await expect(a.locator('#confirmModal')).toBeVisible();
    await a.locator('#btnConfirmOk').click();
    await (await chooser).setFiles(file(value));
  }
  const makeBackup = (baseData, id, title) => ({
    ...baseData,
    studyEvents: [{ id, title, date: '2027-04-20', type: 'goal', completed: false, notes: '', createdAt: Date.now() }]
  });
  let autoResolveRequests = 0;
  let countAutoResolve = false;
  a.on('request', req => {
    if (countAutoResolve && new URL(req.url()).pathname.endsWith(RESOLVE_RPC_PATH)) {
      autoResolveRequests++;
    }
  });
  try {
    await login(a, userR06);
    await login(b, userR06);
    await view(a, 'plan');
    await add(a, markerBase);
    await synced(a);
    const baseA = await cacheFor(a, userR06.id);
    const baseB = await reload(b, userR06.id);
    check(baseA.revision === 1 && baseB.revision === 1, 'Base inicial R-06 não sincronizada');

    // Fase A: substituição de backup com commit REAL no Postgres seguido de perda da resposta HTTP.
    let replaceCommittedRev = 0;
    let droppedReplace = false;
    await a.route(saveFilter, async route => {
      if (!droppedReplace) {
        droppedReplace = true;
        const realRes = await route.fetch();
        const rows = await realRes.json().catch(() => []);
        replaceCommittedRev = Number(rows?.[0]?.revision) || 0;
        check(realRes.ok() && rows?.[0]?.ok === true && replaceCommittedRev === 2,
          'Commit real de substituição não ocorreu no servidor antes da perda de resposta');
        return route.fulfill({ status: 503, json: { message: 'QA perda de resposta pós-commit (replace)' } });
      }
      return route.continue();
    });
    await view(a, 'backup');
    const bkp1 = makeBackup(baseA.data, 'r06-rep-' + randomUUID(), markerReplaceCommit);
    await uploadReplace(bkp1);
    await expect.poll(async () => {
      const c = await cacheFor(a, userR06.id);
      return Boolean(droppedReplace && replaceCommittedRev === 2 && c?.pending && c.revision === 1 && c.manualSyncIntent === 'replace');
    }).toBe(true);
    const serverAfterReplaceDrop = await reload(b, userR06.id);
    check(serverAfterReplaceDrop.revision === 2 &&
      serverAfterReplaceDrop.data.studyEvents.some(e => e.title === markerReplaceCommit),
      'Servidor não refletiu commit real de substituição antes da perda de resposta');

    await a.unroute(saveFilter);
    autoResolveRequests = 0;
    countAutoResolve = true;
    await observe(a, 'estudo_student_states', () => a.reload());
    await expect(a.locator('#syncConflictModal')).toBeVisible({ timeout: 30000 });
    await expect(a.locator('#btnUseCloudVersion')).toBeEnabled();
    await a.waitForTimeout(400);
    check(autoResolveRequests === 0, 'Reload após commit real perdido (replace) disparou auto-merge');
    const conflictReplace = await cacheFor(a, userR06.id);
    check(conflictReplace.syncConflict?.manualOnly === true && conflictReplace.manualSyncIntent === 'replace',
      'Reload pós-commit perdido (replace) não manteve manualOnly/manualSyncIntent');
    countAutoResolve = false;
    await observe(a, 'rpc/resolve_estudo_sync_conflict_v2', () => a.locator('#btnUseCloudVersion').click());
    await synced(a);
    const afterPhaseA = await cacheFor(a, userR06.id);
    check(afterPhaseA.revision === 2 && !afterPhaseA.pending && !afterPhaseA.manualSyncIntent,
      'Resolução explícita após commit perdido (replace) não convergiu na rev 2');

    // Fase B: exclusão deliberada (btnWipeAll) com commit REAL no Postgres seguido de perda da resposta HTTP.
    let wipeCommittedRev = 0;
    let droppedWipe = false;
    await a.route(saveFilter, async route => {
      if (!droppedWipe) {
        droppedWipe = true;
        const realRes = await route.fetch();
        const rows = await realRes.json().catch(() => []);
        wipeCommittedRev = Number(rows?.[0]?.revision) || 0;
        check(realRes.ok() && rows?.[0]?.ok === true && wipeCommittedRev === 3,
          'Commit real de wipe não ocorreu no servidor antes da perda de resposta');
        return route.fulfill({ status: 503, json: { message: 'QA perda de resposta pós-commit (wipe)' } });
      }
      return route.continue();
    });
    await view(a, 'backup');
    await a.locator('#btnWipeAll').click();
    await expect(a.locator('#confirmModal')).toBeVisible();
    await a.locator('#btnConfirmOk').click();
    await expect.poll(async () => {
      const c = await cacheFor(a, userR06.id);
      return Boolean(droppedWipe && wipeCommittedRev === 3 && c?.pending && c.revision === 2 && c.manualSyncIntent === 'wipe');
    }).toBe(true);
    const serverAfterWipeDrop = await reload(b, userR06.id);
    check(serverAfterWipeDrop.revision === 3 && serverAfterWipeDrop.data.studyEvents.length === 0,
      'Servidor não refletiu commit real de wipe antes da perda de resposta');

    await a.unroute(saveFilter);
    autoResolveRequests = 0;
    countAutoResolve = true;
    await observe(a, 'estudo_student_states', () => a.reload());
    await expect(a.locator('#syncConflictModal')).toBeVisible({ timeout: 30000 });
    await expect(a.locator('#btnUseCloudVersion')).toBeEnabled();
    await a.waitForTimeout(400);
    check(autoResolveRequests === 0, 'Reload após commit real perdido (wipe) disparou auto-merge');
    const conflictWipe = await cacheFor(a, userR06.id);
    check(conflictWipe.syncConflict?.manualOnly === true && conflictWipe.manualSyncIntent === 'wipe',
      'Reload pós-commit perdido (wipe) não manteve manualOnly/manualSyncIntent');
    countAutoResolve = false;
    await observe(a, 'rpc/resolve_estudo_sync_conflict_v2', () => a.locator('#btnUseCloudVersion').click());
    await synced(a);
    const afterPhaseB = await cacheFor(a, userR06.id);
    check(afterPhaseB.revision === 3 && !afterPhaseB.pending && !afterPhaseB.manualSyncIntent,
      'Resolução explícita após commit perdido (wipe) não convergiu na rev 3');

    // Fase C: falha de quota pós-ACK com outra aba compartilhando o localStorage.
    // O ACK de A não confirma a edição pendente gravada pela aba irmã.
    const peer = await a.context().newPage();
    await peer.route('**/*', route => route.fulfill({contentType: 'text/html', body: '<html><body>QA storage peer</body></html>'}));
    await peer.goto(a.url());
    const peerMarker = 'QA-R06-PEER-' + randomUUID();
    let ackQuotaRev = 0;
    let interceptedAckQuota = false;
    await a.route(saveFilter, async route => {
      if (!interceptedAckQuota) {
        interceptedAckQuota = true;
        const realRes = await route.fetch();
        const rows = await realRes.json().catch(() => []);
        ackQuotaRev = Number(rows?.[0]?.revision) || 0;
        check(realRes.ok() && rows?.[0]?.ok === true && ackQuotaRev === 4,
          'Commit real para prova de quota pós-ACK não atingiu rev 4');
        // A página irmã tem a mesma origem e contexto; representa uma edição
        // offline persistida entre o commit no servidor e a entrega do ACK a A.
        await peer.evaluate(({id, marker}) => {
          const key = 'estudo_student_cache_v1:' + id;
          const record = JSON.parse(localStorage.getItem(key));
          record.data.studyEvents.push({id: marker, title: marker, date: '2027-04-10', type: 'goal', completed: false, notes: '', createdAt: Date.now()});
          record.pending = true;
          localStorage.setItem(key, JSON.stringify(record));
        }, {id: userR06.id, marker: peerMarker});
        await a.evaluate(() => {
          const original = Storage.prototype.setItem;
          Storage.prototype.setItem = function(key, value) {
            if (key.startsWith('estudo_student_cache_v1:')) throw new DOMException('QA R06 quota pós-ACK', 'QuotaExceededError');
            return original.call(this, key, value);
          };
          window.__qaRestoreR06Storage = () => { Storage.prototype.setItem = original; delete window.__qaRestoreR06Storage; };
        });
        return route.fulfill({ status: realRes.status(), contentType: 'application/json', body: JSON.stringify(rows) });
      }
      return route.continue();
    });
    await view(a, 'backup');
    const bkpQuota = makeBackup(afterPhaseB.data, 'r06-qack-' + randomUUID(), markerQuotaPostAck);
    try {
      await uploadReplace(bkpQuota);
      await expect(a.locator('#syncStatus')).toHaveText(/Salvo na nuvem — cache local não atualizado/i, { timeout: 20000 });
      check(ackQuotaRev === 4, 'ACK remoto sob quota não confirmou rev 4');
      const sharedCache = await cacheFor(a, userR06.id);
      check(sharedCache?.pending && sharedCache.data.studyEvents.some(e => e.id === peerMarker),
        'ACK de A não pode apagar dados pendentes da aba irmã sob quota');
    } finally {
      await a.unroute(saveFilter);
      await a.evaluate(() => window.__qaRestoreR06Storage && window.__qaRestoreR06Storage());
    }

    // Recarregar exige escolha explícita, preservando a edição da aba irmã.
    await peer.close();
    await observe(a, 'estudo_student_states', () => a.reload());
    await expect(a.locator('#syncConflictModal')).toBeVisible({ timeout: 30000 });
    await expect(a.locator('#btnUseCloudVersion')).toBeEnabled();
    const pendingPeer = await cacheFor(a, userR06.id);
    check(pendingPeer?.syncConflict?.manualOnly === true && pendingPeer.data.studyEvents.some(e => e.id === peerMarker),
      'Reload perdeu a edição pendente da aba irmã');
    await observe(a, 'rpc/resolve_estudo_sync_conflict_v2', () => a.locator('#btnUseCloudVersion').click());
    await synced(a);
    await expect(a.locator('#syncConflictModal')).toBeHidden();
    const afterReloadA = await cacheFor(a, userR06.id);
    const afterReloadB = await reload(b, userR06.id);
    check(afterReloadA.revision === 4 && !afterReloadA.pending && !afterReloadA.manualSyncIntent &&
      afterReloadB.revision === 4 && afterReloadB.data.studyEvents.some(e => e.title === markerQuotaPostAck),
      'Resolução explícita após quota pós-ACK não convergiu na rev 4');
    console.log('R-06 + pós-commit real QA: replace/wipe pós-commit perdido e quota pós-ACK preservando aba irmã validados; revisão', afterReloadB.revision);
  } finally {
    try {
      await a.evaluate(() => window.__qaRestoreR06Storage && window.__qaRestoreR06Storage()).catch(() => {});
      try { await a.unrouteAll({ behavior: 'ignoreErrors' }); } catch (_) {}
      await a.context().close();
    } finally {
      await b.context().close();
    }
  }
});

test('Biblioteca compartilhada R-11: logout limpa cache da biblioteca, reabertura offline sem cache preserva dados pessoais e reconexão recarrega biblioteca', async ({browser}) => {
  test.skip(!localQA, 'Homologação R-11 de cache da biblioteca reservada à stack descartável.');
  const userR11 = await createDisposableUser();
  const a = await browser.newPage();
  const b = await browser.newPage();
  const markerInit = 'QA-R11-INIT-' + randomUUID();
  const markerOffline = 'QA-R11-OFFLINE-' + randomUUID();
  const restFilter = '**/rest/v1/**';
  try {
    await login(a, userR11);
    await view(a, 'plan');
    await add(a, markerInit);
    await synced(a);
    const hasLibAfterLogin = await a.evaluate(() => localStorage.getItem('estudo_library_cache_v1') !== null);
    check(hasLibAfterLogin, 'Cache da biblioteca deveria estar presente após login online');

    // Fase A: logout explícito limpa estudo_library_cache_v1 e zera o badge de biblioteca em memória.
    await a.locator('#btnSignOut').click();
    await expect(a.locator('#authGate')).toBeVisible({ timeout: 20000 });
    const libAfterSignOut = await a.evaluate(() => localStorage.getItem('estudo_library_cache_v1'));
    const bankBadgeAfterSignOut = Number((await a.locator('#bankCountBadge').textContent() || '0').trim());
    check(libAfterSignOut === null && bankBadgeAfterSignOut === 0,
      'Logout explícito não limpou estudo_library_cache_v1 ou manteve questões em memória');

    // Fase B: novo login, cria alteração pendente offline, remove estudo_library_cache_v1 e recarrega offline -> app abre sem authGate preservando dados pessoais.
    await a.locator('#authEmail').fill(userR11.email);
    await a.locator('#authPassword').fill(userR11.password);
    await a.locator('#authSubmit').click();
    await synced(a);
    await view(a, 'plan');

    const ctxA = a.context();
    let offlineSaveBlocked = 0;
    const blockRestOffline = (route) => {
      if (route.request().url().includes('/rest/v1/rpc/save_estudo_state')) offlineSaveBlocked++;
      return route.abort('internetdisconnected');
    };
    await ctxA.route(restFilter, blockRestOffline);
    await a.route(restFilter, blockRestOffline);
    await add(a, markerOffline);
    await expect.poll(async () => {
      const c = await cacheFor(a, userR11.id);
      return Boolean(offlineSaveBlocked > 0 && c?.pending && c.data.studyEvents.some(e => e.title === markerOffline));
    }, { timeout: 15000 }).toBe(true);
    await a.evaluate(() => localStorage.removeItem('estudo_library_cache_v1'));
    check(await a.evaluate(() => localStorage.getItem('estudo_library_cache_v1')) === null,
      'Falha ao remover estudo_library_cache_v1 para simular abertura degradada');

    await a.reload({ waitUntil: 'domcontentloaded' });
    await expect(a.locator('.app-shell')).toBeVisible({ timeout: 30000 });
    await expect(a.locator('#authGate')).toBeHidden();
    await expect(a.locator('#syncStatus')).toHaveText(/Offline/i);
    const cacheOffline = await cacheFor(a, userR11.id);
    check(cacheOffline?.pending === true &&
      cacheOffline.data.studyEvents.some(e => e.title === markerInit) &&
      cacheOffline.data.studyEvents.some(e => e.title === markerOffline),
      'Dados pessoais offline não foram preservados na abertura sem cache de biblioteca');

    // Fase C: reconexão online recarrega biblioteca (get_estudo_questions) e sincroniza pendência pessoal na rev 2.
    await a.unroute(restFilter, blockRestOffline);
    await ctxA.unroute(restFilter, blockRestOffline);
    const libRespPromise = a.waitForResponse(
      r => new URL(r.url()).pathname.endsWith('/rest/v1/rpc/get_estudo_questions') && r.ok(),
      { timeout: 30000 }
    );
    await a.evaluate(() => window.dispatchEvent(new Event('online')));
    await libRespPromise;
    await synced(a);

    const hasLibAfterReconnect = await a.evaluate(() => localStorage.getItem('estudo_library_cache_v1') !== null);
    check(hasLibAfterReconnect, 'Reconexão online não recarregou nem recriou cache da biblioteca');
    await login(b, userR11);
    const remoteFinal = await reload(b, userR11.id);
    check(remoteFinal.revision === 2 &&
      remoteFinal.data.studyEvents.some(e => e.title === markerInit) &&
      remoteFinal.data.studyEvents.some(e => e.title === markerOffline),
      'Alteração pendente offline não convergiu na rev 2 após abertura degradada e reconexão');
    console.log('A-11 biblioteca QA: logout limpo, abertura offline sem cache de biblioteca e reconexão validados; revisão', remoteFinal.revision);
  } finally {
    try {
      try { await a.context().unrouteAll({ behavior: 'ignoreErrors' }); } catch (_) {}
      try { await a.unrouteAll({ behavior: 'ignoreErrors' }); } catch (_) {}
      await a.context().close();
    } finally {
      await b.context().close();
    }
  }
});

test('R-11 e R-06 complementar: clique em #syncStatus durante restauração não cria pendência fictícia e PASSWORD_RECOVERY em trânsito preserva restorePending', async ({browser}) => {
  test.skip(!localQA, 'Homologação R-11 e R-06 complementar reservada à stack descartável.');
  const userCase = await createDisposableUser();
  const newPassword = 'QaR06New!' + randomUUID();
  const ctxA = await browser.newContext();
  const a = await ctxA.newPage();
  const b = await browser.newPage();
  let aRec = null;
  const markerBase = 'QA-R11-BASE-' + randomUUID();
  const markerCloud = 'QA-R11-CLOUD-' + randomUUID();
  const markerLocal = 'QA-R11-LOCAL-' + randomUUID();
  const restoreFilter = RESTORE_ROUTE_GLOB;
  const file = value => ({ name: 'qa-r11-backup.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(value)) });
  let releaseRestore1 = () => {};
  let releaseRestore2 = () => {};
  let saveCalls = 0;
  let watchSaves = false;
  a.on('request', req => {
    if (watchSaves && new URL(req.url()).pathname.endsWith(SAVE_RPC_PATH)) saveCalls++;
  });
  try {
    await login(a, userCase);
    await login(b, userCase);
    await view(a, 'plan');
    await add(a, markerBase);
    await synced(a);
    const baseA = await cacheFor(a, userCase.id);
    const baseB = await reload(b, userCase.id);
    check(baseA.revision === 1 && baseB.revision === 1, 'Base inicial R-11 não sincronizada');

    // Gera snapshots no histórico privado via conflito de substituição resolvido manualmente (rev 3).
    await view(b, 'plan');
    await add(b, markerCloud);
    await synced(b);
    await view(a, 'backup');
    const chooser = a.waitForEvent('filechooser');
    await a.locator('#btnImportBackupReplace').click();
    await expect(a.locator('#confirmModal')).toBeVisible();
    await a.locator('#btnConfirmOk').click();
    await (await chooser).setFiles(file({
      ...baseA.data,
      studyEvents: [{ id: 'r11-loc-' + randomUUID(), title: markerLocal, date: '2027-06-01', type: 'goal', completed: false, notes: '', createdAt: Date.now() }]
    }));
    await expect(a.locator('#syncConflictModal')).toBeVisible({ timeout: 20000 });
    await observe(a, 'rpc/resolve_estudo_sync_conflict_v2', () => a.locator('#btnKeepLocalVersion').click());
    await synced(a);
    const rev3 = await cacheFor(a, userCase.id);
    check(rev3.revision === 3, 'Fixture de histórico para R-11 não atingiu rev 3');

    // Fase A (R-11): retém restore_estudo_state_version, clica em #syncStatus durante a RPC e valida ausência de pendência fictícia.
    const snaps1 = await versions(a);
    check(snaps1.length > 0, 'Sem versões preservadas para R-11');
    let markRestore1Started;
    const restore1Started = new Promise(r => { markRestore1Started = r; });
    const restore1Gate = new Promise(r => { releaseRestore1 = r; });
    let held1 = false;
    await a.route(restoreFilter, async route => {
      if (!held1) {
        held1 = true;
        markRestore1Started();
        await restore1Gate;
      }
      return route.continue();
    });
    saveCalls = 0;
    watchSaves = true;
    const btn1 = a.locator('[data-restore-version="' + snaps1[0].id + '"]');
    await expect(btn1).toBeEnabled();
    await btn1.click();
    await expect(a.locator('#confirmModal')).toBeVisible();
    await a.locator('#btnConfirmOk').click();
    await restore1Started;
    await expect.poll(async () => Boolean((await cacheFor(a, userCase.id))?.restorePending)).toBe(true);

    // Clique em #syncStatus durante a RPC de restauração em voo!
    await a.locator('#syncStatus').click();
    await expect(a.locator('#toast')).toContainText(/Aguarde a conclusão ou o cancelamento da restauração/i);
    await a.waitForTimeout(300);
    check(saveCalls === 0, 'Clique em #syncStatus durante restauração disparou save_estudo_state');

    // Libera restauração: deve concluir limpa na rev 4, SEM conflito falso causado por pendência fictícia!
    releaseRestore1();
    await synced(a);
    await a.unroute(restoreFilter);
    await expect(a.locator('#syncConflictModal')).toBeHidden();
    const afterRestore1 = await cacheFor(a, userCase.id);
    check(afterRestore1.revision === 4 && !afterRestore1.pending && !afterRestore1.restorePending,
      'Restauração não concluiu limpa na rev 4 após clique em #syncStatus');

    // Clique em #syncStatus com conta já sincronizada também não cria pendência fictícia.
    await a.locator('#syncStatus').click();
    await expect(a.locator('#toast')).toContainText(/já está sincronizada/i);
    await a.waitForTimeout(300);
    check(saveCalls === 0, 'Clique em #syncStatus com conta sincronizada disparou save_estudo_state');
    const afterIdleClick = await cacheFor(a, userCase.id);
    check(afterIdleClick.pending === false, 'Clique em #syncStatus com conta sincronizada criou pendência fictícia no cache');
    watchSaves = false;

    // Fase B (R-06 complementar): PASSWORD_RECOVERY real via Mailpit aberto em aba irmã enquanto a restauração está retida em trânsito.
    const snaps2 = await versions(a);
    check(snaps2.length > 0, 'Sem versões preservadas para Fase B (R-06 complementar)');
    let markRestore2Started;
    const restore2Started = new Promise(r => { markRestore2Started = r; });
    const restore2Gate = new Promise(r => { releaseRestore2 = r; });
    await a.route(restoreFilter, async route => {
      markRestore2Started();
      await restore2Gate;
      try { await route.abort('internetdisconnected'); } catch (_) {}
    });
    const btn2 = a.locator('[data-restore-version="' + snaps2[0].id + '"]');
    await expect(btn2).toBeEnabled();
    await btn2.click();
    await expect(a.locator('#confirmModal')).toBeVisible();
    await a.locator('#btnConfirmOk').click();
    await restore2Started;
    await expect.poll(async () => Boolean((await cacheFor(a, userCase.id))?.restorePending)).toBe(true);
    const cacheBeforeRecovery = await cacheFor(a, userCase.id);

    // Dispara recovery real e captura link type=recovery no Mailpit local.
    const cfg = readFileSync(__dirname + '/../../public/config.js', 'utf8');
    const anonMatch = cfg.match(/"supabaseAnonKey"\s*:\s*"([^"]+)"/);
    const anonKey = process.env.QA_ANON_KEY || (anonMatch && anonMatch[1]) || '';
    check(anonKey, 'QA_ANON_KEY ausente');
    const recRes = await fetch('http://127.0.0.1:54321/auth/v1/recover?redirect_to=' + encodeURIComponent(new URL(baseUrl).origin), {
      method: 'POST',
      headers: { apikey: anonKey, Authorization: 'Bearer ' + anonKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: userCase.email })
    });
    check(recRes.ok, 'Falha ao solicitar e-mail de recuperação de senha na Fase B');

    let recoveryLink = null;
    for (let i = 0; i < 30 && !recoveryLink; i++) {
      const list = await (await fetch('http://127.0.0.1:54324/api/v1/messages')).json();
      const candidates = (list.messages || []).filter(m => m.To?.some(x => x.Address === userCase.email));
      for (const m of candidates) {
        const msg = await (await fetch('http://127.0.0.1:54324/api/v1/message/' + m.ID)).json();
        const bodyHtml = msg.HTML || msg.Text || '';
        const match = bodyHtml.match(/https?:\/\/(?:127\.0\.0\.1|localhost):54321\/auth\/v1\/verify\?[^"'\s<>]+/);
        const candidateLink = match?.[0]?.replaceAll('&amp;', '&') || '';
        if (candidateLink.includes('type=recovery')) {
          recoveryLink = candidateLink.replace('://localhost:', '://127.0.0.1:');
          break;
        }
      }
      if (!recoveryLink) await new Promise(r => setTimeout(r, 1000));
    }
    check(recoveryLink, 'Link type=recovery não chegou ao Mailpit');

    // Abre o link de PASSWORD_RECOVERY em aba irmã (mesmo localStorage) com a restauração ainda em trânsito na aba a.
    // Monitora /rest/v1/ desde a abertura do link para comprovar ausência de GET/push prematuros antes de PASSWORD_RECOVERY.
    aRec = await ctxA.newPage();
    await aRec.route('**/*', route => {
      const u = new URL(route.request().url());
      return u.hostname === '127.0.0.1' || u.hostname === 'cdn.jsdelivr.net'
        ? route.continue() : route.abort();
    });
    const recoveryRestCalls = [];
    let watchingRecovery = true;
    aRec.on('request', req => {
      if (!watchingRecovery) return;
      const pathname = new URL(req.url()).pathname;
      if (pathname.startsWith('/rest/v1/')) recoveryRestCalls.push(pathname);
    });
    await aRec.goto(recoveryLink, { waitUntil: 'domcontentloaded' });
    await expect(aRec.locator('#authTitle')).toHaveText('Definir nova senha', { timeout: 30000 });
    await expect(aRec.locator('.app-shell')).toBeHidden();
    await expect(aRec.locator('#syncConflictModal')).toBeHidden();
    const cacheOnRecoveryEntry = await cacheFor(aRec, userCase.id);
    check(cacheOnRecoveryEntry?.restorePending === true && cacheOnRecoveryEntry.pending === true &&
      cacheOnRecoveryEntry.revision === cacheBeforeRecovery.revision &&
      equal(cacheOnRecoveryEntry.data, cacheBeforeRecovery.data),
      'restorePending não estava intacto ao entrar em PASSWORD_RECOVERY');

    await aRec.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
      window.dispatchEvent(new Event('online'));
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
    });
    await aRec.waitForTimeout(400);
    const cacheDuringRec = await cacheFor(aRec, userCase.id);
    check(cacheDuringRec?.restorePending === true && cacheDuringRec.pending === true &&
      equal(cacheDuringRec, cacheOnRecoveryEntry),
      'restorePending alterado por visibilitychange/pagehide/online durante PASSWORD_RECOVERY: ' + JSON.stringify({
        restorePending: cacheDuringRec?.restorePending,
        pending: cacheDuringRec?.pending,
        manualOnly: cacheDuringRec?.syncConflict?.manualOnly ?? null,
        revision: cacheDuringRec?.revision ?? null,
        recoveryRestCalls
      }));
    check(recoveryRestCalls.length === 0, 'Chamadas /rest/v1/ indevidas durante PASSWORD_RECOVERY: ' + recoveryRestCalls.join(', '));
    await expect(aRec.locator('#syncConflictModal')).toBeHidden();

    // Fecha a aba original sem disparar catch de rede e conclui a nova senha em aRec -> sai de recovery e exige escolha manual (manualOnly=true).
    await a.close();
    releaseRestore2();
    watchingRecovery = false;
    await aRec.locator('#authPassword').fill(newPassword);
    await aRec.locator('#authSubmit').click();
    await expect(aRec.locator('#syncConflictModal')).toBeVisible({ timeout: 30000 });
    await expect(aRec.locator('#btnUseCloudVersion')).toBeEnabled();
    const afterRecCache = await cacheFor(aRec, userCase.id);
    check(afterRecCache?.syncConflict?.manualOnly === true,
      'Após sair de recovery com restorePending, conflito deve exigir escolha manual');
    await observe(aRec, 'rpc/resolve_estudo_sync_conflict_v2', () => aRec.locator('#btnUseCloudVersion').click());
    await synced(aRec);
    const c = await browser.newPage();
    try {
      await login(c, { email: userCase.email, password: newPassword });
      const finalC = await reload(c, userCase.id);
      check(finalC.revision >= 4, 'Convergência após PASSWORD_RECOVERY durante restauração falhou');
      console.log('R-11 (#syncStatus) + R-06 complementar (PASSWORD_RECOVERY/restore) QA validados; revisão', finalC.revision);
    } finally {
      await c.context().close();
    }
  } finally {
    releaseRestore1();
    releaseRestore2();
    try {
      try { if (!a.isClosed()) await a.unrouteAll({ behavior: 'ignoreErrors' }); } catch (_) {}
      try { if (aRec && !aRec.isClosed()) await aRec.unrouteAll({ behavior: 'ignoreErrors' }); } catch (_) {}
      await ctxA.close();
    } finally {
      await b.context().close();
    }
  }
});

test('R-08 complementar: dados legados sem ID preservam sessão ativa, duas interrompidas, histórico e eventos, mantêm IDs estáveis no reload e bloqueiam auto-merge em base ambígua', async ({browser}) => {
  test.skip(!localQA, 'Homologação complementar R-08 (legado sem ID) reservada à stack descartável.');
  const userCase = await createDisposableUser();
  const tag = randomUUID().slice(0, 8);
  const titleActive = 'QA-R08-ATIVA-' + tag;
  const titleInt1 = 'QA-R08-INT1-' + tag;
  const titleInt2 = 'QA-R08-INT2-' + tag;
  const titleHist1 = 'QA-R08-HIST1-' + tag;
  const titleHist2 = 'QA-R08-HIST2-' + tag;
  const titleEvt1 = 'QA-R08-EVT1-' + tag;
  const titleEvt2 = 'QA-R08-EVT2-' + tag;
  const titleCloudEvt = 'QA-R08-CLOUD-' + tag;
  const titleLocalEvt = 'QA-R08-LOCAL-' + tag;
  const todayKey = new Date().toISOString().slice(0, 10);

  const cfg = readFileSync(__dirname + '/../../public/config.js', 'utf8');
  const anonMatch = cfg.match(/"supabaseAnonKey"\s*:\s*"([^"]+)"/);
  const anonKey = process.env.QA_ANON_KEY || (anonMatch && anonMatch[1]) || '';
  check(anonKey, 'QA_ANON_KEY ausente');

  // Autentica diretamente na stack descartável local para semear estado legado real SEM IDs na revisão 1.
  const tokRes = await fetch('http://127.0.0.1:54321/auth/v1/token?grant_type=password', {
    method: 'POST',
    headers: { apikey: anonKey, Authorization: 'Bearer ' + anonKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: userCase.email, password: userCase.password })
  });
  const tokBody = await tokRes.json();
  check(tokRes.ok && tokBody?.access_token, 'Falha ao obter token sintético para seed legado R-08');
  const authHeaders = {
    apikey: anonKey,
    Authorization: 'Bearer ' + tokBody.access_token,
    'Content-Type': 'application/json'
  };

  const legacyQuestion = (suffix) => ({
    id: 'qa-q-' + suffix,
    origin: 'Material Legado QA',
    topico: 'Direito Constitucional',
    dificuldade: 'Intermediária',
    enunciado: 'Questão sintética legada ' + suffix,
    alternativas: { A: 'Opção A', B: 'Opção B', C: 'Opção C', D: 'Opção D', E: 'Opção E' },
    gabarito: 'A',
    pegadinha_fgv: '',
    comentario: 'Explicação sintética ' + suffix
  });
  const legacyExam = (title, suffix, extra = {}) => ({
    title,
    mode: 'estudo',
    questions: [legacyQuestion(suffix)],
    answers: { 0: 'A' },
    elapsedSec: 45,
    startedAt: '2026-12-20T10:00:00.000Z',
    ...extra
  });
  const legacyPayloadRev1 = {
    history: [
      legacyExam(titleHist1, 'h1', { finishedAt: '2026-12-20T10:15:00.000Z', score: 100, correctCount: 1, totalCount: 1 }),
      legacyExam(titleHist2, 'h2', { finishedAt: '2026-12-21T10:15:00.000Z', score: 100, correctCount: 1, totalCount: 1 })
    ],
    activeExam: legacyExam(titleActive, 'act'),
    activeExams: [
      legacyExam(titleInt1, 'int1', { answers: {} }),
      legacyExam(titleInt2, 'int2', { answers: { 0: 'B' } })
    ],
    studyEvents: [
      { title: titleEvt1, date: todayKey, type: 'goal', completed: false, notes: '' },
      { title: titleEvt2, date: todayKey, type: 'law', completed: false, notes: '' }
    ],
    theme: 'dark',
    uiThemeVersion: 2,
    updatedAt: 1700000001000,
    srs: {},
    srsConfig: { active: true, dailyCap: 30, preset: 'balanced' },
    bankStudy: { favorites: {}, review: {}, consulted: {}, errorArchive: {} }
  };

  const seedRes = await seedStateViaRpc(authHeaders, legacyPayloadRev1, 0);
  const seedBody = await seedRes.json();
  const seedRow = Array.isArray(seedBody) ? seedBody[0] : seedBody;
  check(seedRes.ok && seedRow?.ok === true && Number(seedRow.revision) === 1,
    'Falha ao semear estado legado sem IDs na rev 1: ' + JSON.stringify(seedBody));

  const a = await browser.newPage();
  let autoResolveCalls = 0;
  let watchAutoResolve = false;
  a.on('request', req => {
    if (watchAutoResolve && new URL(req.url()).pathname.endsWith(RESOLVE_RPC_PATH)) {
      autoResolveCalls++;
    }
  });
  try {
    // 1) Carga inicial de estado legado sem IDs: preservação integral na memória/cache e na UI.
    await login(a, userCase);
    const cache1 = await cacheFor(a, userCase.id);
    check(cache1 && cache1.revision === 1 && !cache1.pending, 'Carga inicial legada não ficou limpa na rev 1');
    const extractIds = (data) => ({
      active: data.activeExam?.id || '',
      interrupted: (data.activeExams || []).map(x => x.id || ''),
      history: (data.history || []).map(x => x.id || ''),
      events: (data.studyEvents || []).map(x => x.id || '')
    });
    const ids1 = extractIds(cache1.data);
    const allIds1 = [ids1.active, ...ids1.interrupted, ...ids1.history, ...ids1.events];
    check(cache1.data.activeExam?.title === titleActive, 'Sessão ativa legada não preservada');
    check(cache1.data.activeExams.length === 2 &&
      cache1.data.activeExams[0].title === titleInt1 &&
      cache1.data.activeExams[1].title === titleInt2,
      'As duas sessões interrompidas legadas sem ID não foram preservadas');
    check(cache1.data.history.length === 2 &&
      cache1.data.history[0].title === titleHist1 &&
      cache1.data.history[1].title === titleHist2,
      'Registros legados de histórico sem ID não foram preservados');
    check(cache1.data.studyEvents.length === 2 &&
      cache1.data.studyEvents[0].title === titleEvt1 &&
      cache1.data.studyEvents[1].title === titleEvt2,
      'Eventos legados sem ID não foram preservados');
    check(allIds1.length === 7 && allIds1.every(id => typeof id === 'string' && id.length > 0) && new Set(allIds1).size === 7,
      'IDs reparados localmente não são todos preenchidos e distintos: ' + JSON.stringify(ids1));

    // Conferência visual na UI real: Resolver (ativa + 2 interrompidas), Desempenho (2 históricos) e Plano (2 eventos).
    await view(a, 'solve');
    await expect(a.locator('#solveActiveCard')).toBeVisible();
    await expect(a.locator('#solveActiveTitle')).toHaveText(titleActive);
    await expect(a.locator('#savedExamsCard')).toBeVisible();
    await expect(a.locator('#savedExamList')).toContainText(titleInt1);
    await expect(a.locator('#savedExamList')).toContainText(titleInt2);
    await expect(a.locator('[data-resume-saved-exam]')).toHaveCount(2);
    await view(a, 'analytics');
    await expect(a.locator('#analyticsHistoryList')).toContainText(titleHist1);
    await expect(a.locator('#analyticsHistoryList')).toContainText(titleHist2);
    await view(a, 'plan');
    await expect(a.locator('#view-plan')).toContainText(titleEvt1);
    await expect(a.locator('#view-plan')).toContainText(titleEvt2);

    // 2) Recarregamento ANTES de qualquer gravação remota (servidor ainda sem IDs na rev 1): IDs determinísticos permanecem idênticos.
    const { rows: remoteRev1 } = await observe(a, 'estudo_student_states', () => a.reload());
    await synced(a);
    check(remoteRev1.length === 1 && Number(remoteRev1[0].revision) === 1 && !remoteRev1[0].data.activeExam?.id,
      'Servidor não manteve payload legado bruto sem IDs na rev 1');
    const cacheAfterReload = await cacheFor(a, userCase.id);
    const idsAfterReload = extractIds(cacheAfterReload.data);
    check(cacheAfterReload.revision === 1 && equal(idsAfterReload, ids1),
      'IDs locais reparados não permaneceram estáveis após recarregamento: ' + JSON.stringify({ ids1, idsAfterReload }));

    // 3) Concorrência contra base legada ambígua (rev 1 -> rev 2 remota mantendo legado sem IDs):
    // edição independente local NÃO pode disparar mesclagem automática!
    const cloudPayloadRev2 = {
      ...legacyPayloadRev1,
      updatedAt: 1700000002000,
      studyEvents: [
        ...legacyPayloadRev1.studyEvents,
        { id: 'cloud-evt-' + tag, title: titleCloudEvt, date: todayKey, type: 'goal', completed: false, notes: '', createdAt: 1700000002000 }
      ]
    };
    const rev2Res = await seedStateViaRpc(authHeaders, cloudPayloadRev2, 1);
    const rev2Body = await rev2Res.json();
    const rev2Row = Array.isArray(rev2Body) ? rev2Body[0] : rev2Body;
    check(rev2Res.ok && rev2Row?.ok === true && Number(rev2Row.revision) === 2,
      'Falha ao avançar servidor legado para rev 2: ' + JSON.stringify(rev2Body));

    autoResolveCalls = 0;
    watchAutoResolve = true;
    await view(a, 'plan');
    await add(a, titleLocalEvt);
    await expect(a.locator('#syncConflictModal')).toBeVisible({ timeout: 20000 });
    await a.waitForTimeout(400);
    check(autoResolveCalls === 0, 'Base legada ambígua disparou mesclagem automática (resolve_estudo_sync_conflict_v2) indevidamente');
    await expect(a.locator('#btnKeepLocalVersion')).toBeEnabled();
    await expect(a.locator('#btnUseCloudVersion')).toBeEnabled();
    watchAutoResolve = false;

    // Escolha explícita (manter versão local com IDs reparados + edição local -> rev 3).
    await observe(a, 'rpc/resolve_estudo_sync_conflict_v2', () => a.locator('#btnKeepLocalVersion').click());
    await synced(a);
    const rev3 = await reload(a, userCase.id);
    check(rev3.revision === 3 &&
      rev3.data.activeExam?.id === ids1.active &&
      equal(rev3.data.activeExams.map(x => x.id), ids1.interrupted) &&
      equal(rev3.data.history.map(x => x.id), ids1.history) &&
      rev3.data.studyEvents.some(e => e.id === ids1.events[0] && e.title === titleEvt1) &&
      rev3.data.studyEvents.some(e => e.id === ids1.events[1] && e.title === titleEvt2) &&
      rev3.data.studyEvents.some(e => e.title === titleLocalEvt),
      'Resolução explícita não preservou integralmente os registros legados e seus IDs');

    // 4) Acesso real na UI às duas sessões interrompidas + estabilidade dos IDs após novo recarregamento.
    await view(a, 'solve');
    await a.locator('#btnSolveResume').click();
    await expect(a.locator('#view-exam')).toBeVisible();
    await expect(a.locator('#examHeaderTitle')).toHaveText(titleActive);
    await observe(a, 'rpc/save_estudo_state', () => a.locator('#btnInterruptExam').click());
    await synced(a);

    // Agora todas as 3 sessões (ativa interrompida + 2 interrompidas legadas) ficam acessíveis na lista.
    await expect(a.locator('#savedExamsCard')).toBeVisible();
    await expect(a.locator('[data-resume-saved-exam]')).toHaveCount(3);
    const btnInt1 = a.locator('[data-resume-saved-exam="' + ids1.interrupted[0] + '"]');
    const btnInt2 = a.locator('[data-resume-saved-exam="' + ids1.interrupted[1] + '"]');
    await expect(btnInt1).toBeEnabled();
    await expect(btnInt2).toBeEnabled();

    // Acessa primeira sessão interrompida legada, interrompe novamente e acessa a segunda.
    await observe(a, 'rpc/save_estudo_state', () => btnInt1.click());
    await expect(a.locator('#view-exam')).toBeVisible();
    await expect(a.locator('#examHeaderTitle')).toHaveText(titleInt1);
    await synced(a);
    await observe(a, 'rpc/save_estudo_state', () => a.locator('#btnInterruptExam').click());
    await synced(a);

    await observe(a, 'rpc/save_estudo_state', () => a.locator('[data-resume-saved-exam="' + ids1.interrupted[1] + '"]').click());
    await expect(a.locator('#view-exam')).toBeVisible();
    await expect(a.locator('#examHeaderTitle')).toHaveText(titleInt2);
    await a.locator('#btnPauseTimer').click();
    await synced(a);

    // Recarrega novamente e confirma estabilidade dos IDs e preservação total após retomadas.
    const finalA = await reload(a, userCase.id);
    check(finalA.data.activeExam?.id === ids1.interrupted[1] && finalA.data.activeExam.title === titleInt2,
      'Segunda sessão interrompida retomada não permaneceu ativa com o mesmo ID após reload');
    check(finalA.data.activeExams.length === 2 &&
      finalA.data.activeExams.some(x => x.id === ids1.active && x.title === titleActive) &&
      finalA.data.activeExams.some(x => x.id === ids1.interrupted[0] && x.title === titleInt1),
      'Sessões interrompidas restantes não preservaram títulos e IDs estáveis após reload');
    check(equal(finalA.data.history.map(x => x.id), ids1.history) &&
      finalA.data.studyEvents.some(e => e.id === ids1.events[0] && e.title === titleEvt1) &&
      finalA.data.studyEvents.some(e => e.id === ids1.events[1] && e.title === titleEvt2),
      'Histórico e eventos legados não mantiveram IDs estáveis após reload');
    console.log('R-08 complementar (legado sem ID) QA validado; revisão final', finalA.revision);
  } finally {
    await a.context().close();
  }
});

test('R-08 residual (IDs whitespace) e R-13 (rejeição real 22023 do PostgreSQL sem loop de retry + recuperação orientada)', async ({browser}) => {
  test.skip(!localQA, 'Homologação R-08 residual e R-13 (PostgreSQL real) reservada à stack descartável.');
  const userCase = await createDisposableUser();
  const tag = randomUUID().slice(0, 8);
  const titleActiveWs = 'QA-WS-ATIVA-' + tag;
  const titleIntWs1 = 'QA-WS-INT1-' + tag;
  const titleIntWs2 = 'QA-WS-INT2-' + tag;
  const titleIntCollision = 'QA-WS-COLL-' + tag;
  const titleIntValid = 'QA-WS-VALID-' + tag;
  const titleBigInt = 'QA-R13-BIG-' + tag;
  const titleKeepEvt = 'QA-R13-KEEP-' + tag;
  const todayKey = new Date().toISOString().slice(0, 10);

  const cfg = readFileSync(__dirname + '/../../public/config.js', 'utf8');
  const anonMatch = cfg.match(/"supabaseAnonKey"\s*:\s*"([^"]+)"/);
  const anonKey = process.env.QA_ANON_KEY || (anonMatch && anonMatch[1]) || '';
  check(anonKey, 'QA_ANON_KEY ausente');

  const tokRes = await fetch('http://127.0.0.1:54321/auth/v1/token?grant_type=password', {
    method: 'POST',
    headers: { apikey: anonKey, Authorization: 'Bearer ' + anonKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: userCase.email, password: userCase.password })
  });
  const tokBody = await tokRes.json();
  check(tokRes.ok && tokBody?.access_token, 'Falha ao obter token sintético para R-08/R-13');
  const authHeaders = {
    apikey: anonKey,
    Authorization: 'Bearer ' + tokBody.access_token,
    'Content-Type': 'application/json'
  };

  const makeQ = (suffix) => ({
    id: 'qa-r13-q-' + suffix,
    origin: 'Material QA R13',
    topico: 'Direito Administrativo',
    dificuldade: 'Intermediária',
    enunciado: 'Questão sintética ' + suffix,
    alternativas: { A: 'Opção A', B: 'Opção B', C: 'Opção C', D: 'Opção D', E: 'Opção E' },
    gabarito: 'A',
    pegadinha_fgv: '',
    comentario: 'Explicação sintética ' + suffix
  });
  const makeExam = (id, title, suffix, extra = {}) => ({
    id,
    title,
    mode: 'estudo',
    timerType: 'up',
    countdownSec: 3600,
    hideDifficulty: false,
    questions: [makeQ(suffix)],
    currentIndex: 0,
    answers: { 0: 'A' },
    confirmed: {},
    eliminated: {},
    flagged: {},
    certainty: {},
    notes: {},
    errorCauses: {},
    timePerQ: {},
    elapsedSec: 30,
    startedAt: '2026-12-20T10:00:00.000Z',
    finishedAt: null,
    ...extra
  });

  // Fase A (R-08 residual): semeia estado na rev 1 com IDs compostos apenas por espaços em branco + colisão de prefixo + ID válido.
  const wsSeed = {
    history: [makeExam('  ', 'QA-WS-HIST-' + tag, 'h1', { finishedAt: '2026-12-20T10:15:00.000Z' })],
    activeExam: makeExam('   ', titleActiveWs, 'act'),
    activeExams: [
      makeExam('   ', titleIntWs1, 'i1'),
      makeExam('\t\n ', titleIntWs2, 'i2'),
      makeExam('legacy_interrupted_0', titleIntCollision, 'i3'),
      makeExam('sim-valid-' + tag, titleIntValid, 'i4')
    ],
    studyEvents: [{ id: '   ', title: 'QA-WS-EVT-' + tag, date: todayKey, type: 'goal', completed: false, notes: '' }],
    theme: 'dark',
    uiThemeVersion: 2,
    updatedAt: 1700000001000,
    srs: {},
    srsConfig: { preset: 'default', batchLimit: 15, includeUncertain: true },
    bankStudy: { favorites: {}, review: {}, consulted: {}, errorArchive: {} }
  };
  const seedRes = await seedStateViaRpc(authHeaders, wsSeed, 0);
  const seedRow = (await seedRes.json())?.[0];
  check(seedRes.ok && seedRow?.ok === true && Number(seedRow.revision) === 1, 'Falha ao semear fixture R-08 whitespace');

  const a = await browser.newPage();
  const file = (value) => ({ name: 'qa-r13-backup.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(value)) });
  let saveCalls = 0;
  let watchSaves = false;
  a.on('request', (req) => {
    if (watchSaves && new URL(req.url()).pathname.endsWith(SAVE_RPC_PATH)) saveCalls++;
  });
  try {
    await login(a, userCase);
    const cacheWs = await cacheFor(a, userCase.id);
    check(cacheWs.revision === 1 && cacheWs.data.activeExams.length === 4,
      'IDs whitespace perderam sessões interrompidas na hidratação: ' + cacheWs.data.activeExams.length);
    const wsIds = [
      cacheWs.data.activeExam.id,
      ...cacheWs.data.activeExams.map((x) => x.id),
      ...cacheWs.data.history.map((x) => x.id),
      ...cacheWs.data.studyEvents.map((x) => x.id)
    ];
    check(wsIds.every((id) => typeof id === 'string' && id.trim().length > 0) && new Set(wsIds).size === wsIds.length,
      'IDs whitespace reparados colidiram ou ficaram vazios: ' + JSON.stringify(wsIds));
    check(cacheWs.data.activeExams.some((x) => x.id === 'legacy_interrupted_0' && x.title === titleIntCollision) &&
      cacheWs.data.activeExams.some((x) => x.id === 'sim-valid-' + tag && x.title === titleIntValid),
      'IDs válidos pré-existentes foram alterados indevidamente');
    await view(a, 'solve');
    await expect(a.locator('[data-resume-saved-exam]')).toHaveCount(4);

    // Recarregamento sem escrita mantém os mesmos IDs determinísticos
    await observe(a, 'estudo_student_states', () => a.reload());
    await synced(a);
    const cacheWsReload = await cacheFor(a, userCase.id);
    const wsIdsReload = [
      cacheWsReload.data.activeExam.id,
      ...cacheWsReload.data.activeExams.map((x) => x.id),
      ...cacheWsReload.data.history.map((x) => x.id),
      ...cacheWsReload.data.studyEvents.map((x) => x.id)
    ];
    check(equal(wsIdsReload, wsIds), 'IDs whitespace reparados não foram estáveis no reload');

    // Fase B (R-13): rejeição REAL pelo PostgreSQL (SQLSTATE 22023) de payload compacto pequeno (~420 KiB)
    // cuja representação jsonb::text no PostgreSQL ultrapassa 8 MiB (30.000 entradas numéricas 1e300 em timePerQ).
    const hugeTimePerQ = {};
    for (let i = 0; i < 30000; i++) hugeTimePerQ[String(i)] = 1e300;
    const r13Backup = {
      schemaVersion: 1,
      history: [],
      activeExam: null,
      activeExams: [makeExam('int-r13-big', titleBigInt, 'big', { timePerQ: hugeTimePerQ })],
      studyEvents: [{ id: 'evt-r13-keep', title: titleKeepEvt, date: todayKey, type: 'goal', completed: false, notes: '', createdAt: 1700000002000 }],
      theme: 'dark',
      uiThemeVersion: 2,
      updatedAt: 1700000002000,
      srs: {},
      srsConfig: { preset: 'default', batchLimit: 15, includeUncertain: true },
      bankStudy: { favorites: {}, review: {}, consulted: {}, errorArchive: {} }
    };

    await view(a, 'backup');
    saveCalls = 0;
    watchSaves = true;
    const pgRejectPromise = a.waitForResponse(
      (r) => new URL(r.url()).pathname === SAVE_RPC_PATH && r.request().method() === 'POST',
      { timeout: 40000 }
    );
    const chooser = a.waitForEvent('filechooser');
    await a.locator('#btnImportBackupReplace').click();
    await expect(a.locator('#confirmModal')).toBeVisible();
    await a.locator('#btnConfirmOk').click();
    await (await chooser).setFiles(file(r13Backup));

    const pgRejectRes = await pgRejectPromise;
    const pgRejectBody = await pgRejectRes.json().catch(() => null);
    check(pgRejectRes.status() === 400 && pgRejectBody?.code === '22023',
      'Esperava rejeição REAL do PostgreSQL (HTTP 400 / SQLSTATE 22023), obteve status=' + pgRejectRes.status() + ' body=' + JSON.stringify(pgRejectBody));

    // Valida UI orientada, preservação integral do cache/intenção e ausência de retentativas automáticas em loop!
    await expect(a.locator('#syncStatus')).toContainText(/Limite de 8 MiB no servidor/i, { timeout: 15000 });
    await expect(a.locator('#toast')).toContainText(/8 MiB/i);
    const cacheRejected = await cacheFor(a, userCase.id);
    check(cacheRejected?.pending === true &&
      cacheRejected?.manualSyncIntent === 'replace' &&
      cacheRejected?.data?.studyEvents?.some((e) => e.title === titleKeepEvt) &&
      cacheRejected?.data?.activeExams?.some((x) => x.id === 'int-r13-big'),
      'Dados locais ou intenção manual foram perdidos após rejeição 22023');

    // Dispara online, visibilitychange e pagehide -> ZERO novas tentativas automáticas para o mesmo snapshot!
    await a.evaluate(() => {
      window.dispatchEvent(new Event('online'));
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
    });
    await a.waitForTimeout(1500);
    check(saveCalls === 1, 'Rejeição permanente 22023 disparou retentativa automática indevida: saveCalls=' + saveCalls);
    await expect(a.locator('#syncStatus')).toContainText(/Limite de 8 MiB no servidor/i);
    watchSaves = false;

    // Recuperação orientada pelo estudante: remove a sessão interrompida excessiva na UI -> sync retoma e converge na rev 2!
    await view(a, 'solve');
    await expect(a.locator('[data-delete-saved-exam="int-r13-big"]')).toBeVisible();
    await a.locator('[data-delete-saved-exam="int-r13-big"]').click();
    await expect(a.locator('#confirmModal')).toBeVisible();
    await observe(a, 'rpc/save_estudo_state', () => a.locator('#btnConfirmOk').click());
    await synced(a);

    const recovered = await reload(a, userCase.id);
    check(recovered.revision === 2 &&
      recovered.data.activeExams.length === 0 &&
      recovered.data.studyEvents.some((e) => e.title === titleKeepEvt),
      'Recuperação após redução do volume de dados não convergiu na rev 2');
    console.log('R-08 residual (whitespace) + R-13 (rejeição real PostgreSQL 22023 sem retry infinito + recuperação) QA validados; revisão', recovered.revision);
  } finally {
    await a.context().close();
  }
});

test('R-13 conflito e fronteira HTTP 413: rejeição real 22023 (inclusive nuvem), HTTP 413 vs 502 incerto, exportação direta, reorganização controlada, reload, revisão concorrente e convergência', async ({browser}) => {
  test.skip(!localQA, 'Homologação R-13 em conflito e HTTP 413 reservada à stack descartável.');
  const userCase = await createDisposableUser();
  const tag = randomUUID().slice(0, 8);
  const markerInit = 'QA-R13C-INIT-' + tag;
  const marker413 = 'QA-R13C-413-' + tag;
  const markerCloudRev3 = 'QA-R13C-CLOUD3-' + tag;
  const markerCloudRev4 = 'QA-R13C-CLOUD4-' + tag;
  const markerLocalKeep = 'QA-R13C-LOCAL-' + tag;
  const titleBigInt = 'QA-R13C-BIG-' + tag;
  const todayKey = new Date().toISOString().slice(0, 10);

  const makeQ = (suffix) => ({
    id: 'qa-r13c-q-' + suffix,
    origin: 'Material QA R13C',
    topico: 'Psicologia Clínica',
    dificuldade: 'Intermediária',
    enunciado: 'Questão sintética conflito ' + suffix,
    alternativas: { A: 'Opção A', B: 'Opção B', C: 'Opção C', D: 'Opção D', E: 'Opção E' },
    gabarito: 'A',
    pegadinha_fgv: '',
    comentario: 'Comentário sintético ' + suffix
  });
  const hugeTimePerQ = {};
  for (let i = 0; i < 30000; i++) hugeTimePerQ[String(i)] = 1e300;
  const r13BigBackup = {
    schemaVersion: 1,
    history: [],
    activeExam: null,
    activeExams: [{
      id: 'int-r13-big',
      title: titleBigInt,
      mode: 'estudo',
      timerType: 'up',
      countdownSec: 3600,
      hideDifficulty: false,
      questions: [makeQ('big')],
      currentIndex: 0,
      answers: { 0: 'A' },
      confirmed: {},
      eliminated: {},
      flagged: {},
      certainty: {},
      notes: {},
      errorCauses: {},
      timePerQ: hugeTimePerQ,
      elapsedSec: 45,
      startedAt: '2026-12-20T10:00:00.000Z',
      finishedAt: null
    }],
    studyEvents: [{ id: 'evt-r13c-local', title: markerLocalKeep, date: todayKey, type: 'goal', completed: false, notes: '', createdAt: 1700000010000 }],
    theme: 'dark',
    uiThemeVersion: 2,
    updatedAt: 1700000010000,
    srs: {},
    srsConfig: { preset: 'default', batchLimit: 15, includeUncertain: true },
    bankStudy: { favorites: {}, review: {}, consulted: {}, errorArchive: {} }
  };
  const file = (value) => ({ name: 'qa-r13c-backup.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(value)) });

  const a = await browser.newPage();
  const b = await browser.newPage();
  let saveCalls = 0;
  let watchSaves = false;
  a.on('request', (req) => {
    if (watchSaves && new URL(req.url()).pathname.endsWith(SAVE_RPC_PATH)) saveCalls++;
  });

  try {
    await login(a, userCase);
    await login(b, userCase);

    // Base rev 1
    await view(a, 'plan');
    await observe(a, 'rpc/save_estudo_state', () => add(a, markerInit));
    await synced(a);
    check((await cacheFor(a, userCase.id)).revision === 1, 'Base rev 1 esperada');

    // Fase A1: HTTP 413 na fronteira real do SDK @supabase/supabase-js@2 (body texto simples sem JSON/code nem "payload too large")
    let intercept413Save = true;
    await a.route(SAVE_ROUTE_GLOB, async (route) => {
      if (intercept413Save && route.request().method() === 'POST') {
        intercept413Save = false;
        await route.fulfill({ status: 413, contentType: 'text/plain', body: 'Entity rejected by gateway' });
        return;
      }
      await route.continue();
    });
    saveCalls = 0;
    watchSaves = true;
    await add(a, marker413);
    await expect(a.locator('#syncStatus')).toContainText(/Limite de 8 MiB no servidor/i, { timeout: 15000 });
    await a.evaluate(() => {
      window.dispatchEvent(new Event('online'));
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
    });
    await a.waitForTimeout(1200);
    check(saveCalls === 1, 'HTTP 413 no SDK real disparou retentativa automática indevida: saveCalls=' + saveCalls);
    watchSaves = false;
    await a.unroute(SAVE_ROUTE_GLOB);

    // Retentativa manual explícita pelo clique em #syncStatus (sem rota 413) converge para rev 2
    await observe(a, 'rpc/save_estudo_state', () => a.locator('#syncStatus').click());
    await synced(a);
    check((await cacheFor(a, userCase.id)).revision === 2, 'Recuperação após HTTP 413 não convergiu na rev 2');

    // Fase A2: Tab A aplica backup com expansão numérica (1e300 x 30k -> PostgreSQL 22023);
    // Tab B avança concorrentemente para rev 3; Tab A recarrega e entra em conflito real com snapshot > 8 MiB.
    await view(a, 'backup');
    const pgRejectSavePromise = a.waitForResponse(
      (r) => new URL(r.url()).pathname === SAVE_RPC_PATH && r.request().method() === 'POST',
      { timeout: 40000 }
    );
    const chooser = a.waitForEvent('filechooser');
    await a.locator('#btnImportBackupReplace').click();
    await expect(a.locator('#confirmModal')).toBeVisible();
    await a.locator('#btnConfirmOk').click();
    await (await chooser).setFiles(file(r13BigBackup));
    const pgRejectSave = await pgRejectSavePromise;
    const pgRejectSaveBody = await pgRejectSave.json().catch(() => null);
    check(pgRejectSave.status() === 400 && pgRejectSaveBody?.code === '22023', 'Esperava 22023 no save inicial do backup gigante');
    await expect(a.locator('#syncStatus')).toContainText(/Limite de 8 MiB no servidor/i, { timeout: 15000 });

    // Tab B sincroniza rev 2 e avança para rev 3
    await reload(b, userCase.id);
    await view(b, 'plan');
    await observe(b, 'rpc/save_estudo_state', () => add(b, markerCloudRev3));
    await synced(b);
    check((await cacheFor(b, userCase.id)).revision === 3, 'Tab B não atingiu rev 3');

    // Tab A recarrega -> entra em conflito (local rev 2 vs remote rev 3, manualOnly=true, manualSyncIntent='replace')
    await a.reload();
    await expect(a.locator('#syncConflictModal')).toBeVisible({ timeout: 25000 });
    await expect(a.locator('#btnUseCloudVersion')).toBeEnabled();

    // Primeiro valida HTTP 413 na fronteira real do SDK durante resolve_estudo_sync_conflict_v2
    let intercept413Resolve = true;
    await a.route(RESOLVE_ROUTE_GLOB, async (route) => {
      if (intercept413Resolve && route.request().method() === 'POST') {
        intercept413Resolve = false;
        await route.fulfill({ status: 413, contentType: 'text/plain', body: 'Entity rejected by gateway' });
        return;
      }
      await route.continue();
    });
    await a.locator('#btnKeepLocalVersion').click();
    await expect(a.locator('#btnKeepLocalVersion')).toBeDisabled({ timeout: 15000 });
    await expect(a.locator('#btnUseCloudVersion')).toBeDisabled();
    await expect(a.locator('#btnReorganizeConflictData')).toBeVisible();
    await expect(a.locator('#btnExportConflictBackup')).toBeVisible();
    await expect(a.locator('#btnRetrySyncConflict')).toBeHidden();
    await a.unroute(RESOLVE_ROUTE_GLOB);

    // Recarrega para exercitar rejeição REAL do PostgreSQL (SQLSTATE 22023) ao escolher "Manter versão da nuvem"!
    await a.reload();
    await expect(a.locator('#syncConflictModal')).toBeVisible({ timeout: 25000 });
    await expect(a.locator('#btnUseCloudVersion')).toBeEnabled();
    const pgRejectCloudPromise = a.waitForResponse(
      (r) => new URL(r.url()).pathname === RESOLVE_RPC_PATH && r.request().method() === 'POST',
      { timeout: 40000 }
    );
    await a.locator('#btnUseCloudVersion').click();
    const pgRejectCloud = await pgRejectCloudPromise;
    const pgRejectCloudBody = await pgRejectCloud.json().catch(() => null);
    check(pgRejectCloud.status() === 400 && pgRejectCloudBody?.code === '22023',
      'Esperava rejeição REAL 22023 de p_local_data mesmo escolhendo cloud, obteve status=' + pgRejectCloud.status() + ' body=' + JSON.stringify(pgRejectCloudBody));

    // Modal deve bloquear ambas as escolhas, não prometer escolha da nuvem e expor exportação + reorganização
    await expect(a.locator('#btnKeepLocalVersion')).toBeDisabled({ timeout: 15000 });
    await expect(a.locator('#btnUseCloudVersion')).toBeDisabled();
    await expect(a.locator('#btnRetrySyncConflict')).toBeHidden();
    await expect(a.locator('#btnExportConflictBackup')).toBeVisible();
    await expect(a.locator('#btnReorganizeConflictData')).toBeVisible();
    await expect(a.locator('#btnReorganizeConflictData')).toBeEnabled();

    // Exportação direta pelo modal gera JSON válido com os dados locais preservados
    const [download] = await Promise.all([
      a.waitForEvent('download'),
      a.locator('#btnExportConflictBackup').click()
    ]);
    const downloadPath = await download.path();
    const exportedJson = JSON.parse(readFileSync(downloadPath, 'utf8'));
    check(exportedJson.studyEvents?.some((e) => e.title === markerLocalKeep) &&
      exportedJson.activeExams?.some((x) => x.id === 'int-r13-big'),
      'Backup exportado diretamente do modal de conflito não preservou o estado local');

    // Fase B: saída controlada para reorganizar dados sem perder o conflito nem a intenção
    await a.locator('#btnReorganizeConflictData').click();
    await expect(a.locator('#syncConflictModal')).toBeHidden();
    await expect(a.locator('#syncStatus')).toContainText(/Limite de 8 MiB em conflito/i);
    await expect(a.locator('[data-delete-saved-exam="int-r13-big"]')).toBeVisible();
    const cacheInReorg = await cacheFor(a, userCase.id);
    check(cacheInReorg?.pending === true &&
      cacheInReorg?.manualSyncIntent === 'replace' &&
      cacheInReorg?.syncConflict?.manualOnly === true &&
      cacheInReorg?.revision === 2,
      'Modo de reorganização não preservou conflito/intenção/revisão no cache');

    // Concorrência remota durante reorganização: Tab B avança nuvem para rev 4
    await view(b, 'plan');
    await observe(b, 'rpc/save_estudo_state', () => add(b, markerCloudRev4));
    await synced(b);
    check((await cacheFor(b, userCase.id)).revision === 4, 'Tab B não atingiu rev 4 concorrente');

    // Tab A exclui a sessão interrompida excessiva na UI -> ZERO save_estudo_state automático (conflito ativo)
    saveCalls = 0;
    watchSaves = true;
    await a.locator('[data-delete-saved-exam="int-r13-big"]').click();
    await expect(a.locator('#confirmModal')).toBeVisible();
    await a.locator('#btnConfirmOk').click();
    await expect(a.locator('[data-delete-saved-exam="int-r13-big"]')).toHaveCount(0);
    await a.waitForTimeout(800);
    check(saveCalls === 0, 'Redução durante conflito não pode disparar save_estudo_state automático: saveCalls=' + saveCalls);
    watchSaves = false;
    await expect(a.locator('#syncStatus')).toContainText(/Conflito — clique para retomar a escolha/i);

    // Retorno direto pelo clique em #syncStatus busca rev 4 concorrente e reabilita escolhas sem auto-merge
    await observe(a, 'estudo_student_states', () => a.locator('#syncStatus').click());
    await expect(a.locator('#syncConflictModal')).toBeVisible({ timeout: 20000 });
    await expect(a.locator('#btnKeepLocalVersion')).toBeEnabled();
    await expect(a.locator('#btnUseCloudVersion')).toBeEnabled();
    await expect(a.locator('#btnReorganizeConflictData')).toBeHidden();
    const cacheAfterDirectResume = await cacheFor(a, userCase.id);
    check(cacheAfterDirectResume?.syncConflict?.remoteRevision === 4 &&
      cacheAfterDirectResume?.manualSyncIntent === 'replace' &&
      cacheAfterDirectResume?.syncConflict?.manualOnly === true,
      'Clique em #syncStatus não atualizou remoteRevision=4 nem preservou manualSyncIntent/manualOnly');

    // Recarrega após reduzir -> nova consulta mantém rev 4 concorrente e escolhas habilitadas sem auto-merge
    await a.reload();
    await expect(a.locator('#syncConflictModal')).toBeVisible({ timeout: 25000 });
    await expect(a.locator('#btnKeepLocalVersion')).toBeEnabled();
    await expect(a.locator('#btnUseCloudVersion')).toBeEnabled();
    await expect(a.locator('#btnReorganizeConflictData')).toBeHidden();
    const cacheAfterReduceReload = await cacheFor(a, userCase.id);
    check(cacheAfterReduceReload?.syncConflict?.remoteRevision === 4 &&
      cacheAfterReduceReload?.manualSyncIntent === 'replace' &&
      cacheAfterReduceReload?.syncConflict?.manualOnly === true,
      'Reload após redução não atualizou remoteRevision=4 nem preservou manualSyncIntent/manualOnly');

    // Contraste obrigatório: HTTP 502 na resolução É INCERTO (não rejeição permanente)
    let intercept502Resolve = true;
    await a.route(RESOLVE_ROUTE_GLOB, async (route) => {
      if (intercept502Resolve && route.request().method() === 'POST') {
        intercept502Resolve = false;
        await route.fulfill({ status: 502, contentType: 'text/plain', body: 'Bad Gateway' });
        return;
      }
      await route.continue();
    });
    await a.locator('#btnKeepLocalVersion').click();
    await expect(a.locator('#btnKeepLocalVersion')).toBeDisabled({ timeout: 15000 });
    await expect(a.locator('#btnRetrySyncConflict')).toBeVisible();
    await expect(a.locator('#btnRetrySyncConflict')).toBeEnabled();
    await expect(a.locator('#btnReorganizeConflictData')).toBeHidden();
    await a.unroute(RESOLVE_ROUTE_GLOB);

    // Nova consulta via #btnRetrySyncConflict reabilita escolhas contra rev 4
    await observe(a, 'estudo_student_states', () => a.locator('#btnRetrySyncConflict').click());
    await expect(a.locator('#btnKeepLocalVersion')).toBeEnabled({ timeout: 15000 });
    await expect(a.locator('#btnUseCloudVersion')).toBeEnabled();

    // Escolha explícita final -> resolve_estudo_sync_conflict_v2 converge na rev 5 preservando histórico de versões!
    const resolvedRes = await observe(a, 'rpc/resolve_estudo_sync_conflict_v2', () => a.locator('#btnKeepLocalVersion').click());
    check(resolvedRes.rows[0]?.ok === true && Number(resolvedRes.rows[0]?.revision) === 5,
      'Resolução após redução não convergiu na rev 5: ' + JSON.stringify(resolvedRes.rows));
    await synced(a);

    const finalA = await reload(a, userCase.id);
    const finalB = await reload(b, userCase.id);
    check(finalA.revision === 5 && finalB.revision === 5 &&
      !finalA.pending && !finalA.manualSyncIntent &&
      finalA.data.activeExams.length === 0 &&
      finalA.data.studyEvents.some((e) => e.title === markerLocalKeep) &&
      finalB.data.studyEvents.some((e) => e.title === markerLocalKeep),
      'Convergência final na rev 5 falhou entre A e B');

    // Confirma que ambas as versões originais (cloud rev 4 e device rev 2) foram preservadas no Histórico de versões
    await view(a, 'backup');
    await a.locator('#btnRefreshVersionHistory').click();
    await expect(a.locator('#savedVersionList [data-restore-version]').first()).toBeVisible({ timeout: 15000 });
    const versionCount = await a.locator('#savedVersionList [data-restore-version]').count();
    check(versionCount >= 2, 'Histórico de versões deveria preservar cloud e device, count=' + versionCount);
    console.log('R-13 conflito + HTTP 413 vs 502 + exportação + reorganização + rev concorrente 4 -> 5 QA validados; versões preservadas:', versionCount);
  } finally {
    try {
      await a.context().close();
    } finally {
      await b.context().close();
    }
  }
});

if (s2Active) {
  test('S2c: contrato integral de geração (restore_v2 stale, falha fechada de snapshot, cache pré-S2, enforcement 42501 e P7/P9)', async ({ browser }) => {
    test.skip(!localQA, 'Cenário S2c reservado à stack descartável.');
    const userCase = await createDisposableUser();
    const cfg = readFileSync(__dirname + '/../../public/config.js', 'utf8');
    const anonKey = process.env.QA_ANON_KEY || cfg.match(/"supabaseAnonKey"\s*:\s*"([^"]+)"/)?.[1] || '';
    const loginRes = await fetch('http://127.0.0.1:54321/auth/v1/token?grant_type=password', {
      method: 'POST',
      headers: { apikey: anonKey, Authorization: 'Bearer ' + anonKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: userCase.email, password: userCase.password })
    });
    const loginBody = await loginRes.json();
    check(loginRes.ok && loginBody.access_token, 'Falha ao autenticar conta sintética S2c');
    const authHeaders = {
      apikey: anonKey,
      Authorization: 'Bearer ' + loginBody.access_token,
      'Content-Type': 'application/json',
      Prefer: 'return=representation'
    };

    const p9Question = {
      enunciado: 'Questão S2c P7/P9',
      banca: 'FGV',
      topico: 'Psicologia Clínica',
      dificuldade: 'Difícil',
      gabarito: 'A',
      alternativas: { A: 'Correta', B: 'B', C: 'C', D: 'D', E: 'E' }
    };
    const p9ActiveExam = {
      id: 's2c-mix-' + randomUUID(),
      title: 'Sessão Mista S2c P7/P9',
      mode: 'prova',
      timerType: 'up',
      countdownSec: 3600,
      questions: [p9Question],
      currentIndex: 0,
      answers: { 0: 'A' },
      confirmed: { 0: true },
      eliminated: {},
      flagged: {},
      certainty: { 0: 'Certeza' },
      notes: { 0: 'Nota P9 S2c preservada' },
      errorCauses: {},
      timePerQ: { 0: 18 },
      elapsedSec: 18,
      startedAt: '2026-12-29T12:00:00.000Z',
      finishedAt: null,
      modeTransitions: [{ from: 'estudo', to: 'prova', at: '2026-12-29T12:00:18.000Z', elapsedSec: 18, questionIndex: 0 }]
    };
    const initialState = {
      schemaVersion: 1,
      history: [],
      activeExam: p9ActiveExam,
      activeExams: [],
      theme: 'dark',
      uiThemeVersion: 2,
      updatedAt: 1700001000000,
      srs: {},
      srsConfig: { preset: 'default', batchLimit: 15, includeUncertain: true },
      studyEvents: [{ id: 'ev-s2c-1', title: 'QA-S2C-BASE', date: '2026-12-29', type: 'goal', completed: false, notes: '' }],
      bankStudy: { favorites: {}, review: {}, consulted: {}, errorArchive: {} }
    };
    const seedRes = await seedStateViaRpc(authHeaders, initialState, 0);
    const seedRow = (await seedRes.json())?.[0];
    check(seedRes.ok && seedRow?.ok === true && Number(seedRow.revision) === 1, 'Falha ao semear conta S2c');
    const serverGen = seedRow.recovery_generation;
    check(typeof serverGen === 'string' && serverGen.length > 0, 'recovery_generation ausente no seed S2c');

    // Cria um par de snapshots real via resolve_estudo_sync_conflict_v3 (rev 1 -> rev 2)
    const snapRes = await fetch('http://127.0.0.1:54321/rest/v1/rpc/resolve_estudo_sync_conflict_v3', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        p_choice: 'device',
        p_local_data: { ...initialState, updatedAt: 1700001005000 },
        p_final_data: null,
        p_expected_remote_revision: 1,
        p_local_revision: 1,
        p_expected_recovery_generation: serverGen
      })
    });
    const snapRow = (await snapRes.json())?.[0];
    check(snapRes.ok && snapRow?.ok === true && Number(snapRow.revision) === 2, 'Falha ao criar snapshot S2c rev 2');

    const ctx = await browser.newContext();
    const a = await ctx.newPage();
    try {
      await login(a, userCase);
      const c1 = await cacheFor(a, userCase.id);
      check(c1.revision === 2 && c1.recoveryGeneration === serverGen &&
        c1.data.activeExam?.questions?.[0]?.banca === 'FGV' &&
        c1.data.activeExam?.modeTransitions?.length === 1 &&
        c1.data.activeExam?.notes?.[0] === 'Nota P9 S2c preservada',
        'Hidratação S2c inicial perdeu geração ou metadados P7/P9');

      // Fase A: restore_estudo_state_version_v2 recebe stale de geração (G_OTHER != serverGen) -> abre conflito manual preservando P7/P9
      await view(a, 'backup');
      await expect(a.locator('#savedVersionList [data-restore-version]').first()).toBeVisible({ timeout: 15000 });
      const fakeNewGen = randomUUID();
      let restoreReqArgs = null;
      await a.route(RESTORE_ROUTE_GLOB, async (route) => {
        restoreReqArgs = route.request().postDataJSON();
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify([{
            ok: false,
            stale: true,
            revision: 2,
            state_data: { ...initialState, activeExam: null, studyEvents: [{ id: 'ev-other-gen', title: 'OUTRA-GEN', date: '2026-12-29', type: 'goal', completed: false, notes: '' }] },
            recovery_generation: fakeNewGen
          }])
        });
      });
      await a.locator('#savedVersionList [data-restore-version]').first().click();
      await a.locator('#btnConfirmOk').click();
      await expect(a.locator('#syncConflictModal')).toBeVisible({ timeout: 20000 });
      await a.unroute(RESTORE_ROUTE_GLOB);
      check(restoreReqArgs?.p_expected_recovery_generation === serverGen,
        'restore_estudo_state_version_v2 não enviou recovery_generation esperado');
      const afterRestoreStale = await cacheFor(a, userCase.id);
      check(afterRestoreStale.syncConflict?.manualOnly === true &&
        afterRestoreStale.syncConflict?.remoteRecoveryGeneration === fakeNewGen &&
        afterRestoreStale.data.activeExam?.questions?.[0]?.banca === 'FGV' &&
        afterRestoreStale.data.activeExam?.modeTransitions?.length === 1,
        'Stale por geração em restore_v2 não preservou conflito manual ou dados P7/P9');

      // 1º clique envia fakeNewGen -> PostgreSQL real devolve stale com serverGen real e atualiza o modal; 2º clique converge rev 2 -> 3
      const { rows: staleResolveRows } = await observe(a, 'rpc/resolve_estudo_sync_conflict_v2', () => a.locator('#btnKeepLocalVersion').click());
      check(staleResolveRows?.[0]?.stale === true && staleResolveRows?.[0]?.recovery_generation === serverGen,
        'resolve_estudo_sync_conflict_v3 deveria rejeitar fakeNewGen e devolver serverGen real');
      await expect(a.locator('#btnKeepLocalVersion')).toBeEnabled({ timeout: 15000 });
      await observe(a, 'rpc/resolve_estudo_sync_conflict_v2', () => a.locator('#btnKeepLocalVersion').click());
      await synced(a);

      // Fase B: resposta inválida (has_state:true, data:null, rev 99 > rev 3 na mesma geração serverGen) -> falha fechada sem sobrescrever cache limpo P7/P9 e ZERO fallback GET estudo_student_states!
      let legacyFallbackCalls = 0;
      const trackLegacy = (req) => {
        if (new URL(req.url()).pathname === '/rest/v1/estudo_student_states') legacyFallbackCalls++;
      };
      a.on('request', trackLegacy);
      await a.route(STATE_ROUTE_GLOB, async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify([{ has_state: true, data: null, revision: 99, updated_at: '2026-12-29T12:00:00.000Z', recovery_generation: serverGen }])
        });
      });
      await a.reload();
      await expect(a.locator('.app-shell')).toBeVisible({ timeout: 45000 });
      await expect(a.locator('#syncStatus')).toContainText(/Offline/i, { timeout: 20000 });
      check(legacyFallbackCalls === 0, 'Resposta incoerente de get_estudo_state_snapshot fez fallback indevido para estudo_student_states!');
      const afterFailClosed = await cacheFor(a, userCase.id);
      check(afterFailClosed.revision === 3 &&
        afterFailClosed.data.activeExam?.questions?.[0]?.banca === 'FGV' &&
        afterFailClosed.data.activeExam?.notes?.[0] === 'Nota P9 S2c preservada',
        'Falha fechada sob data:null rev 99 sobrescreveu ou perdeu dados P7/P9');
      await a.unroute(STATE_ROUTE_GLOB);
      a.off('request', trackLegacy);
      await a.evaluate(() => window.dispatchEvent(new Event('online')));
      await synced(a);

      // Fase C: cache legado pré-S2 (sem recoveryGeneration nem syncedDigest) divergente na rev 1 < rev 3 -> exige escolha manual, sem sobrescrita
      const markerPreS2 = 'QA-S2C-PRES2-' + randomUUID().slice(0, 8);
      await a.evaluate(({ uid, payload, marker }) => {
        const legacyData = JSON.parse(JSON.stringify(payload));
        legacyData.studyEvents.push({ id: 'ev-pres2-1', title: marker, date: '2026-12-29', type: 'goal', completed: false, notes: '' });
        localStorage.setItem('estudo_student_cache_v1:' + uid, JSON.stringify({
          __estudoCache: true,
          revision: 1,
          pending: false,
          data: legacyData
        }));
      }, { uid: userCase.id, payload: initialState, marker: markerPreS2 });

      await a.reload();
      await expect(a.locator('#syncConflictModal')).toBeVisible({ timeout: 30000 });
      const cachePreS2 = await cacheFor(a, userCase.id);
      check(cachePreS2.syncConflict?.manualOnly === true &&
        cachePreS2.data.studyEvents.some((e) => e.title === markerPreS2) &&
        cachePreS2.data.activeExam?.questions?.[0]?.banca === 'FGV',
        'Cache pré-S2 divergente não abriu conflito manual preservando dados P7/P9');
      await observe(a, 'rpc/resolve_estudo_sync_conflict_v2', () => a.locator('#btnKeepLocalVersion').click());
      await synced(a);
      const afterAdopt = await reload(a, userCase.id);
      check(afterAdopt.revision === 4 && afterAdopt.recoveryGeneration === serverGen &&
        afterAdopt.data.studyEvents.some((e) => e.title === markerPreS2) &&
        afterAdopt.data.activeExam?.questions?.[0]?.banca === 'FGV' &&
        afterAdopt.data.activeExam?.modeTransitions?.length === 1 &&
        afterAdopt.data.activeExam?.notes?.[0] === 'Nota P9 S2c preservada' &&
        afterAdopt.data.activeExam?.confirmed?.[0] === true,
        'Adoção de cache pré-S2 não preservou todos os metadados P7/P9 na rev 4');

      // Fase D: rejeição 42501 de RPC legada bloqueada orienta recarregar e preserva pendência
      const markerEnf = 'QA-S2C-ENF-' + randomUUID().slice(0, 8);
      await a.route(SAVE_ROUTE_GLOB, async (route) => {
        await route.fulfill({
          status: 403,
          contentType: 'application/json',
          body: JSON.stringify({ code: '42501', message: 'permission denied for function save_estudo_state' })
        });
      });
      await view(a, 'plan');
      await add(a, markerEnf);
      await expect(a.locator('#syncStatus')).toContainText(/Atualize a página/i, { timeout: 20000 });
      const cacheEnf = await cacheFor(a, userCase.id);
      check(cacheEnf.pending === true && cacheEnf.data.studyEvents.some((e) => e.title === markerEnf),
        'Rejeição 42501 em enforcement não preservou edição pendente no cache');
      await a.unroute(SAVE_ROUTE_GLOB);
      await a.reload();
      await synced(a);
      const afterEnfReload = await reload(a, userCase.id);
      check(afterEnfReload.revision === 5 && afterEnfReload.data.studyEvents.some((e) => e.title === markerEnf),
        'Recarregamento pós-enforcement não recuperou pendência com segurança');
      console.log('S2c E2E validado: restore_v2 stale, falha fechada de snapshot, cache pré-S2, enforcement 42501 e P7/P9 íntegros na rev 5.');
    } finally {
      await ctx.close();
    }
  });
}

test('A-19: conta recém-criada sem histórico preserva e sincroniza alterações offline de tema e SRS ao reconectar', async ({ browser }) => {
  test.skip(!localQA, 'Cenário A-19 reservado à stack descartável com conta sintética isolada.');
  const userCase = await createDisposableUser();
  const ctxA = await browser.newContext();
  const a = await ctxA.newPage();
  const cspViolations = [];
  await a.addInitScript(() => {
    window.__e2eCspViolations = [];
    document.addEventListener('securitypolicyviolation', (ev) => {
      window.__e2eCspViolations.push(ev.violatedDirective + ':' + ev.blockedURI);
    });
  });
  try {
    // 1) Primeiro login online: conta zerada na revisão 0 (sem histórico)
    await login(a, userCase);
    const rev0 = await cacheFor(a, userCase.id);
    check(rev0 && rev0.revision === 0 && !rev0.pending, 'Conta nova deveria iniciar limpa na rev 0');
    await expect(a.locator('html')).toHaveAttribute('data-theme', 'dark');

    // 2) Recarregamento limpo ainda na rev 0: não deve gerar falso conflito nem push desnecessário
    await a.reload();
    await expect(a.locator('.app-shell')).toBeVisible({ timeout: 30000 });
    await expect(a.locator('#syncConflictModal')).toBeHidden();
    const afterCleanReload = await cacheFor(a, userCase.id);
    check(afterCleanReload && afterCleanReload.revision === 0 && !afterCleanReload.pending,
      'Recarregamento limpo de conta nova não deveria alterar rev 0 ou marcar pendência');

    // 3) Offline: altera tema (dark -> light) e preset SRS (default -> intensive) sem criar nenhum histórico
    const abortSaveOffline = (route) => route.abort('internetdisconnected');
    await ctxA.route(SAVE_ROUTE_GLOB, abortSaveOffline);
    await a.route(SAVE_ROUTE_GLOB, abortSaveOffline);
    await ctxA.setOffline(true);
    await expect.poll(() => a.evaluate(() => navigator.onLine)).toBe(false);
    await a.locator('#btnTheme').click();
    await expect(a.locator('html')).toHaveAttribute('data-theme', 'light');
    await view(a, 'errors');
    await a.locator('#srsPreset').selectOption('intensive');
    await expect.poll(async () => {
      const c = await cacheFor(a, userCase.id);
      return Boolean(c && c.revision === 0 && c.pending === true &&
        c.data?.theme === 'light' && c.data?.srsConfig?.preset === 'intensive');
    }).toBe(true);
    // Aguarda a tentativa debounced (550ms) falhar ainda offline antes de encerrar a aba
    await expect(a.locator('#syncStatus')).toContainText(/Falha ao sincronizar|Offline/i, { timeout: 10000 });

    // 4) Encerra a página ainda sob bloqueio offline (pagehide conclui sem rede), restaura rede e reabre o app
    await a.goto('about:blank');
    await a.close();
    await ctxA.unroute(SAVE_ROUTE_GLOB, abortSaveOffline);
    await ctxA.setOffline(false);
    const a2 = await ctxA.newPage();
    await a2.addInitScript(() => {
      window.__e2eCspViolations = [];
      document.addEventListener('securitypolicyviolation', (ev) => {
        window.__e2eCspViolations.push(ev.violatedDirective + ':' + ev.blockedURI);
      });
    });
    await a2.goto(baseUrl + '/', { waitUntil: 'domcontentloaded' });
    await synced(a2);
    await expect(a2.locator('#syncConflictModal')).toBeHidden();
    await expect(a2.locator('html')).toHaveAttribute('data-theme', 'light');
    const rev1 = await cacheFor(a2, userCase.id);
    check(rev1 && rev1.revision === 1 && !rev1.pending &&
      rev1.data?.theme === 'light' && rev1.data?.srsConfig?.preset === 'intensive',
      'Preferências offline não foram promovidas para rev 1: ' + JSON.stringify({
        rev: rev1?.revision, pending: rev1?.pending,
        theme: rev1?.data?.theme, preset: rev1?.data?.srsConfig?.preset
      }));

    const v = await a2.evaluate(() => window.__e2eCspViolations || []);
    cspViolations.push(...v);
    check(cspViolations.length === 0, 'Violações CSP inesperadas no fluxo A-19: ' + cspViolations.join(', '));

    // 5) Segundo dispositivo limpo confirma persistência remota real no PostgreSQL
    const ctxB = await browser.newContext();
    const b = await ctxB.newPage();
    try {
      await login(b, userCase);
      await expect(b.locator('html')).toHaveAttribute('data-theme', 'light');
      const cacheB = await cacheFor(b, userCase.id);
      check(cacheB && cacheB.revision === 1 &&
        cacheB.data?.theme === 'light' && cacheB.data?.srsConfig?.preset === 'intensive',
        'Segundo dispositivo não recebeu tema/SRS persistidos da conta nova');
      console.log('A-19 E2E validado (rev 0 -> 1, tema light + SRS intensive preservados offline e replicados em 2º contexto, 0 violações CSP).');
    } finally {
      await ctxB.close();
    }
  } finally {
    await ctxA.close();
  }
});





