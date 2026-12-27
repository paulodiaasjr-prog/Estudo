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
