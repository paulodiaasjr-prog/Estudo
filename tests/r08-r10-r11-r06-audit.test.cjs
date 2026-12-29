const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const syncCore = require('../public/sync-core.js');

const html = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');

function slice(startMarker, endMarker) {
  const start = html.indexOf(startMarker);
  const end = html.indexOf(endMarker, start);
  assert.ok(start >= 0 && end > start, `Trecho não encontrado: ${startMarker} -> ${endMarker}`);
  return html.slice(start, end);
}

const QUESTION = {
  enunciado: 'Questão Auditoria R08/R10',
  alternativas: { A: 'a', B: 'b', C: 'c', D: 'd', E: 'e' },
  gabarito: 'A',
  topico: 'Direito',
  dificuldade: 'Intermediária',
  pegadinha_fgv: '',
  comentario: ''
};

function makeBaseState(overrides = {}) {
  return {
    schemaVersion: 1,
    history: [],
    activeExam: null,
    activeExams: [],
    theme: 'dark',
    uiThemeVersion: 2,
    updatedAt: 100,
    srs: {},
    srsConfig: { preset: 'default', batchLimit: 15, includeUncertain: true },
    studyEvents: [],
    bankStudy: { favorites: {}, review: {}, consulted: {}, errorArchive: {} },
    ...overrides
  };
}

// ======================== R-08: Normalização determinística e simétrica ========================

test('R-08: stableStudentValue e merge 3-way tratam propriedades undefined simetricamente à semântica JSON', () => {
  assert.equal(
    syncCore.stableStudentValue({ a: 1, b: undefined }),
    syncCore.stableStudentValue({ a: 1 }),
    'propriedade undefined em objeto não deve divergir de propriedade ausente'
  );
  assert.equal(
    syncCore.stableStudentValue([1, undefined, 2]),
    syncCore.stableStudentValue([1, null, 2]),
    'undefined em array deve corresponder a null na semântica JSON'
  );

  const base = makeBaseState({
    studyEvents: [{ id: 'e1', title: 'Meta', date: '2027-01-10', type: 'goal', completed: false, notes: '' }]
  });
  // Local com propriedade undefined espúria (sem alteração real) e adição independente e2; nuvem exclui e1
  const local = makeBaseState({
    studyEvents: [
      { id: 'e1', title: 'Meta', date: '2027-01-10', type: 'goal', completed: false, notes: '', extra: undefined },
      { id: 'e2', title: 'Nova local', date: '2027-01-11', type: 'goal', completed: false, notes: '' }
    ]
  });
  const cloud = makeBaseState({ studyEvents: [] });

  const forward = syncCore.mergeIndependentStudentVersions(local, cloud, base);
  const reverse = syncCore.mergeIndependentStudentVersions(cloud, local, base);
  assert.equal(forward.ok, true, 'propriedade undefined não pode causar conflito espúrio');
  assert.equal(reverse.ok, true, 'merge deve ser simétrico');
  assert.deepEqual(forward.data.studyEvents.map((e) => e.id), ['e2']);
  assert.deepEqual(reverse.data.studyEvents.map((e) => e.id), ['e2']);
});

test('R-08: normalizadores de carga (buildLoadedStudentDb / ensureRecordSchema / normalizeBankStudyState) são determinísticos e independentes do relógio', () => {
  let fakeNow = 10000;
  const FakeDate = class extends Date {
    constructor(...args) { super(...(args.length ? args : [fakeNow])); }
    static now() { return fakeNow; }
  };
  const ctx = {
    SRS_PRESETS: { default: [], intensive: [], longterm: [] },
    LETTERS: ['A', 'B', 'C', 'D', 'E'],
    normalizeDifficulty: () => 'Intermediária',
    normalizeOriginName: (v) => String(v || 'Material sem origem'),
    normalizeKey: (v) => String(v || '').toLowerCase(),
    applyTheme: () => {},
    updateBankBadge: () => {},
    db: { bank: [] },
    Date: FakeDate,
    Math: Object.create(Math, { random: { value: () => (fakeNow % 97) / 100 } })
  };
  vm.createContext(ctx);
  vm.runInContext(
    slice('    function sanitizeQuestion(', '    function bankStudyQuestionKey(') +
    slice('    function buildLoadedStudentDb(', '    function validateBackup('),
    ctx
  );

  // Estado legado sem createdAt, startedAt, updatedAt, lastConsultedAt
  const legacyPayload = makeBaseState({
    history: [{ id: 'sim-legacy', title: 'Histórico legado', questions: [QUESTION], answers: { 0: 'A' } }],
    studyEvents: [{ id: 'evt-legacy', title: 'Meta legada', date: '2027-05-01' }],
    bankStudy: {
      favorites: { q1: {} },
      review: { q2: {} },
      consulted: { q3: { count: 2 } },
      errorArchive: {}
    }
  });

  fakeNow = 10000;
  ctx.applyLoadedDb(JSON.parse(JSON.stringify(legacyPayload)));
  const loadedAtT1 = JSON.parse(JSON.stringify(ctx.db));

  fakeNow = 99999999;
  ctx.applyLoadedDb(JSON.parse(JSON.stringify(legacyPayload)));
  const loadedAtT2 = JSON.parse(JSON.stringify(ctx.db));

  assert.deepEqual(
    loadedAtT1,
    loadedAtT2,
    'applyLoadedDb/buildLoadedStudentDb não pode depender de Date.now() ou new Date().toISOString() para campos ausentes'
  );
});

test('R-08: base confirmada normalizada evita conflito espúrio contra estado legado sem mascarar conflitos reais nem inventar base', () => {
  const ctx = {
    activeUser: { id: 'user-a' },
    confirmedMergeBase: null,
    pendingSyncConflict: { localRevision: 4 },
    syncCore,
    SRS_PRESETS: { default: [], intensive: [], longterm: [] },
    LETTERS: ['A', 'B', 'C', 'D', 'E'],
    normalizeDifficulty: () => 'Intermediária',
    normalizeOriginName: (v) => String(v || 'Material sem origem'),
    normalizeKey: (v) => String(v || '').toLowerCase(),
    applyTheme: () => {},
    updateBankBadge: () => {},
    db: { bank: [] }
  };
  vm.createContext(ctx);
  vm.runInContext(
    slice('    function sanitizeQuestion(', '    function bankStudyQuestionKey(') +
    slice('    function buildLoadedStudentDb(', '    function validateBackup(') +
    slice('    function serializeStudentState(', '    function readUserCache(') +
    slice('    function rememberConfirmedMergeBase(', '    function showSyncConflictModal('),
    ctx
  );

  // Estado legado rev 4 na nuvem: studyEvent sem campo `notes` e sem `completed`, mais `bank` legado
  const legacyRemoteRev4 = makeBaseState({
    bank: [QUESTION],
    studyEvents: [{ id: 'e1', title: 'Compromisso legado', date: '2027-05-01', type: 'goal', createdAt: 50 }]
  });

  // Dispositivo A carrega rev 4 -> db normalizado + rememberConfirmedMergeBase recebe remote.data bruto
  ctx.applyLoadedDb(JSON.parse(JSON.stringify(legacyRemoteRev4)));
  ctx.rememberConfirmedMergeBase(JSON.parse(JSON.stringify(legacyRemoteRev4)), 4);

  // Dispositivo A exclui e1 offline
  ctx.db.studyEvents = [];
  const localAfterDelete = JSON.parse(JSON.stringify(ctx.serializeStudentState()));

  // Dispositivo B carregou rev 4 (normalizando e1 com notes: '', completed: false) e adicionou e2 online -> rev 5
  const cloudRev5 = makeBaseState({
    studyEvents: [
      { id: 'e1', title: 'Compromisso legado', date: '2027-05-01', type: 'goal', completed: false, notes: '', createdAt: 50 },
      { id: 'e2', title: 'Adicionado em B', date: '2027-05-02', type: 'goal', completed: false, notes: '', createdAt: 60 }
    ]
  });

  const merged = ctx.mergeIndependentStudentVersions(localAfterDelete, cloudRev5);
  assert.equal(merged.ok, true, 'divergência espúria entre base bruta e nuvem normalizada não pode bloquear mesclagem válida');
  assert.deepEqual(merged.data.studyEvents.map((e) => e.id), ['e2'], 'exclusão de e1 por A e adição de e2 por B devem ser combinadas');

  // Simetria: trocar local e cloud deve produzir o mesmo resultado
  const reversed = ctx.mergeIndependentStudentVersions(cloudRev5, localAfterDelete);
  assert.equal(reversed.ok, true);
  assert.deepEqual(reversed.data.studyEvents.map((e) => e.id), ['e2']);

  // Conflito REAL não pode ser mascarado: A exclui e1, B edita notes de e1 para texto real
  const cloudRealEdit = makeBaseState({
    studyEvents: [
      { id: 'e1', title: 'Compromisso legado', date: '2027-05-01', type: 'goal', completed: false, notes: 'Nota real editada em B', createdAt: 50 }
    ]
  });
  const realConflict = ctx.mergeIndependentStudentVersions(localAfterDelete, cloudRealEdit);
  assert.equal(realConflict.ok, false, 'edição real em B vs exclusão em A deve continuar gerando conflito');

  // Nunca inventar base comum a partir de objeto inválido/vazio
  ctx.rememberConfirmedMergeBase({}, 4);
  const invalidBaseRes = ctx.mergeIndependentStudentVersions(localAfterDelete, cloudRev5);
  assert.equal(invalidBaseRes.ok, false, 'objeto vazio jamais pode virar base comum válida');
});

// ======================== R-10: Ações manuais SRS (today / mastered) atualizam lastReviewedAt ========================

test('R-10: ações manuais SRS today e mastered atualizam lastReviewedAt e resistem à mesclagem de backup intermediário anterior', () => {
  let clickHandler = null;
  let now = 3000;
  let persisted = 0;
  const FakeDate = class extends Date {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
  };
  const ctx = {
    SRS_PRESETS: { default: [1, 3, 7], intensive: [1, 2], longterm: [2, 6] },
    LETTERS: ['A', 'B', 'C', 'D', 'E'],
    MAX_STUDENT_STATE_BYTES: 8 * 1024 * 1024,
    syncCore,
    normalizeDifficulty: () => 'Intermediária',
    startOfLocalDay: (ts) => ts - (ts % 86400000),
    addLocalDays: (ts, days) => ts + days * 86400000,
    persistDb: () => { persisted++; },
    renderErrorNotebook: () => {},
    renderSrsPanel: () => {},
    startSrsBattery: () => {},
    srsImportFromHistory: () => {},
    restoreErrorQuestion: () => {},
    showToast: () => {},
    errorNotebookExpanded: new Set(),
    $: (id) => ({
      addEventListener: (ev, fn) => { if (id === 'view-errors' && ev === 'click') clickHandler = fn; }
    }),
    db: {
      ...makeBaseState({
        srs: {
          q_master: { streak: 1, mastered: false, wrongCount: 1, reviewsDone: 1, intervalDays: 3, lastReviewedAt: 1000, nextReviewAt: 5000 },
          q_today: { streak: 2, mastered: true, wrongCount: 1, reviewsDone: 2, intervalDays: 7, lastReviewedAt: 1000, nextReviewAt: 99999999 }
        }
      }),
      bank: [QUESTION]
    },
    Date: FakeDate
  };
  vm.createContext(ctx);
  vm.runInContext(
    slice('    function sanitizeQuestion(', '    function bankStudyQuestionKey(') +
    slice('    function buildLoadedStudentDb(', '    function commitBackupCandidate(') +
    slice('    function serializeStudentState(', '    function readUserCache(') +
    slice('    const srsIntervals =', '    function srsRecord(') +
    slice('    function bindSrsEvents(', '    // ==================== NAVIGATION ===================='),
    ctx
  );

  ctx.bindSrsEvents();
  assert.ok(clickHandler, 'listener de view-errors deve ser registrado');

  const dispatchSrsAction = (act, key) => {
    const btn = { dataset: { srsQ: act, key } };
    clickHandler({
      target: {
        closest: (sel) => (sel === '[data-srs-q]' ? btn : null)
      }
    });
  };

  // Em t=3000, estudante marca q_master como 'mastered' e q_today como 'today'
  now = 3000;
  dispatchSrsAction('mastered', 'q_master');
  dispatchSrsAction('today', 'q_today');

  assert.equal(ctx.db.srs.q_master.mastered, true);
  assert.ok(ctx.db.srs.q_master.lastReviewedAt >= 3000, 'ação manual mastered deve atualizar lastReviewedAt');
  assert.equal(ctx.db.srs.q_today.mastered, false);
  assert.equal(ctx.db.srs.q_today.nextReviewAt, ctx.startOfLocalDay(3000));
  assert.ok(ctx.db.srs.q_today.lastReviewedAt >= 3000, 'ação manual today deve atualizar lastReviewedAt');
  assert.equal(persisted, 2);

  // Mescla um backup intermediário anterior (t=2000, posterior a 1000 mas ANTERIOR à decisão de t=3000)
  const olderBackup = {
    srs: {
      q_master: { streak: 1, mastered: false, wrongCount: 1, reviewsDone: 1, intervalDays: 3, lastReviewedAt: 2000, nextReviewAt: 6000 },
      q_today: { streak: 2, mastered: true, wrongCount: 1, reviewsDone: 2, intervalDays: 7, lastReviewedAt: 2000, nextReviewAt: 88888888 }
    }
  };
  const merged = ctx.buildBackupCandidate(ctx.db, olderBackup, 'merge');
  assert.equal(merged.srs.q_master.mastered, true, 'backup intermediário anterior não pode desfazer decisão recente mastered');
  assert.equal(merged.srs.q_today.mastered, false, 'backup intermediário anterior não pode desfazer decisão recente today');
  assert.equal(merged.srs.q_today.nextReviewAt, ctx.startOfLocalDay(3000));
});

// ======================== R-11: Clique em #syncStatus durante restauração / sem pendência ========================

test('R-11: clique em #syncStatus durante restauração, resolução de conflito, recovery ou conta já sincronizada não cria pendência fictícia', async () => {
  let clickHandler = null;
  const toasts = [];
  let writes = 0;
  let pushes = 0;
  let retries = 0;
  let shownModals = 0;

  const ctx = {
    activeUser: { id: 'user-a' },
    hydratedUserId: 'user-a',
    authMode: 'login',
    cloudReady: true,
    cloudStale: false,
    cloudSyncFailed: false,
    hasPendingCloudSync: false,
    pendingSyncConflict: null,
    pendingManualSyncIntent: null,
    restoreOperation: { phase: 'rpc', ownerId: 'user-a' },
    conflictResolutionOperation: null,
    saveInFlight: false,
    saveInFlightPromise: null,
    navigator: { onLine: true },
    showToast: (msg) => toasts.push(msg),
    writeLocalNow: () => { writes++; return true; },
    pushStudentState: () => { pushes++; },
    retryPendingSyncConflict: async () => { retries++; },
    showSyncConflictModal: () => { shownModals++; },
    $: (id) => ({
      style: {},
      title: '',
      addEventListener: (ev, fn) => { if (id === 'syncStatus' && ev === 'click') clickHandler = fn; }
    })
  };
  vm.createContext(ctx);
  vm.runInContext(
    slice("      const pill = $('syncStatus');", '      bindSrsEvents();'),
    ctx
  );
  assert.ok(clickHandler, 'listener de #syncStatus deve ser registrado');

  // 1) Durante restoreOperation.phase === 'rpc' (cenário reproduzido pelo ChatGPT)
  await clickHandler();
  assert.equal(ctx.hasPendingCloudSync, false, 'clique em #syncStatus durante restore RPC não pode marcar pendência fictícia');
  assert.equal(writes, 0, 'clique durante restore RPC não pode chamar writeLocalNow');
  assert.equal(pushes, 0, 'clique durante restore RPC não pode chamar pushStudentState');

  // 2) Durante restoreOperation.phase === 'confirm'
  ctx.restoreOperation = { phase: 'confirm', ownerId: 'user-a' };
  await clickHandler();
  assert.equal(ctx.hasPendingCloudSync, false);
  assert.equal(writes, 0);
  assert.equal(pushes, 0);

  // 3) Durante conflictResolutionOperation
  ctx.restoreOperation = null;
  ctx.conflictResolutionOperation = { phase: 'rpc', ownerId: 'user-a' };
  await clickHandler();
  assert.equal(ctx.hasPendingCloudSync, false);
  assert.equal(writes, 0);
  assert.equal(pushes, 0);

  // 4) Durante authMode === 'recovery'
  ctx.conflictResolutionOperation = null;
  ctx.authMode = 'recovery';
  await clickHandler();
  assert.equal(ctx.hasPendingCloudSync, false);
  assert.equal(writes, 0);
  assert.equal(pushes, 0);

  // 5) Conta já sincronizada (sem pendência real): não cria pendência fictícia
  ctx.authMode = 'login';
  await clickHandler();
  assert.equal(ctx.hasPendingCloudSync, false, 'conta já sincronizada não deve ganhar pendência fictícia ao clicar na pill');
  assert.equal(writes, 0);
  assert.equal(pushes, 0);

  // 6) Com pendência real: dispara pushStudentState normalmente
  ctx.hasPendingCloudSync = true;
  await clickHandler();
  assert.equal(pushes, 1, 'pendência real deve permitir disparo manual de pushStudentState');

  // 7) Com conflito pendente online: aciona retryPendingSyncConflict normalmente
  ctx.cloudStale = true;
  ctx.pendingSyncConflict = { remoteRevision: 5, canResolve: false };
  await clickHandler();
  assert.equal(retries, 1);
  assert.equal(shownModals, 0);
});

// ======================== R-06 complementar: PASSWORD_RECOVERY durante restoreStudentVersion em trânsito ========================

test('R-06 (complementar): PASSWORD_RECOVERY da mesma identidade durante restoreStudentVersion em trânsito preserva restorePending, não abre modal sobre authGate e retoma manualOnly após nova senha', async () => {
  const storage = new Map();
  const elements = new Map();
  const rpcCalls = [];
  let confirmResolve = null;
  let restoreResolve = null;
  let restoreSignal = null;

  const makeEl = (id) => {
    if (!elements.has(id)) {
      const classes = new Set(['hidden']);
      elements.set(id, {
        id,
        textContent: '',
        innerHTML: '',
        disabled: false,
        value: '',
        className: '',
        style: {},
        classList: {
          add: (c) => classes.add(c),
          remove: (c) => classes.delete(c),
          toggle: (c, force) => (force === undefined ? (classes.has(c) ? classes.delete(c) : classes.add(c)) : (force ? classes.add(c) : classes.delete(c))),
          contains: (c) => classes.has(c)
        },
        addEventListener: () => {},
        click: () => {},
        focus: () => {},
        closest: () => ({ classList: { toggle: () => {} } }),
        removeAttribute: () => {}
      });
    }
    return elements.get(id);
  };
  const appShell = makeEl('__appShell');
  appShell.classList.remove('hidden');

  const ownerId = 'user-a';
  const storageKey = 'estudo_student_cache_v1:' + ownerId;
  const initialState = makeBaseState({
    studyEvents: [{ id: 'ev-before-restore', title: 'Antes da restauração', date: '2027-06-01', type: 'goal', completed: false, notes: '', createdAt: 10 }]
  });
  storage.set(storageKey, JSON.stringify({
    __estudoCache: true,
    revision: 4,
    pending: false,
    data: initialState,
    syncConflict: null,
    savedAt: '2026-12-28T00:00:00.000Z'
  }));

  const ctx = {
    STORAGE_KEY: 'estudo_student_cache_v1',
    libraryCacheKey: 'estudo_library_cache_v1',
    MAX_LIBRARY_CACHE_BYTES: 2 * 1024 * 1024,
    libraryLoaded: true,
    HAS_SUPABASE_SYNC: true,
    SRS_PRESETS: { default: [], intensive: [], longterm: [] },
    LETTERS: ['A', 'B', 'C', 'D', 'E'],
    MAX_STUDENT_STATE_BYTES: 8 * 1024 * 1024,
    WARN_STUDENT_STATE_BYTES: 6 * 1024 * 1024,
    syncCore,
    activeUser: { id: ownerId, email: 'a@example.test' },
    userStorageKey: storageKey,
    hydratedUserId: ownerId,
    authGeneration: 1,
    authMode: 'login',
    authPendingCount: 0,
    authQueue: Promise.resolve(),
    isAdmin: false,
    adminStatusConfirmed: true,
    currentView: 'backup',
    currentResultId: null,
    stateRevision: 4,
    cloudReady: true,
    cloudStale: false,
    cloudSyncFailed: false,
    hasPendingCloudSync: false,
    saveInFlight: false,
    saveInFlightPromise: null,
    saveQueued: false,
    localDebounceTimer: null,
    saveDebounceTimer: null,
    retryTimer: null,
    cloudLoadRetryTimer: null,
    confirmedMergeBase: null,
    pendingSyncConflict: null,
    pendingManualSyncIntent: null,
    restoreOperation: null,
    conflictResolutionOperation: null,
    versionHistoryRequest: 0,
    quotaWarned: false,
    timerInterval: null,
    timerPaused: false,
    db: { ...JSON.parse(JSON.stringify(initialState)), bank: [QUESTION] },
    navigator: { onLine: true },
    normalizeDifficulty: () => 'Intermediária',
    normalizeOriginName: (v) => String(v || 'Material sem origem'),
    escapeHtml: (s) => String(s || ''),
    $: makeEl,
    document: {
      documentElement: { setAttribute: () => {} },
      querySelector: (sel) => (sel === '.app-shell' ? appShell : null),
      querySelectorAll: () => [],
      addEventListener: () => {}
    },
    window: { addEventListener: () => {}, location: { origin: 'http://127.0.0.1:4173' } },
    showToast: () => {},
    setSyncPill: () => {},
    showConfirmModal: () => new Promise((r) => { confirmResolve = r; }),
    refreshCurrentView: () => {},
    showView: () => {},
    applyTheme: () => {},
    updateSrsBadge: () => {},
    stopTimer: () => {},
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => { storage.set(k, String(v)); },
      removeItem: (k) => { storage.delete(k); }
    },
    supabaseClient: {
      rpc: (name, args) => {
        rpcCalls.push({ name, args });
        if (name === 'restore_estudo_state_version') {
          const p = new Promise((resolve) => { restoreResolve = resolve; });
          p.abortSignal = (sig) => { restoreSignal = sig; return p; };
          return p;
        }
        if (name === 'get_estudo_questions') return Promise.resolve({ data: [], error: null });
        if (name === 'is_estudo_admin') return Promise.resolve({ data: false, error: null });
        return Promise.resolve({ data: [], error: null });
      },
      from: () => ({
        select: () => ({
          eq: () => ({
            abortSignal() { return this; },
            maybeSingle: async () => ({ data: { data: initialState, revision: 5, updated_at: '2026-12-28T00:05:00.000Z' }, error: null })
          })
        })
      })
    },
    TextEncoder,
    AbortController,
    setTimeout: (fn) => ({ fn }),
    clearTimeout: () => {},
    console: { warn: () => {}, error: () => {}, log: () => {} },
    Date,
    Promise,
    JSON,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Set,
    Map,
    Error,
    globalThis: {}
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(
    slice('    function sanitizeQuestion(', '    function bankStudyQuestionKey(') +
    slice('    function buildLoadedStudentDb(', '    async function loadDb(') +
    slice('    function scheduleCloudLoadRetry(', '    window.addEventListener(\'beforeunload\'') +
    slice('    function refreshAdminStatusOnReconnect(', '    window.addEventListener(\'online\'') +
    slice('    function applyTheme(', '    async function initializeAuthentication(') +
    slice('    function handleAuthSession(', '    async function submitAuthForm(') +
    slice('    async function loadLibrary(', '    function renderAdminView('),
    ctx
  );

  // 1) Inicia restauração e confirma -> entra em phase='rpc' e grava restorePending=true
  const restoring = ctx.restoreStudentVersion('ver-old');
  confirmResolve(true);
  for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
  assert.equal(ctx.restoreOperation?.phase, 'rpc');
  assert.equal(JSON.parse(storage.get(storageKey)).restorePending, true);

  // 2) PASSWORD_RECOVERY chega para a MESMA conta enquanto a RPC de restauração está em voo
  await ctx.handleAuthSession({ user: { id: ownerId, email: 'a@example.test' } }, 'PASSWORD_RECOVERY');
  assert.equal(restoreSignal?.aborted, true, 'RPC de restauração em trânsito deve ter sinal abortado na transição para recovery');
  assert.equal(ctx.authMode, 'recovery');
  assert.equal(makeEl('authGate').classList.contains('hidden'), false, 'tela de recuperação deve permanecer visível');
  assert.equal(appShell.classList.contains('hidden'), true);
  assert.equal(makeEl('syncConflictModal').classList.contains('hidden'), true, 'modal de conflito não pode abrir sobre authGate em recovery');

  // 3) Resposta tardia da RPC de restauração chega durante recovery -> descartada sem abrir modal nem gravar nada
  const callsBeforeLateResponse = rpcCalls.length;
  restoreResolve({ data: [{ ok: true, revision: 5, state_data: makeBaseState() }], error: null });
  await restoring;
  assert.equal(makeEl('syncConflictModal').classList.contains('hidden'), true, 'resposta tardia da restauração não pode abrir modal sobre recovery');
  assert.equal(rpcCalls.length, callsBeforeLateResponse, 'não pode disparar RPCs durante recovery');

  // 4) Eventos de ciclo de vida e reconexão durante recovery preservam restorePending e não disparam gravações
  await ctx.flushPendingPersistence();
  await ctx.handleOnlineReconnect();
  const cachedDuringRecovery = JSON.parse(storage.get(storageKey));
  assert.equal(cachedDuringRecovery.restorePending, true, 'restorePending deve permanecer preservado no cache durante recovery');
  assert.equal(cachedDuringRecovery.data.studyEvents[0].id, 'ev-before-restore');
  assert.equal(makeEl('syncConflictModal').classList.contains('hidden'), true);
  assert.equal(rpcCalls.length, callsBeforeLateResponse);

  // 5) Usuário conclui nova senha (USER_UPDATED) -> reidrata e exige escolha manual (manualOnly=true) sem push/auto-merge
  await ctx.handleAuthSession({ user: { id: ownerId, email: 'a@example.test' } }, 'USER_UPDATED');
  for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
  assert.equal(ctx.authMode, 'login');
  assert.equal(ctx.pendingSyncConflict?.manualOnly, true, 'após sair de recovery, restorePending deve abrir conflito manual');
  assert.equal(rpcCalls.filter((c) => c.name === 'save_estudo_state' || c.name === 'resolve_estudo_sync_conflict_v2').length, 0);
});

test('R-06 (complementar): abertura por URL #access_token=...&type=recovery com SIGNED_IN prévio e TOKEN_REFRESHED em recovery não consulta /rest/v1/ nem apaga restorePending', async () => {
  const ownerId = 'user-r06-url';
  const storageKey = 'estudo_student_cache_v1:' + ownerId;
  const storage = new Map();
  const cachedState = makeBaseState({
    studyEvents: [{ id: 'ev-restore-url', title: 'Antes da restauração', date: '2027-07-01', type: 'goal', completed: false, notes: '', createdAt: 1700000000000 }],
    updatedAt: 1700000000500
  });
  storage.set(storageKey, JSON.stringify({
    __estudoCache: true,
    revision: 4,
    pending: true,
    restorePending: true,
    data: cachedState,
    syncConflict: null,
    savedAt: '2026-12-28T00:00:00.000Z'
  }));

  const els = new Map();
  const makeEl = (id) => {
    if (els.has(id)) return els.get(id);
    const classes = new Set();
    const el = {
      id,
      textContent: '',
      innerHTML: '',
      value: '',
      disabled: false,
      required: false,
      autocomplete: '',
      className: '',
      style: {},
      classList: {
        add: (...c) => c.forEach((x) => classes.add(x)),
        remove: (...c) => c.forEach((x) => classes.delete(x)),
        toggle: (c, force) => (force === undefined ? (classes.has(c) ? classes.delete(c) : classes.add(c)) : (force ? classes.add(c) : classes.delete(c))),
        contains: (c) => classes.has(c)
      },
      closest: () => ({ classList: { toggle: () => {} } }),
      focus: () => {},
      click: () => {},
      setAttribute: () => {},
      removeAttribute: () => {},
      querySelector: () => null,
      querySelectorAll: () => []
    };
    els.set(id, el);
    return el;
  };
  makeEl('syncConflictModal').classList.add('hidden');
  const appShell = makeEl('__appShell');
  appShell.classList.add('hidden');

  let stateQueries = 0;
  let authCb = null;
  let resolveRecoveryEvents = null;
  const session = { user: { id: ownerId, email: 'rec@example.test' } };

  const fakeClient = {
    auth: {
      onAuthStateChange: (cb) => { authCb = cb; return { data: { subscription: { unsubscribe: () => {} } } }; },
      getSession: async () => {
        // Simula GoTrueClient._initialize() com #access_token=...&type=recovery:
        // SIGNED_IN pode chegar antes e PASSWORD_RECOVERY pode ser entregue via macrotask
        // (setTimeout) DEPOIS de getSession() resolver.
        if (authCb) authCb('SIGNED_IN', session);
        setTimeout(() => {
          if (authCb) authCb('SIGNED_IN', session);
          if (authCb) authCb('PASSWORD_RECOVERY', session);
        }, 10);
        return { data: { session }, error: null };
      }
    },
    from: () => ({
      select: () => ({
        eq: () => ({
          abortSignal() { return this; },
          maybeSingle: async () => {
            stateQueries++;
            return { data: { data: makeBaseState(), revision: 4, updated_at: '2026-12-28T00:00:00.000Z' }, error: null };
          }
        })
      })
    }),
    rpc: async (name) => {
      if (name === 'get_estudo_state_snapshot') {
        return { data: null, error: { code: 'PGRST202', message: 'Could not find the function public.get_estudo_state_snapshot in the schema cache' } };
      }
      return { data: [], error: null };
    }
  };

  const ctx = vm.createContext({
    console,
    Date,
    Math,
    JSON,
    URL,
    URLSearchParams,
    Headers,
    TextEncoder,
    AbortController,
    setTimeout,
    clearTimeout,
    Promise,
    atob: (s) => Buffer.from(s, 'base64').toString('binary'),
    fetch: async () => ({ ok: true }),
    navigator: { onLine: true },
    window: {
      location: { hash: '#access_token=abc.def.ghi&type=recovery', search: '', origin: 'http://127.0.0.1:4173' },
      supabase: { createClient: () => fakeClient },
      addEventListener: () => {}
    },
    document: {
      documentElement: { setAttribute: () => {}, removeAttribute: () => {} },
      querySelector: (sel) => (sel === '.app-shell' ? appShell : null),
      querySelectorAll: () => [],
      getElementById: makeEl
    },
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k)
    },
    ESTUDO_SYNC_CORE: syncCore,
    syncCore,
    SUPABASE_CONFIG: { supabaseUrl: 'http://127.0.0.1:54321', supabaseAnonKey: 'anon-key' },
    HAS_SUPABASE_SYNC: true,
    STORAGE_KEY: 'estudo_student_cache_v1',
    libraryCacheKey: 'estudo_library_cache_v1',
    DEFAULT_SRS_CONFIG: { active: true, dailyCap: 30 },
    SRS_PRESETS: { balanced: { intervals: [1, 3, 7, 14, 30] }, intensive: { intervals: [1, 2, 5, 10, 21] }, light: { intervals: [2, 5, 12, 25, 45] } },
    MAX_ACTIVE_EXAMS: 30,
    MAX_STUDY_EVENTS: 500,
    MAX_STUDENT_STATE_BYTES: 8 * 1024 * 1024,
    MAX_LIBRARY_CACHE_BYTES: 2 * 1024 * 1024,
    $: makeEl,
    showToast: () => {},
    setSyncPill: () => {},
    renderBank: () => {},
    renderHistory: () => {},
    renderPlan: () => {},
    renderHome: () => {},
    renderExam: () => {},
    updateBankBadge: () => {},
    updateSrsBadge: () => {},
    refreshCurrentView: () => {},
    showView: () => {},
    stopTimer: () => {},
    loadVersionHistory: async () => {},
    loadAdminStatus: async () => false,
    normalizeDifficulty: () => 'Intermediária',
    normalizeOriginName: (v) => String(v || 'Material sem origem'),
    escapeHtml: (s) => String(s || ''),
    formatDateTime: (v) => String(v || ''),
    fmtTime: (v) => String(v || ''),
    supabaseClient: null,
    activeUser: null,
    userStorageKey: null,
    hydratedUserId: null,
    authGeneration: 0,
    authQueue: Promise.resolve(),
    authPendingCount: 0,
    authMode: 'login',
    pendingUrlRecovery: false,
    stateRevision: 0,
    cloudReady: false,
    cloudStale: false,
    cloudSyncFailed: false,
    hasPendingCloudSync: false,
    pendingSyncConflict: null,
    pendingManualSyncIntent: null,
    confirmedMergeBase: null,
    restoreOperation: null,
    conflictResolutionOperation: null,
    saveInFlight: false,
    saveInFlightPromise: null,
    saveQueued: false,
    syncConflictRefreshInFlight: false,
    cloudRetryTimer: null,
    retryTimer: null,
    cloudLoadRetryTimer: null,
    localDebounceTimer: null,
    saveDebounceTimer: null,
    cloudSyncTimer: null,
    versionHistoryRequest: 0,
    quotaWarned: false,
    timerInterval: null,
    timerPaused: false,
    isAdmin: false,
    adminStatusConfirmed: false,
    libraryLoaded: false,
    currentView: 'home',
    currentResultId: null,
    db: makeBaseState({ updatedAt: 0 })
  });
  ctx.globalThis = ctx;

  vm.runInContext(
    slice('    function sanitizeQuestion(', '    function bankStudyQuestionKey(') +
    slice('    function buildLoadedStudentDb(', '    async function loadDb(') +
    slice('    function scheduleCloudLoadRetry(', '    window.addEventListener(\'beforeunload\'') +
    slice('    function refreshAdminStatusOnReconnect(', '    window.addEventListener(\'online\'') +
    slice('    function applyTheme(', '    async function submitAuthForm(') +
    slice('    async function loadLibrary(', '    function renderAdminView('),
    ctx
  );

  await ctx.initializeAuthentication();
  await new Promise((r) => setTimeout(r, 25));
  for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));

  assert.equal(ctx.authMode, 'recovery', 'deve permanecer em modo recovery após abertura do link type=recovery');
  assert.equal(stateQueries, 0, 'SIGNED_IN prévio durante abertura de link type=recovery não pode disparar GET /rest/v1/');
  const cacheAfterLanding = JSON.parse(storage.get(storageKey));
  assert.equal(cacheAfterLanding.restorePending, true, 'restorePending deve permanecer intacto ao pousar no link type=recovery');
  assert.equal(makeEl('syncConflictModal').classList.contains('hidden'), true, 'modal de conflito não pode abrir durante recovery');

  // TOKEN_REFRESHED ou SIGNED_IN tardio da mesma conta durante authMode='recovery' não pode sair de recovery nem disparar GET
  await ctx.handleAuthSession(session, 'TOKEN_REFRESHED');
  await ctx.handleAuthSession(session, 'SIGNED_IN');
  for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
  assert.equal(ctx.authMode, 'recovery', 'TOKEN_REFRESHED/SIGNED_IN durante recovery não podem sair do modo recovery');
  assert.equal(stateQueries, 0, 'TOKEN_REFRESHED/SIGNED_IN durante recovery não podem disparar GET /rest/v1/');
  assert.equal(JSON.parse(storage.get(storageKey)).restorePending, true);

  // USER_UPDATED (após updateUser({ password })) sai de recovery e exige escolha manual (manualOnly=true)
  await ctx.handleAuthSession(session, 'USER_UPDATED');
  for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
  assert.equal(ctx.authMode, 'login', 'USER_UPDATED deve sair do modo recovery');
  assert.equal(ctx.pendingSyncConflict?.manualOnly, true, 'após USER_UPDATED, restorePending deve exigir escolha manual');
});


test('R-08: hidratação de registros legados sem ID preserva sessões interrompidas e mantém base ambígua fora do auto-merge', () => {
  const ctx = {
    activeUser: { id: 'user-a' }, confirmedMergeBase: null,
    pendingSyncConflict: { localRevision: 4 }, syncCore,
    SRS_PRESETS: { default: [], intensive: [], longterm: [] },
    LETTERS: ['A', 'B', 'C', 'D', 'E'],
    normalizeDifficulty: () => 'Intermediária',
    normalizeOriginName: v => String(v || 'Material sem origem'),
    normalizeKey: v => String(v || '').toLowerCase(),
    applyTheme() {}, updateBankBadge() {}, db: { bank: [] }
  };
  vm.createContext(ctx);
  vm.runInContext(
    slice('    function sanitizeQuestion(', '    function bankStudyQuestionKey(') +
    slice('    function buildLoadedStudentDb(', '    function validateBackup(') +
    slice('    function serializeStudentState(', '    function readUserCache(') +
    slice('    function rememberConfirmedMergeBase(', '    function showSyncConflictModal('),
    ctx
  );
  const record = title => ({ title, questions: [QUESTION], answers: { 0: 'A' } });
  const raw = makeBaseState({
    activeExam: record('Ativa'),
    activeExams: [record('Interrompida 1'), record('Interrompida 2')],
    history: [record('Histórico 1'), record('Histórico 2')],
    studyEvents: [{ title: 'Meta 1', date: '2027-05-01' }, { title: 'Meta 2', date: '2027-05-02' }]
  });
  ctx.applyLoadedDb(JSON.parse(JSON.stringify(raw)));
  assert.equal(ctx.db.activeExams.length, 2, 'hidratação não pode apagar sessões interrompidas sem ID');
  const ids = [ctx.db.activeExam, ...ctx.db.activeExams, ...ctx.db.history, ...ctx.db.studyEvents].map(r => r.id);
  assert.ok(ids.every(id => typeof id === 'string' && id.length > 0));
  assert.equal(new Set(ids).size, ids.length, 'identidades locais devem ser distintas');
  const loaded = JSON.stringify(ctx.serializeStudentState());
  ctx.applyLoadedDb(JSON.parse(JSON.stringify(raw)));
  assert.equal(JSON.stringify(ctx.serializeStudentState()), loaded, 'migração local deve ser determinística');
  ctx.rememberConfirmedMergeBase(raw, 4);
  assert.equal(ctx.mergeIndependentStudentVersions(ctx.serializeStudentState(), raw).ok, false,
    'reparação local não prova identidade histórica da base remota');
  // Idempotência também para registro legado contendo questão inválida convertida em PLACEHOLDER_Q
  const withInvalidQ = makeBaseState({ activeExam: { title: 'Legado Q inválida', questions: [{ broken: true }], answers: { 0: 'A' } } });
  ctx.applyLoadedDb(JSON.parse(JSON.stringify(withInvalidQ)));
  const firstPass = JSON.stringify(ctx.serializeStudentState());
  ctx.applyLoadedDb(JSON.parse(firstPass));
  assert.equal(JSON.stringify(ctx.serializeStudentState()), firstPass, 'PLACEHOLDER_Q deve ser idempotente após recarregamento');
});
