// R-04 e R-09: isolamento de identidade/geração Auth em operações assíncronas,
// preservação de debounce em expiração/logout/troca de conta, e distinção entre
// confirmação remota e falha de persistência local (localStorage).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const html = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');
const syncCore = require('../public/sync-core.js');

const slice = (a, b) => {
  const s = html.indexOf(a);
  const e = html.indexOf(b, s);
  assert.ok(s >= 0 && e > s, `Fatia não encontrada: ${a} -> ${b}`);
  return html.slice(s, e);
};

const deferred = () => {
  let resolve, reject;
  const promise = new Promise((a, b) => { resolve = a; reject = b; });
  return { promise, resolve, reject };
};

const tick = () => new Promise((r) => setImmediate(r));

const makeState = (events = [], updatedAt = 100) => ({
  schemaVersion: 1,
  history: [],
  activeExam: null,
  activeExams: [],
  theme: 'dark',
  uiThemeVersion: 2,
  updatedAt,
  srs: {},
  srsConfig: { preset: 'default', batchLimit: 15, includeUncertain: true },
  studyEvents: events,
  bankStudy: { favorites: {}, review: {}, consulted: {}, errorArchive: {} },
  bank: []
});

function setup({
  userId = 'user-a',
  writeOk = true,
  cloudReady = true,
  stateRevision = 4,
  includeAuth = false,
  includeCloudLoad = false
} = {}) {
  const elements = new Map();
  const makeEl = (id) => {
    const classes = new Set();
    const el = {
      id,
      textContent: '',
      innerHTML: '',
      disabled: false,
      style: {},
      click() {},
      classList: {
        add(n) { classes.add(n); },
        remove(n) { classes.delete(n); },
        toggle(n, f) { const on = f === undefined ? !classes.has(n) : Boolean(f); if (on) classes.add(n); else classes.delete(n); },
        contains(n) { return classes.has(n); }
      }
    };
    elements.set(id, el);
    return el;
  };
  const $ = (id) => elements.get(id) || makeEl(id);

  const storage = new Map();
  const timers = [];
  let nextTimerId = 1;
  const clearedTimers = new Set();
  const rpcCalls = [];
  const getCalls = [];
  const signOutCalls = [];
  const confirmCalls = [];
  const log = {
    pills: [], toasts: [], conflicts: [], bases: [], retries: 0,
    authGates: [], removedKeys: [], applies: []
  };
  let quota = !writeOk;

  const STORAGE_KEY = 'estudo_student_cache_v1';
  const c = {
    STORAGE_KEY,
    HAS_SUPABASE_SYNC: true,
    MAX_STUDENT_STATE_BYTES: 8 * 1024 * 1024,
    WARN_STUDENT_STATE_BYTES: 6 * 1024 * 1024,
    SRS_PRESETS: { default: [], intensive: [], longterm: [] },
    syncCore,
    activeUser: userId ? { id: userId, email: userId + '@example.test' } : null,
    userStorageKey: userId ? STORAGE_KEY + ':' + userId : null,
    hydratedUserId: userId || null,
    authMode: 'login',
    authGeneration: 1,
    authPendingCount: 0,
    authQueue: Promise.resolve(),
    isAdmin: false,
    adminStatusConfirmed: false,
    stateRevision,
    cloudReady,
    cloudStale: false,
    cloudSyncFailed: false,
    hasPendingCloudSync: false,
    pendingSyncConflict: null,
    restoreOperation: null,
    conflictResolutionOperation: null,
    confirmedMergeBase: null,
    saveInFlight: false,
    saveInFlightPromise: null,
    saveQueued: false,
    quotaWarned: false,
    oversizedStateWarned: false,
    stateSizeWarningShown: false,
    localDebounceTimer: null,
    saveDebounceTimer: null,
    retryTimer: null,
    cloudLoadRetryTimer: null,
    versionHistoryRequest: 0,
    currentResultId: null,
    navigator: { onLine: true },
    db: makeState([{ id: 'base', title: 'Base' }], 100),
    $,
    document: {
      querySelector: () => $('shell'),
      querySelectorAll: () => []
    },
    setTimeout: (fn, ms) => {
      const id = nextTimerId++;
      timers.push({ id, fn, ms });
      return id;
    },
    clearTimeout: (id) => { if (id) clearedTimers.add(id); },
    localStorage: {
      getItem: (k) => storage.get(k) ?? null,
      setItem: (k, v) => { if (quota) throw new Error('QuotaExceededError'); storage.set(k, v); },
      removeItem: (k) => { log.removedKeys.push(k); storage.delete(k); }
    },
    serializeStudentState: (src) => {
      const s = src || c.db;
      return {
        schemaVersion: 1, history: s.history || [], activeExam: s.activeExam || null,
        activeExams: s.activeExams || [], theme: s.theme || 'dark', uiThemeVersion: 2,
        updatedAt: s.updatedAt || 0, srs: s.srs || {}, srsConfig: s.srsConfig || { preset: 'default' },
        studyEvents: s.studyEvents || [], bankStudy: s.bankStudy || {}
      };
    },
    buildLoadedStudentDb: (d) => ({ ...makeState([], 0), ...(d || {}) }),
    hasStudentData: (v) => Boolean(v && Array.isArray(v.studyEvents) && v.studyEvents.length),
    applyLoadedDb: (s) => { log.applies.push(JSON.parse(JSON.stringify(s))); c.db = { ...c.db, ...JSON.parse(JSON.stringify(s)) }; },
    rememberConfirmedMergeBase: (data, rev) => { log.bases.push({ data: JSON.parse(JSON.stringify(data)), rev }); },
    registerSyncConflict: (...args) => { log.conflicts.push(args); c.cloudStale = true; c.hasPendingCloudSync = true; c.pendingSyncConflict = { remoteRevision: args[1], localRevision: args[3], canResolve: args[4], manualOnly: Boolean(args[5]) }; },
    setSyncPill: (st, txt) => { log.pills.push({ st, txt }); },
    showToast: (msg) => { log.toasts.push(msg); },
    updateBankBadge: () => {},
    applyTheme: () => {},
    refreshCurrentView: () => {},
    showView: () => {},
    stopTimer: () => {},
    setAuthMode: () => {},
    setAuthFeedback: (msg) => { log.authFeedback = msg; },
    scheduleCloudLoadRetry: () => { log.retries++; },
    showSyncConflictModal: () => {},
    showConfirmModal: (title, desc) => {
      const d = deferred();
      confirmCalls.push({ title, desc, ...d });
      return d.promise;
    },
    loadLibrary: async () => [],
    loadAdminStatus: async () => false,
    console: { warn: () => {}, error: () => {} },
    supabaseClient: {
      rpc: (name, args) => {
        const d = deferred();
        rpcCalls.push({ name, args: JSON.parse(JSON.stringify(args)), ...d });
        return d.promise;
      },
      from: () => ({
        select: () => ({
          eq: () => ({
            maybeSingle: () => {
              const d = deferred();
              getCalls.push(d);
              return d.promise;
            }
          })
        })
      }),
      auth: {
        signOut: () => {
          const d = deferred();
          signOutCalls.push(d);
          return d.promise;
        }
      }
    }
  };

  if (!includeCloudLoad) {
    c.loadFromCloud = async () => true;
  }

  vm.createContext(c);
  let code =
    slice('    function readUserCache(', '    async function loadDb(') +
    (includeCloudLoad ? slice('    async function loadFromCloud(', '    // Grava apenas os dados pessoais.') : '') +
    slice('    // Grava apenas os dados pessoais.', "    window.addEventListener('beforeunload'");
  if (includeAuth) {
    code +=
      slice('    function resetStudentStateInMemory(', '    async function initializeAuthentication(') +
      slice('    function handleAuthSession(', '    async function submitAuthForm(') +
      slice('    async function signOutUser(', '    async function loadLibrary(');
  }
  vm.runInContext(code, c);

  if (includeAuth) {
    const origGate = c.showAuthGate;
    c.showAuthGate = (msg = '') => { log.authGates.push(msg); return origGate(msg); };
  }

  return {
    c, $, storage, timers, clearedTimers, rpcCalls, getCalls, signOutCalls, confirmCalls, log,
    setQuota: (v) => { quota = v; },
    readKey: (uid) => {
      const raw = storage.get(STORAGE_KEY + ':' + uid);
      return raw ? JSON.parse(raw) : null;
    },
    fireActiveTimers: () => {
      const pending = timers.splice(0, timers.length);
      for (const t of pending) {
        if (!clearedTimers.has(t.id)) t.fn();
      }
    }
  };
}

test('R-04: expiração de sessão (SIGNED_OUT) durante debounce de 300ms grava alteração pendente no cache da conta sem perdê-la', async () => {
  const t = setup({ includeAuth: true });
  // Estado inicial confirmado no cache da conta A
  assert.equal(t.c.writeLocalNow(), true);
  assert.equal(t.readKey('user-a').data.studyEvents.length, 1);

  // Edição pendente apenas no debounce (300ms ainda não disparou -> localStorage segue desatualizado)
  t.c.db.studyEvents.push({ id: 'debounced-edit', title: 'No debounce' });
  t.c.persistDb(false);
  assert.equal(t.readKey('user-a').data.studyEvents.length, 1, 'debounce ainda não gravou no cache');

  // Sessão expira antes dos 300ms
  t.c.authGeneration = 2;
  await t.c.processAuthSession(null, 'SIGNED_OUT', 2);

  const saved = t.readKey('user-a');
  assert.ok(saved, 'cache da conta A com pendência não pode ser apagado na expiração');
  assert.equal(saved.pending, true);
  assert.ok(saved.data.studyEvents.some((e) => e.id === 'debounced-edit'), 'edição no debounce deve ser gravada antes de limpar memória');
  assert.match(t.log.authGates.at(-1) || '', /mantidas|preservad/i);
});

test('R-04: troca da conta A para conta B durante debounce preserva edição de A e impede contaminação da conta B', async () => {
  const t = setup({ includeAuth: true });
  assert.equal(t.c.writeLocalNow(), true);

  // Conta A edita no debounce
  t.c.db.studyEvents.push({ id: 'only-account-a', title: 'Só A' });
  t.c.persistDb(false);

  // Troca para Conta B antes dos timers de debounce dispararem
  t.c.authGeneration = 2;
  await t.c.processAuthSession({ user: { id: 'user-b', email: 'b@example.test' } }, 'SIGNED_IN', 2);

  // Mesmo se algum callback antigo disparasse agora, não pode contaminar a conta B
  t.fireActiveTimers();

  const cacheA = t.readKey('user-a');
  assert.ok(cacheA, 'cache pendente da conta A deve ser preservado');
  assert.equal(cacheA.pending, true);
  assert.ok(cacheA.data.studyEvents.some((e) => e.id === 'only-account-a'));
  assert.equal(t.c.activeUser.id, 'user-b');
  assert.equal(t.c.db.studyEvents.some((e) => e.id === 'only-account-a'), false, 'dados da conta A não podem vazar para conta B');
});

test('R-04: resposta tardia de pushStudentState (sucesso, stale ou erro) após troca de conta ou mudança de authGeneration é descartada sem quebrar lock da conta atual', async () => {
  // 1) Troca de conta A -> B enquanto save_estudo_state de A está em voo, e B inicia seu próprio save
  const t1 = setup();
  const pA = t1.c.pushStudentState();
  await tick();
  assert.equal(t1.rpcCalls.length, 1);

  // Simula troca de conta para B e B inicia seu próprio pushStudentState
  t1.c.activeUser = { id: 'user-b' };
  t1.c.userStorageKey = t1.c.STORAGE_KEY + ':user-b';
  t1.c.authGeneration = 2;
  t1.c.stateRevision = 10;
  t1.c.db = makeState([{ id: 'only-b' }], 500);
  t1.c.hasPendingCloudSync = true;
  const pB = t1.c.pushStudentState();
  await tick();
  assert.equal(t1.rpcCalls.length, 2, 'conta B não deve reutilizar fila da conta A');

  // Resposta tardia de A resolve -> não pode tocar estado de B nem zerar saveInFlight de B!
  t1.rpcCalls[0].resolve({ data: [{ ok: true, stale: false, revision: 5 }], error: null });
  await pA;
  assert.equal(t1.c.stateRevision, 10);
  assert.equal(t1.c.saveInFlight, true, 'finally da conta A não pode zerar saveInFlight da conta B');
  assert.equal(t1.readKey('user-b'), null);

  // Agora B conclui normalmente
  t1.rpcCalls[1].resolve({ data: [{ ok: true, stale: false, revision: 11 }], error: null });
  await pB;
  assert.equal(t1.c.stateRevision, 11);
  assert.equal(t1.c.saveInFlight, false);

  // 2) Mesma conta, nova authGeneration -> resposta tardia (ok:true, stale e erro) da geração antiga é descartada
  const t2 = setup({ stateRevision: 4 });
  const pOldOk = t2.c.pushStudentState();
  await tick();
  t2.c.authGeneration = 2;
  t2.c.stateRevision = 9;
  t2.c.hasPendingCloudSync = true;
  t2.rpcCalls[0].resolve({ data: [{ ok: true, stale: false, revision: 5 }], error: null });
  await pOldOk;
  assert.equal(t2.c.stateRevision, 9, 'resposta de authGeneration antiga não pode sobrescrever stateRevision');
  assert.equal(t2.c.hasPendingCloudSync, true);

  const t3 = setup({ stateRevision: 4 });
  const pOldErr = t3.c.pushStudentState();
  await tick();
  t3.c.authGeneration = 2;
  t3.c.cloudSyncFailed = false;
  t3.rpcCalls[0].reject(new Error('old network failure'));
  await pOldErr;
  assert.equal(t3.c.cloudSyncFailed, false, 'erro de authGeneration antiga não pode contaminar nova geração');
  assert.equal(t3.timers.length, 0, 'erro de geração antiga não pode agendar retryTimer');
});

test('R-04: expiração de autenticação (401/JWT) durante pushStudentState preserva cache local, sinaliza sessão expirada e não entra em loop de retry', async () => {
  const t = setup();
  t.c.db.studyEvents.push({ id: 'unsynced-401', title: 'Antes de expirar' });
  const p = t.c.pushStudentState();
  await tick();

  t.rpcCalls[0].resolve({ data: null, error: { message: 'JWT expired', status: 401 } });
  await p;

  assert.equal(t.c.hasPendingCloudSync, true);
  assert.equal(t.c.cloudSyncFailed, true);
  assert.ok(t.readKey('user-a')?.data.studyEvents.some((e) => e.id === 'unsynced-401'));
  assert.match(t.log.pills.at(-1)?.txt || '', /sessão expirada/i);
  assert.equal(t.timers.length, 0, 'erro de autenticação expirada não deve agendar retry automático a cada 20s');
});

test('R-04: TOKEN_REFRESHED da mesma conta durante hidratação não incrementa authGeneration nem descarta progresso local', async () => {
  const t = setup({ includeAuth: true });
  t.c.hydratedUserId = null;
  t.c.authPendingCount = 1;
  t.c.authGeneration = 5;
  t.c.hasPendingCloudSync = true;
  t.c.stateRevision = 7;

  const ok = await t.c.handleAuthSession({ user: { id: 'user-a', email: 'refreshed@example.test' } }, 'TOKEN_REFRESHED');
  assert.equal(ok, true);
  assert.equal(t.c.authGeneration, 5, 'TOKEN_REFRESHED da mesma conta não pode invalidar geração em curso');
  assert.equal(t.c.hasPendingCloudSync, true);
  assert.equal(t.c.stateRevision, 7);
  assert.equal(t.c.activeUser.email, 'refreshed@example.test');
});

test('R-04: signOutUser protege contra reentrância, troca de conta durante confirmação e edição ocorrida durante auth.signOut', async () => {
  // 1) Reentrância + flush durante debounce -> apenas 1 auth.signOut e sincroniza antes de sair
  const t1 = setup({ includeAuth: true });
  t1.c.db.studyEvents.push({ id: 'before-logout' });
  t1.c.persistDb(false);
  const out1 = t1.c.signOutUser();
  const out2 = t1.c.signOutUser();
  await tick();
  assert.equal(t1.rpcCalls.length, 1, 'flushPendingPersistence deve enviar pendência do debounce antes de sair');
  t1.rpcCalls[0].resolve({ data: [{ ok: true, stale: false, revision: 5 }], error: null });
  await tick(); await tick();
  assert.equal(t1.signOutCalls.length, 1, 'duplo clique em signOutUser não pode chamar auth.signOut duas vezes');
  t1.signOutCalls[0].resolve({ error: null });
  await Promise.all([out1, out2]);
  assert.equal(t1.readKey('user-a'), null, 'cache limpo após sincronização confirmada e logout');

  // 2) Edição nova ocorrida DURANTE auth.signOut (sem confirmação prévia de descarte) -> NÃO apaga cache!
  const t2 = setup({ includeAuth: true });
  assert.equal(t2.c.writeLocalNow(), true);
  const outDuring = t2.c.signOutUser();
  await tick(); await tick();
  assert.equal(t2.signOutCalls.length, 1);
  t2.c.db.studyEvents.push({ id: 'edited-during-signout' });
  t2.c.db.updatedAt += 10;
  t2.c.hasPendingCloudSync = true;
  t2.signOutCalls[0].resolve({ error: null });
  await outDuring;

  const preserved = t2.readKey('user-a');
  assert.ok(preserved, 'edição ocorrida durante auth.signOut não pode ser apagada silenciosamente');
  assert.ok(preserved.data.studyEvents.some((e) => e.id === 'edited-during-signout'));
  assert.match(t2.log.authGates.at(-1) || '', /mantidas|não sincronizadas/i);

  // 3) Troca de conta durante showConfirmModal -> signOutUser aborta sem deslogar a nova conta
  const t3 = setup({ includeAuth: true, cloudReady: false });
  t3.c.hasPendingCloudSync = true;
  t3.c.loadFromCloud = async () => false;
  const outSwitch = t3.c.signOutUser();
  await tick(); await tick();
  assert.equal(t3.confirmCalls.length, 1);
  t3.c.activeUser = { id: 'user-b' };
  t3.c.userStorageKey = t3.c.STORAGE_KEY + ':user-b';
  t3.c.authGeneration = 2;
  t3.confirmCalls[0].resolve(true);
  await outSwitch;
  assert.equal(t3.signOutCalls.length, 0, 'signOutUser da conta A não pode deslogar a conta B');

  // 4) onAuthStateChange('SIGNED_OUT') dispara durante auth.signOut (como no SDK real do Supabase):
  // não pode confundir o reset de memória de showAuthGate com uma edição concorrente!
  const t4 = setup({ includeAuth: true });
  assert.equal(t4.c.writeLocalNow(), true);
  const outWithEvent = t4.c.signOutUser();
  await tick(); await tick();
  assert.equal(t4.signOutCalls.length, 1);
  // Simula callback SIGNED_OUT processado antes de auth.signOut() resolver
  await t4.c.handleAuthSession(null, 'SIGNED_OUT');
  t4.signOutCalls[0].resolve({ error: null });
  await outWithEvent;
  assert.equal(t4.readKey('user-a'), null, 'cache sincronizado deve estar limpo após logout');
  assert.equal(t4.log.authGates.at(-1), 'Você saiu da sua conta.');

  // 5) Descarte confirmado pelo usuário + onAuthStateChange('SIGNED_OUT') durante auth.signOut -> remove cache conforme confirmado
  const t5 = setup({ includeAuth: true, cloudReady: false });
  t5.c.hasPendingCloudSync = true;
  assert.equal(t5.c.writeLocalNow(), true);
  t5.c.loadFromCloud = async () => false;
  const outConfirmed = t5.c.signOutUser();
  await tick(); await tick();
  t5.confirmCalls[0].resolve(true);
  await tick(); await tick();
  assert.equal(t5.signOutCalls.length, 1);
  await t5.c.handleAuthSession(null, 'SIGNED_OUT');
  t5.signOutCalls[0].resolve({ error: null });
  await outConfirmed;
  assert.equal(t5.readKey('user-a'), null, 'cache deve ser removido quando usuário confirmou explicitamente o descarte');
  assert.match(t5.log.authGates.at(-1) || '', /removidos deste navegador/i);
});

test('R-09: falha de quota no localStorage APÓS confirmação remota (ACK pós-RPC) não exibe Sincronizado e preserva cache anterior', async () => {
  const t = setup({ writeOk: true, stateRevision: 4 });
  assert.equal(t.c.writeLocalNow(), true);
  const oldCache = t.readKey('user-a');

  t.c.db.studyEvents.push({ id: 'saved-remote-only', title: 'Salvo na nuvem' });
  t.c.db.updatedAt += 5;
  const p = t.c.pushStudentState();
  await tick();
  assert.equal(t.rpcCalls.length, 1);

  // Quota falha no writeLocalNow() pós-ACK!
  t.setQuota(true);
  t.rpcCalls[0].resolve({ data: [{ ok: true, stale: false, revision: 5 }], error: null });
  await p;

  assert.equal(t.c.stateRevision, 5, 'revisão remota confirmada deve avançar');
  assert.equal(t.c.hasPendingCloudSync, false, 'nuvem já confirmou a gravação');
  const lastPill = t.log.pills.at(-1);
  assert.equal(lastPill?.st, 'error');
  assert.notEqual(lastPill?.txt, 'Sincronizado', 'não pode exibir Sincronizado quando o cache local falhou pós-ACK');
  assert.match(lastPill?.txt || '', /nuvem.*cache/i);
  assert.match(t.log.toasts.at(-1) || '', /nuvem.*cache/i);
  assert.deepEqual(t.readKey('user-a'), oldCache, 'não deve apagar cache indiscriminadamente');
});

test('R-09: falha de quota no localStorage durante falha de rede ou persistDb offline informa falha no cache local', async () => {
  // 1) pushStudentState catch + quota
  const t1 = setup({ writeOk: false });
  const p1 = t1.c.pushStudentState();
  await tick();
  t1.rpcCalls[0].reject(new TypeError('Failed to fetch'));
  await p1;
  assert.match(t1.log.pills.at(-1)?.txt || '', /cache/i);

  // 2) persistDb offline + quota
  const t2 = setup({ writeOk: false, cloudReady: false });
  t2.c.navigator.onLine = false;
  t2.c.persistDb(true);
  assert.match(t2.log.pills.at(-1)?.txt || '', /cache/i);
});

test('R-09: alterações locais durante pushStudentState (mesmo sem alterar updatedAt) mantêm pendência e disparam nova gravação', async () => {
  const t = setup({ stateRevision: 4 });
  t.c.db.studyEvents.push({ id: 'first-edit' });
  t.c.db.updatedAt = 200;

  const p = t.c.pushStudentState();
  await tick();
  assert.equal(t.rpcCalls.length, 1);
  assert.equal(t.rpcCalls[0].args.p_expected_revision, 4);

  // Mutação em memória durante a RPC sem incrementar updatedAt nem setar saveQueued
  t.c.db.studyEvents.push({ id: 'concurrent-edit-same-ts' });

  // ACK da 1ª RPC -> NÃO pode marcar Sincronizado; deve drenar a 2ª alteração!
  t.rpcCalls[0].resolve({ data: [{ ok: true, stale: false, revision: 5 }], error: null });
  await tick(); await tick();

  assert.equal(t.rpcCalls.length, 2, 'edição feita durante RPC deve disparar segunda gravação');
  assert.equal(t.rpcCalls[1].args.p_expected_revision, 5);
  assert.ok(t.rpcCalls[1].args.p_data.studyEvents.some((e) => e.id === 'concurrent-edit-same-ts'));
  assert.equal(t.log.pills.some((x) => x.txt === 'Sincronizado'), false, 'não pode exibir Sincronizado antes de gravar edição concorrente');

  t.rpcCalls[1].resolve({ data: [{ ok: true, stale: false, revision: 6 }], error: null });
  await p;
  assert.equal(t.c.stateRevision, 6);
  assert.equal(t.c.hasPendingCloudSync, false);
  assert.equal(t.log.pills.at(-1)?.txt, 'Sincronizado');
});

test('R-09: loadFromCloudOnce com falha de quota ao gravar cache após leitura remota não exibe Sincronizado sem ressalva', async () => {
  const t = setup({ writeOk: false, includeCloudLoad: true, cloudReady: false });
  const p = t.c.loadFromCloud();
  await tick();
  t.getCalls[0].resolve({ data: { data: makeState([{ id: 'remote-1' }], 300), revision: 7, updated_at: '2026-12-27T11:00:00Z' }, error: null });
  assert.equal(await p, true);
  assert.equal(t.c.stateRevision, 7);
  assert.notEqual(t.log.pills.at(-1)?.txt, 'Sincronizado');
  assert.match(t.log.pills.at(-1)?.txt || '', /cache/i);
});

test('R-04: writeLocalNow recusa gravar quando userStorageKey não corresponde ao activeUser.id', () => {
  const t = setup();
  t.c.userStorageKey = t.c.STORAGE_KEY + ':user-b'; // chave de outra conta!
  assert.equal(t.c.writeLocalNow(), false, 'não pode gravar dados de user-a na chave de user-b');
  assert.equal(t.readKey('user-b'), null);
});

test('R-04: troca de identidade isola imediatamente A mesmo com RPC pendente', async () => {
  const t = setup({ includeAuth: true });
  t.c.db.studyEvents.push({id:'unsent-a'});
  const oldSave = t.c.pushStudentState();
  await tick();
  assert.equal(t.rpcCalls.length,1);
  t.c.db.studyEvents.push({id:'during-save-a'});
  t.c.persistDb(false);
  const transition = t.c.handleAuthSession({user:{id:'user-b'}},'SIGNED_IN');
  assert.equal(t.c.activeUser,null,'a fronteira deve ser síncrona');
  assert.equal(t.c.cloudReady,false);
  t.c.persistDb(true);
  await tick();
  assert.equal(t.rpcCalls.length,1,'nenhum segundo envio de A após a notificação');
  assert.ok(t.readKey('user-a').data.studyEvents.some(e=>e.id==='during-save-a'));
  assert.equal(await transition,true);
  assert.equal(t.c.activeUser.id,'user-b');
  assert.equal(t.c.db.studyEvents.length,0);
  t.rpcCalls[0].resolve({data:[{ok:true,stale:false,revision:5}],error:null});
  await oldSave;
  assert.equal(t.c.stateRevision,0);
});

test('R-04: edição durante confirmação ou RPC de logout invalida descarte anterior', async () => {
  for (const duringRpc of [false,true]) {
    const t = setup({includeAuth:true,cloudReady:false});
    t.c.hasPendingCloudSync=true;
    t.c.loadFromCloud=async()=>false;
    const out=t.c.signOutUser();
    await tick();
    assert.equal(t.confirmCalls.length,1);
    if (duringRpc) {
      t.confirmCalls[0].resolve(true);
      await tick();
      assert.equal(t.signOutCalls.length,1);
    }
    t.c.db.studyEvents.push({id:'new-edit'});
    t.c.persistDb(false);
    if (duringRpc) {
      await t.c.handleAuthSession(null,'SIGNED_OUT');
      t.signOutCalls[0].resolve({error:null});
      await out;
      assert.ok(t.readKey('user-a').data.studyEvents.some(e=>e.id==='new-edit'));
    } else {
      t.confirmCalls[0].resolve(true);
      await out;
      assert.equal(t.signOutCalls.length,0);
      assert.equal(t.c.activeUser.id,'user-a');
    }
  }
});

test('R-04: logout antigo não encerra nova sessão da mesma identidade', async () => {
  const t=setup({includeAuth:true});
  const out=t.c.signOutUser();
  await tick();
  assert.equal(t.signOutCalls.length,1);
  await t.c.handleAuthSession(null,'SIGNED_OUT');
  await t.c.handleAuthSession({user:{id:'user-a'}},'SIGNED_IN');
  t.c.db.studyEvents.push({id:'new-generation'});
  t.c.persistDb(false);
  t.signOutCalls[0].resolve({error:null});
  await out;
  assert.equal(t.c.activeUser.id,'user-a');
  assert.ok(t.c.db.studyEvents.some(e=>e.id==='new-generation'));
});

test('R-09: quota na troca preserva snapshot volátil somente para a identidade original', async () => {
  const t=setup({includeAuth:true});
  t.c.writeLocalNow();
  t.setQuota(true);
  t.c.db.studyEvents.push({id:'quota-edit-a'});
  t.c.persistDb(false);
  await t.c.handleAuthSession({user:{id:'user-b'}},'SIGNED_IN');
  assert.equal(t.c.readUserCache(),null);
  assert.equal(t.readKey('user-a').data.studyEvents.some(e=>e.id==='quota-edit-a'),false);
  await t.c.handleAuthSession({user:{id:'user-a'}},'SIGNED_IN');
  assert.ok(t.c.readUserCache().data.studyEvents.some(e=>e.id==='quota-edit-a'));
  assert.equal(t.c.readUserCache().pending,true);
});

// === Revisão independente de a3b5107: reprodução dos defeitos D1–D6 antes da correção ===

test('R-04 (D1): RPC iniciada por A com obtenção assíncrona de token no SDK não pode enviar payload de A com JWT de B', async () => {
  const makeJwt = (sub) => {
    const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
    return `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub, role: 'authenticated' })}.sig`;
  };
  const t = setup({ includeAuth: true });
  const tokenGate = deferred();
  const networkCalls = [];
  let activeSdkToken = makeJwt('user-a');
  let capturedGlobalFetch = null;

  const baseFetch = async (url, init) => {
    networkCalls.push({ url: String(url), init });
    return { ok: true, status: 200, json: async () => [{ ok: true, stale: false, revision: 5 }] };
  };

  t.c.AbortController = AbortController;
  t.c.Headers = Headers;
  t.c.atob = (s) => Buffer.from(s, 'base64').toString('binary');
  t.c.fetch = baseFetch;
  t.c.SUPABASE_CONFIG = { supabaseUrl: 'http://127.0.0.1:54321', supabaseAnonKey: 'anon-qa-key' };
  t.c.window = {
    supabase: {
      createClient: (_url, _key, opts = {}) => {
        capturedGlobalFetch = opts?.global?.fetch || null;
        const effectiveFetch = capturedGlobalFetch || baseFetch;
        return {
          auth: {
            onAuthStateChange: () => {},
            getSession: async () => ({ data: { session: { user: { id: 'user-a', email: 'a@example.test' }, access_token: activeSdkToken } }, error: null })
          },
          rpc: (name, args) => {
            let signal = null;
            const builder = {
              abortSignal(s) { signal = s; return builder; },
              then(resolve, reject) {
                return (async () => {
                  // Simula fetchWithAuth do @supabase/supabase-js@2 aguardando _getAccessToken() assíncrono
                  await tokenGate.promise;
                  const headers = new Headers({
                    apikey: 'anon-qa-key',
                    Authorization: 'Bearer ' + activeSdkToken,
                    'Content-Type': 'application/json'
                  });
                  try {
                    const res = await effectiveFetch(new URL('http://127.0.0.1:54321/rest/v1/rpc/' + name), {
                      method: 'POST', headers, body: JSON.stringify(args), signal
                    });
                    const data = await res.json();
                    return { data, error: null };
                  } catch (err) {
                    return { data: null, error: err };
                  }
                })().then(resolve, reject);
              }
            };
            return builder;
          }
        };
      }
    }
  };
  vm.runInContext(slice('    async function initializeAuthentication(', '    function handleAuthSession('), t.c);

  // Inicializa cliente via initializeAuthentication (capturando global.fetch se configurado)
  t.c.activeUser = null; t.c.hydratedUserId = null; t.c.userStorageKey = null;
  await t.c.initializeAuthentication();
  t.c.cloudReady = true; t.c.stateRevision = 4; t.c.hydratedUserId = 'user-a';
  t.c.db = makeState([{ id: 'secret-a', title: 'Privado de A' }], 200);

  // Conta A dispara save_estudo_state enquanto _getAccessToken() está pendente
  const pushA = t.c.pushStudentState();
  await tick();

  // Sessão muda para Conta B no SDK ANTES de _getAccessToken() resolver!
  activeSdkToken = makeJwt('user-b');
  await t.c.handleAuthSession({ user: { id: 'user-b', email: 'b@example.test' }, access_token: activeSdkToken }, 'SIGNED_IN');
  assert.equal(t.c.activeUser.id, 'user-b');

  // Agora o _getAccessToken() atrasado da chamada de A resolve com o JWT de B!
  tokenGate.resolve();
  await pushA;

  assert.equal(networkCalls.length, 0, 'payload da conta A jamais pode chegar à rede com o JWT da conta B');
});

test('R-09 (D2): recuperação após erro 401/JWT retoma gravação pendente automaticamente ao receber TOKEN_REFRESHED da mesma conta', async () => {
  const t = setup({ includeAuth: true, stateRevision: 4 });
  t.c.db.studyEvents.push({ id: 'after-401-recovery' });
  const p1 = t.c.pushStudentState();
  await tick();
  assert.equal(t.rpcCalls.length, 1);

  t.rpcCalls[0].resolve({ data: null, error: { message: 'JWT expired', status: 401 } });
  await p1;
  assert.equal(t.c.hasPendingCloudSync, true);
  assert.equal(t.c.cloudSyncFailed, true);
  assert.equal(t.timers.length, 0, 'erro 401 não deve agendar loop de 20s');

  const genBefore = t.c.authGeneration;
  await t.c.handleAuthSession({ user: { id: 'user-a', email: 'a@example.test' } }, 'TOKEN_REFRESHED');
  await tick(); await tick();
  assert.equal(t.c.authGeneration, genBefore, 'TOKEN_REFRESHED não pode invalidar geração');
  assert.equal(t.rpcCalls.length, 2, 'TOKEN_REFRESHED após 401 deve retomar envio pendente');

  t.rpcCalls[1].resolve({ data: [{ ok: true, stale: false, revision: 5 }], error: null });
  await tick(); await tick();
  assert.equal(t.c.stateRevision, 5);
  assert.equal(t.c.hasPendingCloudSync, false);
  assert.equal(t.log.pills.at(-1)?.txt, 'Sincronizado');
});

test('R-04 (D3): signOut pendente da geração anterior não trava logout nem limpa discardIntent de nova sessão', async () => {
  const t = setup({ includeAuth: true });
  const oldOut = t.c.signOutUser();
  await tick();
  assert.equal(t.signOutCalls.length, 1);

  // Sessão antiga encerra e nova sessão da mesma conta entra antes de oldOut resolver
  await t.c.handleAuthSession(null, 'SIGNED_OUT');
  await t.c.handleAuthSession({ user: { id: 'user-a', email: 'a@example.test' } }, 'SIGNED_IN');
  assert.equal(t.c.activeUser.id, 'user-a');

  // Novo logout na nova sessão não pode ficar travado por signOutUser.inFlight da geração antiga
  const newOut = t.c.signOutUser();
  await tick();
  assert.equal(t.signOutCalls.length, 2, 'logout da nova sessão não pode ficar bloqueado por signOut tardio antigo');

  // Retorno tardio do signOut antigo não pode limpar estado/intent do novo logout
  t.signOutCalls[0].resolve({ error: null });
  await oldOut;
  assert.equal(t.c.activeUser?.id, 'user-a', 'logout antigo não pode derrubar nova sessão');

  t.signOutCalls[1].resolve({ error: null });
  await newOut;
  assert.equal(t.c.activeUser, null);
});

test('R-09 (D4): fallback volátil não afirma preservação em disco offline, não suja volatileCaches pós-ACK e alerta na troca A->B sob quota', async () => {
  // D4a: reabertura offline usando cache volátil não pode afirmar preservação no dispositivo
  const t1 = setup({ includeAuth: true, includeCloudLoad: true });
  assert.equal(t1.c.writeLocalNow(), true);
  t1.setQuota(true);
  t1.c.db.studyEvents.push({ id: 'volatile-only-a' });
  t1.c.persistDb(false);
  const switchB = t1.c.handleAuthSession({ user: { id: 'user-b', email: 'b@example.test' } }, 'SIGNED_IN');
  await tick(); await tick();
  t1.getCalls[0].resolve({ data: { data: makeState([], 10), revision: 1, updated_at: '2026-12-27T10:00:00Z' }, error: null });
  await switchB;
  // D4c: troca A->B sob quota deve alertar via toast (porque #authGate é ocultado ao carregar B)
  assert.ok(t1.log.toasts.some((m) => /conta anterior.*cache|apenas nesta aba/i.test(m)), 'troca A->B sob falha de quota deve emitir aviso visível ao usuário');

  // Agora volta para A com falha de rede no GET (reabertura offline com snapshot apenas volátil)
  const backA = t1.c.handleAuthSession({ user: { id: 'user-a', email: 'a@example.test' } }, 'SIGNED_IN');
  await tick(); await tick();
  t1.getCalls.at(-1).reject(new TypeError('Failed to fetch'));
  await backA;
  assert.equal(t1.c.loadFromCloud.lastOfflineOutcome, 'cache_write_failed', 'snapshot apenas volátil não pode reportar preserved em disco');
  assert.doesNotMatch(t1.log.pills.at(-1)?.txt || '', /cache deste dispositivo/i);
  assert.doesNotMatch(t1.log.toasts.at(-1) || '', /dados locais deste dispositivo foram preservados/i);

  // D4b: após ACK remoto confirmado (pending: false) sob quota, não manter entrada volátil pendente
  const t2 = setup({ writeOk: true, stateRevision: 4 });
  t2.c.db.studyEvents.push({ id: 'confirmed-under-quota' });
  const p = t2.c.pushStudentState();
  await tick();
  t2.setQuota(true);
  t2.rpcCalls[0].resolve({ data: [{ ok: true, stale: false, revision: 5 }], error: null });
  await p;
  assert.equal(t2.c.hasPendingCloudSync, false);
  assert.equal(t2.c.writeLocalNow.volatileCaches?.has(t2.c.userStorageKey) || false, false,
    'estado já confirmado na nuvem não deve manter entrada em volatileCaches');
});

test('R-04 (D5): encerramento ou troca de conta durante hidratação inicial não apaga cache pendente/conflitante no disco', async () => {
  const t = setup({ includeAuth: true, includeCloudLoad: true, userId: null });
  // Pré-popula localStorage da conta B com alterações offline pendentes e conflito manual
  const pendingCacheB = {
    __estudoCache: true,
    revision: 3,
    pending: true,
    restorePending: true,
    data: makeState([{ id: 'offline-b-precious', title: 'Progresso offline B' }], 999),
    syncConflict: { remoteData: {}, remoteRevision: 4, manualOnly: true, detectedAt: '2026-12-27T10:00:00Z' },
    savedAt: '2026-12-27T10:00:00Z'
  };
  t.storage.set(t.c.STORAGE_KEY + ':user-b', JSON.stringify(pendingCacheB));

  // Inicia login na conta B -> loadFromCloud de B entra em voo (hydratedUserId ainda é null!)
  const loginB = t.c.handleAuthSession({ user: { id: 'user-b', email: 'b@example.test' } }, 'SIGNED_IN');
  await tick(); await tick();
  assert.equal(t.c.activeUser?.id, 'user-b');
  assert.equal(t.c.hydratedUserId, null);
  assert.equal(t.getCalls.length, 1);

  // Antes de loadFromCloud de B responder, a sessão expira (SIGNED_OUT)!
  const signOutB = t.c.handleAuthSession(null, 'SIGNED_OUT');
  t.getCalls[0].resolve({ data: null, error: null });
  await loginB;
  await signOutB;

  const after = t.readKey('user-b');
  assert.ok(after, 'SIGNED_OUT durante hidratação não pode apagar cache pendente de B no localStorage');
  assert.equal(after.pending, true);
  assert.equal(after.restorePending, true);
  assert.ok(after.data.studyEvents.some((e) => e.id === 'offline-b-precious'), 'dados offline de B não podem ser sobrescritos nem apagados');
});

test('R-04 (D6): mutação administrativa (deleteEditedBankQuestion) e cronômetro validam identidade/geração contra troca de conta', async () => {
  // 1) deleteEditedBankQuestion após troca de conta durante showConfirmModal não pode deletar na biblioteca
  const t = setup({ includeAuth: true });
  let deleteCalls = 0;
  t.c.isAdmin = true;
  t.c.editingBankQuestionId = 'q-1';
  t.c.db.bank = [{ bankId: 'q-1', enunciado: 'Q1' }];
  t.c.closeEditQuestion = () => {};
  t.c.renderBankView = () => {};
  t.c.renderAdminView = () => {};
  t.c.supabaseClient.from = () => ({
    delete: () => ({
      eq: async () => { deleteCalls++; return { error: null }; }
    })
  });
  vm.runInContext(slice('    async function deleteEditedBankQuestion(', '    // ==================== EXAM ENGINE ===================='), t.c);

  const delP = t.c.deleteEditedBankQuestion();
  await tick();
  assert.equal(t.confirmCalls.length, 1);
  // Conta troca durante modal de confirmação (nova conta não-admin)
  t.c.activeUser = { id: 'user-b' };
  t.c.authGeneration = 2;
  t.c.isAdmin = false;
  t.confirmCalls[0].resolve(true);
  await delP;
  assert.equal(deleteCalls, 0, 'exclusão administrativa confirmada pela conta A não pode executar após troca de sessão');

  // 2) startTimer congela sob conflictResolutionOperation e para se authGeneration mudar
  let tickFn = null, cleared = 0, now = 1000;
  t.c.activeUser = { id: 'user-a' };
  t.c.authGeneration = 5;
  t.c.Date = { now: () => now };
  t.c.timerPaused = false; t.c.timerInterval = null; t.c.lastTickTs = 0;
  t.c.tickPersistCounter = 0; t.c.timerCloudPersistCounter = 0;
  t.c.updateTimerDisplay = () => {}; t.c.finishExam = () => {};
  t.c.setInterval = (fn) => { tickFn = fn; return 9; };
  t.c.clearInterval = () => { cleared++; };
  vm.runInContext(slice('    function startTimer(', '    function updateTimerDisplay('), t.c);
  t.c.db.activeExam = { id: 'ex-1', mode: 'estudo', elapsedSec: 12, currentIndex: 0, timePerQ: { 0: 12 } };
  t.c.startTimer();
  t.c.conflictResolutionOperation = { phase: 'rpc' };
  now += 20000; tickFn();
  assert.equal(t.c.db.activeExam.elapsedSec, 12, 'cronômetro deve congelar durante conflictResolutionOperation');
  t.c.conflictResolutionOperation = null;
  t.c.authGeneration = 6;
  now += 20000; tickFn();
  assert.equal(t.c.db.activeExam.elapsedSec, 12, 'cronômetro de geração anterior não pode mutar nova geração');
  assert.ok(cleared >= 1);
});

test('R-04: fluxo PASSWORD_RECOVERY preserva alterações locais pendentes no cache e reidrata sem perda após USER_UPDATED', async () => {
  const t = setup({ includeAuth: true, includeCloudLoad: true, stateRevision: 4 });
  assert.equal(t.c.writeLocalNow(), true);
  t.c.setAuthMode = (m) => { t.c.authMode = m; };

  // Estudante faz alteração local pendente antes de abrir link de recuperação de senha
  t.c.db.studyEvents.push({ id: 'before-recovery', title: 'Pendente antes da recuperação' });
  t.c.persistDb(false);

  // Evento PASSWORD_RECOVERY chega para a mesma conta
  const rec = t.c.handleAuthSession({ user: { id: 'user-a', email: 'a@example.test' } }, 'PASSWORD_RECOVERY');
  assert.equal(await rec, true);
  assert.equal(t.c.authMode, 'recovery');
  const cachedDuringRecovery = t.readKey('user-a');
  assert.ok(cachedDuringRecovery?.pending, 'cache pendente deve ser gravado ao entrar em PASSWORD_RECOVERY');
  assert.ok(cachedDuringRecovery.data.studyEvents.some((e) => e.id === 'before-recovery'));

  // Após redefinir senha, USER_UPDATED reidrata a conta e sincroniza a alteração preservada
  const upd = t.c.handleAuthSession({ user: { id: 'user-a', email: 'a@example.test' } }, 'USER_UPDATED');
  await tick(); await tick();
  assert.equal(t.getCalls.length, 1);
  t.getCalls[0].resolve({ data: { data: makeState([{ id: 'base', title: 'Base' }], 100), revision: 4, updated_at: '2026-12-27T12:00:00Z' }, error: null });
  await tick(); await tick();
  assert.equal(t.rpcCalls.length, 1, 'alteração preservada antes do PASSWORD_RECOVERY deve ser enviada após USER_UPDATED');
  assert.ok(t.rpcCalls[0].args.p_data.studyEvents.some((e) => e.id === 'before-recovery'));
  t.rpcCalls[0].resolve({ data: [{ ok: true, stale: false, revision: 5 }], error: null });
  assert.equal(await upd, true);
  assert.equal(t.c.stateRevision, 5);
  assert.equal(t.c.hasPendingCloudSync, false);
});

test('R-04/R-09: abortSignal é anexado antes de maybeSingle(), INITIAL_SESSION é deduplicado e SIGNED_IN da mesma conta retoma pós-401', async () => {
  const t = setup({ includeAuth: true, includeCloudLoad: true, stateRevision: 4 });
  t.c.AbortController = AbortController;
  let capturedSignal = null;
  const loadGate = deferred();
  t.c.supabaseClient.from = () => ({
    select() { return this; },
    eq() { return this; },
    abortSignal(sig) { capturedSignal = sig; return this; },
    maybeSingle() {
      // Simula builder cujo retorno de maybeSingle() não expõe mais abortSignal()
      return loadGate.promise;
    }
  });

  // Deduplicação de INITIAL_SESSION concorrente (onAuthStateChange + getSession)
  t.c.activeUser = null; t.c.hydratedUserId = null; t.c.userStorageKey = null;
  const pInit1 = t.c.handleAuthSession({ user: { id: 'user-a', email: 'a@example.test' } }, 'INITIAL_SESSION');
  const genAfterFirst = t.c.authGeneration;
  const pInit2 = t.c.handleAuthSession({ user: { id: 'user-a', email: 'a@example.test' } }, 'INITIAL_SESSION');
  assert.equal(t.c.authGeneration, genAfterFirst, 'INITIAL_SESSION duplicado para mesma identidade não deve incrementar geração');
  await tick(); await tick();
  assert.ok(capturedSignal && !capturedSignal.aborted, 'AbortSignal deve ser anexado antes de maybeSingle()');

  // Troca de identidade durante a leitura aborta o signal da leitura anterior
  const switchB = t.c.handleAuthSession({ user: { id: 'user-b', email: 'b@example.test' } }, 'SIGNED_IN');
  assert.equal(capturedSignal.aborted, true, 'troca de sessão deve abortar leitura maybeSingle() da conta anterior');
  loadGate.resolve({ data: { data: makeState([], 1), revision: 1, updated_at: '2026-12-27T10:00:00Z' }, error: null });
  await Promise.all([pInit1, pInit2, switchB]);
  assert.equal(t.c.activeUser.id, 'user-b');
  assert.equal(t.c.hydratedUserId, 'user-b');

  // Após 401/JWT em B, SIGNED_IN da mesma conta hidratada (ex.: renovação cross-tab) retoma sync sem invalidar geração
  t.c.db.studyEvents.push({ id: 'b-after-401' });
  const push401 = t.c.pushStudentState();
  await tick();
  assert.equal(t.rpcCalls.length, 1);
  t.rpcCalls[0].resolve({ data: null, error: { message: 'JWT expired', status: 401 } });
  await push401;
  assert.equal(t.c.hasPendingCloudSync, true);
  assert.equal(t.c.cloudSyncFailed, true);

  const genB = t.c.authGeneration;
  await t.c.handleAuthSession({ user: { id: 'user-b', email: 'b@example.test' } }, 'SIGNED_IN');
  await tick(); await tick();
  assert.equal(t.c.authGeneration, genB, 'SIGNED_IN da mesma conta hidratada não deve invalidar geração');
  assert.equal(t.rpcCalls.length, 2, 'SIGNED_IN da mesma conta após 401 deve retomar gravação pendente');
  t.rpcCalls[1].resolve({ data: [{ ok: true, stale: false, revision: 2 }], error: null });
  await tick(); await tick();
  assert.equal(t.c.hasPendingCloudSync, false);
});

test('R-04 (D7): INITIAL_SESSION(null) tardio de getSession() não pode abortar nem derrubar login SIGNED_IN já iniciado', async () => {
  const t = setup({ includeAuth: true, includeCloudLoad: true });
  t.c.AbortController = AbortController;
  t.c.activeUser = null;
  t.c.hydratedUserId = null;
  t.c.userStorageKey = null;

  // Login rápido dispara SIGNED_IN antes do retorno tardio de getSession() -> INITIAL_SESSION(null)
  const loginPromise = t.c.handleAuthSession({ user: { id: 'user-a', email: 'a@example.test' } }, 'SIGNED_IN');
  await tick(); await tick();
  assert.equal(t.getCalls.length, 1);

  const genBefore = t.c.authGeneration;
  const staleInitPromise = t.c.handleAuthSession(null, 'INITIAL_SESSION');
  assert.equal(t.c.authGeneration, genBefore, 'INITIAL_SESSION tardio não pode incrementar authGeneration');
  assert.equal(t.c.activeUser?.id, 'user-a', 'INITIAL_SESSION(null) tardio não pode limpar activeUser');

  t.getCalls[0].resolve({ data: { data: makeState([], 1), revision: 1, updated_at: '2026-12-27T10:00:00Z' }, error: null });
  assert.equal(await staleInitPromise, false, 'INITIAL_SESSION tardio após SIGNED_IN deve ser ignorado');
  assert.equal(await loginPromise, true, 'hidratação do SIGNED_IN deve concluir normalmente');
  assert.equal(t.c.hydratedUserId, 'user-a');
});



test('R-04/R-09 D8: pagehide/visibilitychange durante primeira hidratação não sobrescreve cache pendente', async () => {
  const t = setup({includeAuth:true,includeCloudLoad:true,userId:null});
  const cache = {__estudoCache:true,revision:3,pending:true,restorePending:true,
    data:makeState([{id:'offline-progress-A'}],999),
    syncConflict:{remoteData:{},remoteRevision:4,manualOnly:true},savedAt:'2026-12-27T10:00:00Z'};
  t.storage.set(t.c.STORAGE_KEY+':user-a',JSON.stringify(cache));
  const login=t.c.handleAuthSession({user:{id:'user-a'}},'SIGNED_IN');
  await tick();
  assert.equal(t.getCalls.length,1);
  assert.equal(t.c.hydratedUserId,null);
  await t.c.flushPendingPersistence();
  const after=t.readKey('user-a');
  const out=t.c.handleAuthSession(null,'SIGNED_OUT');
  t.getCalls[0].resolve({data:null,error:null});
  await login;
  await out;
  assert.deepEqual(after,cache,'evento pagehide/visibilitychange não pode gravar memória ainda vazia sobre progresso pendente');
  assert.deepEqual(t.readKey('user-a'),cache,'cache pendente deve sobreviver também ao SIGNED_OUT');
});

test('R-04/R-09 D8: pagehide/visibilitychange durante PASSWORD_RECOVERY mantém cache pendente', async () => {
  const t=setup({includeAuth:true,includeCloudLoad:true});
  t.c.setAuthMode=m=>{t.c.authMode=m};
  t.c.db.studyEvents.push({id:'pending-before-password-reset'});
  t.c.persistDb(false);
  await t.c.handleAuthSession({user:{id:'user-a'}},'PASSWORD_RECOVERY');
  const before=t.readKey('user-a');
  assert.equal(before.pending,true);
  assert.equal(t.c.authMode,'recovery');
  await t.c.flushPendingPersistence();
  assert.deepEqual(t.readKey('user-a'),before,'sair da aba durante recuperação não pode sobrescrever snapshot pendente');
});

test('R-04/R-09 D8b: evento online durante PASSWORD_RECOVERY não dispara sync/admin/modal, preserva cache incerto e restaura modo após USER_UPDATED', async () => {
  const t = setup({ includeAuth: true, includeCloudLoad: true, userId: null });
  t.c.setAuthMode = (m) => { t.c.authMode = m; };
  let onlineHandler = null;
  let adminCalls = 0;
  let libraryCalls = 0;
  t.c.adminStatusConfirmed = false;
  t.c.loadAdminStatus = async () => { adminCalls++; return false; };
  t.c.loadLibrary = async () => { libraryCalls++; return []; };
  t.c.window = { addEventListener: (ev, fn) => { if (ev === 'online') onlineHandler = fn; } };
  vm.runInContext(
    slice("    window.addEventListener('pagehide', flushPendingPersistence);", '    function applyTheme(')
      .replace("    window.addEventListener('pagehide', flushPendingPersistence);\n", ''),
    t.c
  );
  assert.equal(typeof onlineHandler, 'function');

  // Cache local pré-existente com pendência + operação incerta (restorePending + manualOnly)
  const cachedBefore = {
    __estudoCache: true,
    revision: 5,
    pending: true,
    restorePending: true,
    data: makeState([{ id: 'recovery-uncertain-event', title: 'Pendente em recovery' }], 500),
    syncConflict: { remoteData: {}, remoteRevision: 6, manualOnly: true },
    savedAt: '2026-12-27T10:00:00Z'
  };
  t.storage.set(t.c.STORAGE_KEY + ':user-a', JSON.stringify(cachedBefore));

  // Entra em PASSWORD_RECOVERY
  await t.c.handleAuthSession({ user: { id: 'user-a', email: 'a@example.test' } }, 'PASSWORD_RECOVERY');
  assert.equal(t.c.authMode, 'recovery');
  assert.equal(t.c.hydratedUserId, null);

  // Evento online durante PASSWORD_RECOVERY não pode contornar D8 (sem GET, push, biblioteca, admin nem modal)
  const onlineDuringRecovery = onlineHandler();
  await tick(); await tick();
  assert.equal(t.getCalls.length, 0, 'evento online durante PASSWORD_RECOVERY não deve disparar loadFromCloud');
  assert.equal(t.rpcCalls.length, 0, 'evento online durante PASSWORD_RECOVERY não deve disparar RPCs');
  assert.equal(libraryCalls, 0, 'evento online durante PASSWORD_RECOVERY não deve carregar biblioteca');
  assert.equal(adminCalls, 0, 'evento online durante PASSWORD_RECOVERY não deve consultar is_estudo_admin');
  assert.equal(t.log.conflicts.length, 0, 'evento online durante PASSWORD_RECOVERY não deve abrir conflito');
  assert.deepEqual(t.readKey('user-a'), cachedBefore, 'cache pendente/incerto deve permanecer intacto durante PASSWORD_RECOVERY');
  await onlineDuringRecovery;

  // Após USER_UPDATED (definição da nova senha), sai do modo recovery e reidrata preservando manualOnly
  const upd = t.c.handleAuthSession({ user: { id: 'user-a', email: 'a@example.test' } }, 'USER_UPDATED');
  await tick(); await tick();
  assert.equal(t.getCalls.length, 1);
  t.getCalls[0].resolve({
    data: { data: makeState([{ id: 'remote-v6' }], 600), revision: 6, updated_at: '2026-12-27T11:00:00Z' },
    error: null
  });
  await upd;
  assert.equal(t.c.authMode, 'login', 'USER_UPDATED após PASSWORD_RECOVERY deve sair do modo recovery');
  assert.equal(t.c.hydratedUserId, 'user-a');
  assert.equal(t.rpcCalls.length, 0, 'restauração incerta (manualOnly) jamais pode disparar push/merge automático após recovery');
  assert.equal(t.log.conflicts.length, 1);
  assert.equal(t.c.pendingSyncConflict?.manualOnly, true, 'conflito manual deve ser preservado após recovery');
});

test('R-04/R-09 D8b: evento online durante carregamento inicial (pré-hidratação) não dispara consultas fora de ordem nem altera cache', async () => {
  const t = setup({ includeAuth: true, includeCloudLoad: true, userId: null });
  let onlineHandler = null;
  let adminCalls = 0;
  let libraryCalls = 0;
  t.c.adminStatusConfirmed = false;
  t.c.loadAdminStatus = async () => { adminCalls++; return false; };
  t.c.loadLibrary = async () => { libraryCalls++; return []; };
  t.c.window = { addEventListener: (ev, fn) => { if (ev === 'online') onlineHandler = fn; } };
  vm.runInContext(
    slice("    window.addEventListener('pagehide', flushPendingPersistence);", '    function applyTheme(')
      .replace("    window.addEventListener('pagehide', flushPendingPersistence);\n", ''),
    t.c
  );

  const cachedBefore = {
    __estudoCache: true,
    revision: 3,
    pending: true,
    resolutionPending: true,
    data: makeState([{ id: 'pre-hydrate-pending' }], 400),
    syncConflict: { remoteData: {}, remoteRevision: 4, manualOnly: true },
    savedAt: '2026-12-27T10:00:00Z'
  };
  t.storage.set(t.c.STORAGE_KEY + ':user-a', JSON.stringify(cachedBefore));

  const login = t.c.handleAuthSession({ user: { id: 'user-a', email: 'a@example.test' } }, 'SIGNED_IN');
  await tick();
  assert.equal(t.getCalls.length, 1);
  assert.equal(t.c.hydratedUserId, null);

  // Evento online enquanto GET inicial ainda está em voo (pré-hidratação)
  const onlinePreHydration = onlineHandler();
  await tick();
  assert.equal(adminCalls, 0, 'online antes da hidratação inicial não deve disparar is_estudo_admin paralelo');
  assert.equal(libraryCalls, 0, 'online antes da hidratação inicial não deve disparar loadLibrary fora de ordem');
  assert.deepEqual(t.readKey('user-a'), cachedBefore, 'cache pendente/incerto deve permanecer intacto antes da hidratação');

  t.getCalls[0].resolve({
    data: { data: makeState([{ id: 'remote-v4' }], 450), revision: 4, updated_at: '2026-12-27T11:00:00Z' },
    error: null
  });
  await Promise.all([login, onlinePreHydration]);
  assert.equal(t.c.hydratedUserId, 'user-a');
  assert.equal(t.log.conflicts.length, 1);
  assert.equal(t.c.pendingSyncConflict?.manualOnly, true);
});

