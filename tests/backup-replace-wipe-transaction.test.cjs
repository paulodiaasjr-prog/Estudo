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
  enunciado: 'Questão R05/R07',
  alternativas: { A: 'a', B: 'b', C: 'c', D: 'd', E: 'e' },
  gabarito: 'A',
  topico: 'Direito',
  dificuldade: 'Intermediária',
  pegadinha_fgv: '',
  comentario: ''
};

function makeEvent(id, title = 'Evento ' + id) {
  return {
    id,
    title,
    date: '2027-02-10',
    type: 'goal',
    completed: false,
    notes: '',
    createdAt: 100
  };
}

function makeFullState(overrides = {}) {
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

function createHarness(opts = {}) {
  const handlers = {};
  const elements = new Map();
  const storage = new Map();
  const toasts = [];
  const pills = [];
  const rpcCalls = [];
  const stopTimerEvents = [];
  const setItemObservations = [];
  let fileClicks = 0;
  let confirmResolver = null;
  let confirmCalls = 0;
  let quotaFail = Boolean(opts.quotaFail);
  let remoteRow = opts.remoteRow ?? null;
  let remoteSelectError = opts.remoteSelectError ?? null;
  let saveHandler = opts.saveHandler || (async (args) => ({ data: [{ ok: true, revision: args.p_expected_revision + 1 }], error: null }));
  let resolveHandler = opts.resolveHandler || (async (args) => ({
    data: [{ ok: true, revision: args.p_choice === 'cloud' ? args.p_expected_remote_revision : args.p_expected_remote_revision + 1, latest_data: args.p_final_data || args.p_local_data }],
    error: null
  }));

  const makeEl = (id) => {
    if (!elements.has(id)) {
      const classes = new Set(['hidden']);
      elements.set(id, {
        id,
        textContent: '',
        disabled: false,
        value: '',
        className: '',
        classList: {
          add: (c) => classes.add(c),
          remove: (c) => classes.delete(c),
          toggle: (c, force) => (force === undefined ? (classes.has(c) ? classes.delete(c) : classes.add(c)) : (force ? classes.add(c) : classes.delete(c))),
          contains: (c) => classes.has(c)
        },
        addEventListener: (_, fn) => { handlers[id] = fn; },
        click: () => { if (id === 'backupFileInput') fileClicks++; },
        focus: () => {}
      });
    }
    return elements.get(id);
  };

  const initialBank = [QUESTION];
  const initialState = makeFullState(opts.initialState || { studyEvents: [makeEvent('ev-base')] });
  const ownerId = opts.ownerId || 'user-a';
  const storageKey = 'estudo_student_cache_v1:' + ownerId;
  if (opts.initialCache) {
    storage.set(storageKey, JSON.stringify(opts.initialCache));
  } else {
    storage.set(storageKey, JSON.stringify({
      __estudoCache: true,
      revision: opts.stateRevision ?? 4,
      pending: false,
      data: initialState,
      syncConflict: null,
      savedAt: '2026-12-28T00:00:00.000Z'
    }));
  }

  const supabaseClient = {
    rpc: async (name, args) => {
      rpcCalls.push({ name, args: JSON.parse(JSON.stringify(args || {})) });
      if (name === 'get_estudo_state_snapshot') return { data: null, error: { code: 'PGRST202', status: 404, message: 'Could not find the function public.get_estudo_state_snapshot' } };
      if (name === 'save_estudo_state') return await saveHandler(args);
      if (name === 'resolve_estudo_sync_conflict_v2') return await resolveHandler(args);
      return { data: [], error: null };
    },
    from: (table) => ({
      select: () => ({
        eq: () => ({
          abortSignal() { return this; },
          maybeSingle: async () => {
            if (table === 'estudo_recovery_state') return { data: null, error: { code: 'PGRST205', status: 404, message: 'estudo_recovery_state not found' } };
            if (typeof remoteSelectError === 'function') return await remoteSelectError();
            if (remoteSelectError) return { data: null, error: remoteSelectError };
            const row = typeof remoteRow === 'function' ? await remoteRow() : remoteRow;
            return { data: row, error: null };
          }
        })
      })
    })
  };

  const ctx = {
    STORAGE_KEY: 'estudo_student_cache_v1',
    HAS_SUPABASE_SYNC: true,
    SRS_PRESETS: { default: [], intensive: [], longterm: [] },
    LETTERS: ['A', 'B', 'C', 'D', 'E'],
    MAX_STUDENT_STATE_BYTES: 8 * 1024 * 1024,
    WARN_STUDENT_STATE_BYTES: 6 * 1024 * 1024,
    syncCore,
    supabaseClient,
    activeUser: { id: ownerId, email: 'qa@example.test' },
    userStorageKey: storageKey,
    hydratedUserId: opts.hydratedUserId !== undefined ? opts.hydratedUserId : ownerId,
    authGeneration: 1,
    authMode: 'login',
    stateRevision: opts.stateRevision ?? 4,
    cloudReady: opts.cloudReady ?? true,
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
    restoreOperation: null,
    conflictResolutionOperation: null,
    backupImportMode: 'merge',
    quotaWarned: false,
    timerInterval: opts.timerActive ? 999 : null,
    timerPaused: false,
    db: { ...JSON.parse(JSON.stringify(initialState)), bank: initialBank },
    navigator: { onLine: true },
    normalizeDifficulty: () => 'Intermediária',
    escapeHtml: (s) => String(s || ''),
    $: makeEl,
    showToast: (msg) => toasts.push(msg),
    setSyncPill: (state, text) => pills.push({ state, text }),
    showConfirmModal: () => {
      confirmCalls++;
      return new Promise((resolve) => { confirmResolver = resolve; });
    },
    refreshCurrentView: () => {},
    showView: () => {},
    applyTheme: () => {},
    updateBankBadge: () => {},
    stopTimer: () => {
      stopTimerEvents.push({
        hadTimer: Boolean(ctx.timerInterval),
        activeExamId: ctx.db.activeExam?.id || null,
        studyEventsCount: ctx.db.studyEvents.length
      });
      ctx.timerInterval = null;
    },
    localStorage: {
      getItem: (key) => (storage.has(key) ? storage.get(key) : null),
      setItem: (key, value) => {
        setItemObservations.push({
          key,
          dbEventsDuringWrite: ctx.db.studyEvents.map((e) => e.id),
          timerActiveDuringWrite: Boolean(ctx.timerInterval),
          parsed: JSON.parse(value)
        });
        if (quotaFail) throw new Error('QuotaExceededError');
        storage.set(key, value);
      },
      removeItem: (key) => { storage.delete(key); }
    },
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
  const code = [
    // Incluir declaração de pendingManualSyncIntent caso exista no index.html
    html.includes('let pendingManualSyncIntent') ? 'let pendingManualSyncIntent = null;' : '',
    slice('    function sanitizeQuestion(', '    function bankStudyQuestionKey('),
    slice('    function buildLoadedStudentDb(', '    async function loadDb('),
    slice('    function scheduleCloudLoadRetry(', '    async function loadVersionHistory('),
    slice('    async function loadFromCloud(', '    window.addEventListener(\'beforeunload\''),
    slice("      const bfi = $('backupFileInput');", '      // Keyboard Shortcuts')
  ].join('\n');
  vm.runInContext(code, ctx);

  if (opts.withMergeBase !== false) {
    ctx.rememberConfirmedMergeBase(initialState, ctx.stateRevision);
  }

  return {
    ctx,
    handlers,
    storage,
    storageKey,
    toasts,
    pills,
    rpcCalls,
    stopTimerEvents,
    setItemObservations,
    initialBank,
    el: makeEl,
    getCache: () => (storage.has(storageKey) ? JSON.parse(storage.get(storageKey)) : null),
    getFileClicks: () => fileClicks,
    getConfirmCalls: () => confirmCalls,
    confirm: (answer = true) => { const r = confirmResolver; confirmResolver = null; r(answer); },
    setQuotaFail: (flag) => { quotaFail = flag; },
    setRemoteRow: (row) => { remoteRow = row; },
    setRemoteSelectError: (err) => { remoteSelectError = err; },
    setSaveHandler: (fn) => { saveHandler = fn; },
    setResolveHandler: (fn) => { resolveHandler = fn; },
    chooseReplace: async () => {
      const p = handlers.btnImportBackupReplace();
      if (confirmResolver) {
        const r = confirmResolver;
        confirmResolver = null;
        r(true);
      }
      await p;
    },
    uploadFile: async (value) => {
      await handlers.backupFileInput({
        target: { files: [{ size: JSON.stringify(value).length, text: async () => JSON.stringify(value) }] }
      });
    },
    flushMicrotasks: async () => {
      for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r));
    }
  };
}

// ======================== R-05: Substituição de backup ========================

test('R-05: substituição de backup diante de alteração concorrente independente em outro dispositivo bloqueia auto-merge e exige escolha explícita', async () => {
  const remoteState = makeFullState({
    updatedAt: 250,
    studyEvents: [makeEvent('ev-base'), makeEvent('ev-other-device', 'Alteração outro dispositivo')]
  });
  const t = createHarness({
    stateRevision: 4,
    initialState: { studyEvents: [makeEvent('ev-base')] },
    remoteRow: { data: remoteState, revision: 5, updated_at: '2026-12-28T00:05:00.000Z' },
    saveHandler: async () => ({ data: [{ ok: false, stale: true, revision: 5 }], error: null })
  });

  const backupState = makeFullState({
    updatedAt: 50,
    studyEvents: [makeEvent('ev-backup', 'Estado do backup')]
  });
  await t.chooseReplace();
  await t.uploadFile(backupState);
  await t.flushMicrotasks();

  assert.equal(t.rpcCalls.filter((c) => c.name === 'save_estudo_state').length, 1);
  assert.equal(
    t.rpcCalls.filter((c) => c.name === 'resolve_estudo_sync_conflict_v2').length,
    0,
    'substituição de backup jamais pode disparar mesclagem automática (resolve_estudo_sync_conflict_v2)'
  );
  assert.ok(t.ctx.pendingSyncConflict, 'deve abrir conflito explícito');
  assert.equal(t.ctx.pendingSyncConflict.manualOnly, true, 'conflito de substituição deliberada deve ser manualOnly=true');
  assert.equal(t.ctx.pendingSyncConflict.canResolve, true, 'usuário deve poder escolher explicitamente');
  assert.equal(t.ctx.pendingSyncConflict.remoteRevision, 5);
  assert.equal(t.ctx.db.studyEvents.map((e) => e.id).join(','), 'ev-backup', 'estado substituído em memória deve permanecer preservado');
});

test('R-05: intenção de substituição sobrevive a falha de rede (503), gravação de cache, recarregamento e conflito posterior', async () => {
  const backupState = makeFullState({
    updatedAt: 50,
    studyEvents: [makeEvent('ev-backup', 'Backup para retentativa')]
  });

  // 1) Falha de rede 503 durante o push da substituição
  const t1 = createHarness({
    stateRevision: 4,
    initialState: { studyEvents: [makeEvent('ev-base')] },
    saveHandler: async () => ({ data: null, error: Object.assign(new Error('503 Service Unavailable'), { status: 503 }) })
  });
  await t1.chooseReplace();
  await t1.uploadFile(backupState);
  await t1.flushMicrotasks();

  // Simula novo writeLocalNow (ex.: visibilitychange / flush) antes do reload
  t1.ctx.writeLocalNow();
  const persistedAfterFailure = t1.getCache();
  assert.equal(persistedAfterFailure.pending, true);
  assert.equal(persistedAfterFailure.revision, 4);
  assert.equal(persistedAfterFailure.manualSyncIntent, 'replace', 'cache deve preservar a intenção de substituição após falha de rede e writeLocalNow');

  // 2) Simula recarregamento com nuvem AINDA na rev 4, mas durante o reenvio outro dispositivo avança para rev 5
  const remoteRev4 = makeFullState({ updatedAt: 100, studyEvents: [makeEvent('ev-base')] });
  const remoteRev5 = makeFullState({ updatedAt: 300, studyEvents: [makeEvent('ev-base'), makeEvent('ev-concurrent')] });
  let reads = 0;
  const t2 = createHarness({
    stateRevision: 0,
    cloudReady: false,
    hydratedUserId: null,
    withMergeBase: false,
    initialCache: persistedAfterFailure,
    remoteRow: () => (++reads === 1
      ? { data: remoteRev4, revision: 4, updated_at: '2026-12-28T00:00:00.000Z' }
      : { data: remoteRev5, revision: 5, updated_at: '2026-12-28T00:05:00.000Z' }),
    saveHandler: async () => ({ data: [{ ok: false, stale: true, revision: 5 }], error: null })
  });

  await t2.ctx.loadFromCloud({ authGeneration: 1 });
  await t2.flushMicrotasks();

  assert.equal(t2.rpcCalls.filter((c) => c.name === 'save_estudo_state').length, 1, 'deve retentar substituição quando GET vê rev 4 igual');
  assert.equal(
    t2.rpcCalls.filter((c) => c.name === 'resolve_estudo_sync_conflict_v2').length,
    0,
    'após reload, substituição pendente não pode fazer auto-merge ao encontrar rev concorrente'
  );
  assert.equal(t2.ctx.pendingSyncConflict?.manualOnly, true, 'manualOnly deve ser preservado após recarregamento');
});

test('R-05: resposta de rede perdida após commit no servidor (resultado incerto) exige escolha explícita ao recarregar', async () => {
  const backupState = makeFullState({
    updatedAt: 50,
    studyEvents: [makeEvent('ev-backup', 'Backup commitado com resposta perdida')]
  });

  // Falha de rede no cliente (mesmo que o servidor tenha comitado rev 5)
  const t1 = createHarness({
    stateRevision: 4,
    initialState: { studyEvents: [makeEvent('ev-base')] },
    saveHandler: async () => ({ data: null, error: new Error('Failed to fetch') })
  });
  await t1.chooseReplace();
  await t1.uploadFile(backupState);
  await t1.flushMicrotasks();
  const cached = t1.getCache();
  assert.equal(cached.manualSyncIntent, 'replace');

  // Recarregamento encontra servidor já na rev 5 (resultado incerto: próprio commit ou outro dispositivo)
  const t2 = createHarness({
    stateRevision: 0,
    cloudReady: false,
    hydratedUserId: null,
    withMergeBase: false,
    initialCache: cached,
    remoteRow: { data: backupState, revision: 5, updated_at: '2026-12-28T00:06:00.000Z' }
  });
  await t2.ctx.loadFromCloud({ authGeneration: 1 });
  await t2.flushMicrotasks();

  assert.equal(t2.rpcCalls.filter((c) => c.name === 'save_estudo_state').length, 0);
  assert.equal(t2.rpcCalls.filter((c) => c.name === 'resolve_estudo_sync_conflict_v2').length, 0);
  assert.equal(t2.ctx.pendingSyncConflict?.manualOnly, true, 'revisão remota divergente com replace pendente exige escolha manual');
  assert.equal(t2.ctx.pendingSyncConflict?.canResolve, true);
});

test('R-05: stale com falha na leitura remota preserva manualOnly e bloqueia escolha até nova consulta', async () => {
  const t = createHarness({
    stateRevision: 4,
    initialState: { studyEvents: [makeEvent('ev-base')] },
    remoteSelectError: new Error('network down'),
    saveHandler: async () => ({ data: [{ ok: false, stale: true, revision: 5 }], error: null })
  });

  await t.chooseReplace();
  await t.uploadFile(makeFullState({ updatedAt: 50, studyEvents: [makeEvent('ev-backup')] }));
  await t.flushMicrotasks();

  assert.equal(t.ctx.pendingSyncConflict?.manualOnly, true);
  assert.equal(t.ctx.pendingSyncConflict?.canResolve, false);

  // Agora a leitura remota volta com revisão 5 independente: retryPendingSyncConflict mantém manualOnly=true e não faz auto-merge
  t.setRemoteSelectError(null);
  t.setRemoteRow({
    data: makeFullState({ updatedAt: 250, studyEvents: [makeEvent('ev-base'), makeEvent('ev-cloud')] }),
    revision: 5,
    updated_at: '2026-12-28T00:05:00.000Z'
  });
  await t.ctx.retryPendingSyncConflict();
  await t.flushMicrotasks();

  assert.equal(t.ctx.pendingSyncConflict?.manualOnly, true);
  assert.equal(t.ctx.pendingSyncConflict?.canResolve, true);
  assert.equal(t.rpcCalls.filter((c) => c.name === 'resolve_estudo_sync_conflict_v2').length, 0);
});

test('R-05: substituição de backup encerra o cronômetro da sessão anterior antes da troca efetiva (e não o encerra se o cache falhar)', async () => {
  const activeExam = {
    id: 'exam-running',
    title: 'Simulado ativo',
    mode: 'estudo',
    timerType: 'up',
    countdownSec: 3600,
    hideDifficulty: false,
    questions: [QUESTION],
    currentIndex: 0,
    answers: {},
    confirmed: {},
    eliminated: {},
    flagged: {},
    certainty: {},
    notes: {},
    errorCauses: {},
    timePerQ: { 0: 15 },
    elapsedSec: 15,
    startedAt: '2026-12-28T00:00:00.000Z',
    finishedAt: null
  };

  // 1) Falha de quota não pode encerrar timer nem alterar db
  const tFail = createHarness({
    timerActive: true,
    quotaFail: true,
    initialState: { activeExam, studyEvents: [makeEvent('ev-old')] }
  });
  await tFail.chooseReplace();
  await tFail.uploadFile(makeFullState({ studyEvents: [makeEvent('ev-new')] }));
  assert.equal(tFail.stopTimerEvents.length, 0, 'falha de quota não deve parar cronômetro da sessão preservada');
  assert.equal(tFail.ctx.timerInterval, 999);
  assert.equal(tFail.ctx.db.activeExam.id, 'exam-running');

  // 2) Sucesso deve chamar stopTimer() ANTES de substituir db
  const tOk = createHarness({
    timerActive: true,
    initialState: { activeExam, studyEvents: [makeEvent('ev-old')] }
  });
  await tOk.chooseReplace();
  await tOk.uploadFile(makeFullState({ studyEvents: [makeEvent('ev-new')] }));
  assert.equal(tOk.stopTimerEvents.length, 1, 'substituição deve encerrar o cronômetro ativo');
  assert.equal(tOk.stopTimerEvents[0].activeExamId, 'exam-running', 'stopTimer deve ocorrer antes da troca de db');
  assert.equal(tOk.ctx.timerInterval, null);
  assert.equal(tOk.ctx.db.activeExam, null);
  assert.equal(tOk.ctx.db.studyEvents[0].id, 'ev-new');
});

test('R-05 (regressão): fluxos normais continuam realizando mesclagem automática de alterações independentes', async () => {
  const remoteState = makeFullState({
    updatedAt: 250,
    studyEvents: [makeEvent('ev-base'), makeEvent('ev-cloud')]
  });
  const t = createHarness({
    stateRevision: 4,
    initialState: { studyEvents: [makeEvent('ev-base')] },
    remoteRow: { data: remoteState, revision: 5, updated_at: '2026-12-28T00:05:00.000Z' },
    saveHandler: async () => ({ data: [{ ok: false, stale: true, revision: 5 }], error: null })
  });

  // Edição normal no dispositivo A (não é substituição nem wipe)
  t.ctx.db.studyEvents.push(makeEvent('ev-local'));
  t.ctx.persistDb(true);
  await t.flushMicrotasks();

  const merges = t.rpcCalls.filter((c) => c.name === 'resolve_estudo_sync_conflict_v2');
  assert.equal(merges.length, 1, 'edição normal independente deve continuar mesclando automaticamente');
  assert.equal(merges[0].args.p_choice, 'merged');
  const mergedIds = merges[0].args.p_final_data.studyEvents.map((e) => e.id).sort();
  assert.deepEqual(mergedIds, ['ev-base', 'ev-cloud', 'ev-local']);
});

// ======================== R-07: Exclusão transacional (btnWipeAll) ========================

test('R-07: btnWipeAll revalida mutação de conteúdo/snapshot, revisão, pendência e operações em andamento após a confirmação', async () => {
  const mutations = [
    { name: 'mutação direta no snapshot (sem mudar updatedAt)', apply: (t) => { t.ctx.db.studyEvents.push(makeEvent('ev-during-confirm')); } },
    { name: 'mudança de updatedAt', apply: (t) => { t.ctx.db.updatedAt += 5; } },
    { name: 'mudança de stateRevision', apply: (t) => { t.ctx.stateRevision = 5; } },
    { name: 'hasPendingCloudSync=true', apply: (t) => { t.ctx.hasPendingCloudSync = true; } },
    { name: 'saveInFlight=true', apply: (t) => { t.ctx.saveInFlight = true; } },
    { name: 'saveInFlightPromise ativo', apply: (t) => { t.ctx.saveInFlightPromise = Promise.resolve(); } },
    { name: 'conflictResolutionOperation ativo', apply: (t) => { t.ctx.conflictResolutionOperation = { phase: 'rpc' }; } },
    { name: 'troca de identidade', apply: (t) => { t.ctx.activeUser = { id: 'user-b' }; } },
    { name: 'mudança de authGeneration', apply: (t) => { t.ctx.authGeneration += 1; } }
  ];

  for (const m of mutations) {
    const t = createHarness({ stateRevision: 4, initialState: { studyEvents: [makeEvent('ev-keep')] } });
    const cacheBefore = JSON.stringify(t.getCache());
    const pendingWipe = t.handlers.btnWipeAll();
    m.apply(t);
    t.confirm(true);
    await pendingWipe;
    await t.flushMicrotasks();

    assert.equal(t.ctx.db.studyEvents.some((e) => e.id === 'ev-keep'), true, `dados foram apagados indevidamente em: ${m.name}`);
    assert.equal(JSON.stringify(t.getCache()), cacheBefore, `cache foi modificado indevidamente em: ${m.name}`);
    assert.equal(t.rpcCalls.length, 0, `RPC não pode ser enviada em: ${m.name}`);
  }
});

test('R-07: btnWipeAll e btnImportBackupReplace bloqueiam início quando já há sincronização pendente ou em andamento', async () => {
  for (const flag of [{ hasPendingCloudSync: true }, { saveInFlight: true }, { saveInFlightPromise: Promise.resolve() }, { conflictResolutionOperation: { phase: 'rpc' } }]) {
    const t = createHarness();
    Object.assign(t.ctx, flag);
    const pWipe = t.handlers.btnWipeAll();
    if (t.getConfirmCalls() > 0) t.confirm(false);
    await pWipe;
    const pReplace = t.handlers.btnImportBackupReplace();
    if (t.getConfirmCalls() > 0) t.confirm(false);
    await pReplace;
    assert.equal(t.getConfirmCalls(), 0, 'não deve abrir confirmação com operação pendente/em andamento');
    assert.equal(t.rpcCalls.length, 0);
  }
});

test('R-07: falha de armazenamento (quota) no btnWipeAll aborta sem apagar memória, cache anterior ou enviar RPC', async () => {
  const t = createHarness({
    quotaFail: true,
    timerActive: true,
    initialState: {
      theme: 'light',
      srsConfig: { preset: 'intensive', batchLimit: 25, includeUncertain: false },
      studyEvents: [makeEvent('ev-keep')]
    }
  });
  const cacheBefore = JSON.stringify(t.getCache());
  const dbBefore = JSON.stringify(t.ctx.db);

  const pendingWipe = t.handlers.btnWipeAll();
  t.confirm(true);
  await pendingWipe;
  await t.flushMicrotasks();

  assert.equal(JSON.stringify(t.ctx.db), dbBefore, 'memória não pode ser apagada quando o cache falha por quota');
  assert.equal(JSON.stringify(t.getCache()), cacheBefore, 'cache anterior deve permanecer intacto');
  assert.equal(t.ctx.hasPendingCloudSync, false, 'não deve marcar pendência após abortar por quota');
  assert.equal(t.rpcCalls.length, 0, 'nenhuma RPC de exclusão pode ser enviada quando o cache falha');
  assert.equal(t.stopTimerEvents.length, 0, 'cronômetro não deve ser encerrado quando wipe aborta');
  assert.match(t.toasts.at(-1) || '', /não aplicada|cache|Quota/i);
});

test('R-07: btnWipeAll grava candidato no cache ANTES de alterar memória ou enviar RPC, encerra timer e preserva tema, srsConfig e biblioteca', async () => {
  const activeExam = {
    id: 'exam-before-wipe',
    title: 'Prova',
    mode: 'estudo',
    timerType: 'up',
    countdownSec: 3600,
    hideDifficulty: false,
    questions: [QUESTION],
    currentIndex: 0,
    answers: { 0: 'A' },
    confirmed: {},
    eliminated: {},
    flagged: {},
    certainty: {},
    notes: {},
    errorCauses: {},
    timePerQ: { 0: 10 },
    elapsedSec: 10,
    startedAt: '2026-12-28T00:00:00.000Z',
    finishedAt: null
  };
  const t = createHarness({
    stateRevision: 4,
    timerActive: true,
    initialState: {
      theme: 'light',
      srsConfig: { preset: 'intensive', batchLimit: 25, includeUncertain: false },
      activeExam,
      studyEvents: [makeEvent('ev-wipe')],
      srs: { q1: { streak: 2, wrongCount: 0, reviewsDone: 2, intervalDays: 6, lastReviewedAt: 10, nextReviewAt: 20, mastered: false } },
      bankStudy: { favorites: { q1: { updatedAt: 10 } }, review: {}, consulted: {}, errorArchive: {} }
    }
  });

  const pendingWipe = t.handlers.btnWipeAll();
  t.confirm(true);
  await pendingWipe;
  await t.flushMicrotasks();

  // 1) Primeira escrita no cache aconteceu ANTES de mutar db em memória
  assert.ok(t.setItemObservations.length >= 1);
  const firstWrite = t.setItemObservations[0];
  assert.deepEqual(firstWrite.dbEventsDuringWrite, ['ev-wipe'], 'cache deve ser gravado antes de limpar db em memória');
  assert.equal(firstWrite.parsed.pending, true);
  assert.equal(firstWrite.parsed.revision, 4);
  assert.equal(firstWrite.parsed.manualSyncIntent, 'wipe');
  assert.deepEqual(firstWrite.parsed.data.studyEvents, []);
  assert.equal(firstWrite.parsed.data.theme, 'light');
  assert.deepEqual(firstWrite.parsed.data.srsConfig, { preset: 'intensive', batchLimit: 25, includeUncertain: false });
  assert.equal(firstWrite.parsed.data.bank, undefined, 'biblioteca compartilhada não entra no payload pessoal');

  // 2) Cronômetro encerrado antes de trocar db
  assert.equal(t.stopTimerEvents.length, 1);
  assert.equal(t.stopTimerEvents[0].activeExamId, 'exam-before-wipe');

  // 3) Estado final em memória e no servidor
  assert.deepEqual(JSON.parse(JSON.stringify(t.ctx.db.studyEvents)), []);
  assert.deepEqual(JSON.parse(JSON.stringify(t.ctx.db.history)), []);
  assert.equal(t.ctx.db.activeExam, null);
  assert.deepEqual(JSON.parse(JSON.stringify(t.ctx.db.srs)), {});
  assert.equal(t.ctx.db.theme, 'light');
  assert.deepEqual(JSON.parse(JSON.stringify(t.ctx.db.srsConfig)), { preset: 'intensive', batchLimit: 25, includeUncertain: false });
  assert.equal(t.ctx.db.bank, t.initialBank, 'biblioteca compartilhada deve ser preservada');
  assert.equal(t.rpcCalls.filter((c) => c.name === 'save_estudo_state').length, 1);
  assert.equal(t.ctx.stateRevision, 5);
  assert.equal(t.getCache().manualSyncIntent, undefined, 'após ACK remoto, marcador manualSyncIntent deve ser limpo');
});

test('R-07: exclusão deliberada (btnWipeAll) diante de alteração concorrente ou falha de rede + reload impede mesclagem automática', async () => {
  const remoteState = makeFullState({
    updatedAt: 300,
    studyEvents: [makeEvent('ev-base'), makeEvent('ev-new-other-device')]
  });

  // 1) Conflito direto no push do wipe
  const t1 = createHarness({
    stateRevision: 4,
    initialState: { studyEvents: [makeEvent('ev-base')] },
    remoteRow: { data: remoteState, revision: 5, updated_at: '2026-12-28T00:05:00.000Z' },
    saveHandler: async () => ({ data: [{ ok: false, stale: true, revision: 5 }], error: null })
  });
  const wipe1 = t1.handlers.btnWipeAll();
  t1.confirm(true);
  await wipe1;
  await t1.flushMicrotasks();

  assert.equal(t1.rpcCalls.filter((c) => c.name === 'resolve_estudo_sync_conflict_v2').length, 0, 'wipe jamais pode acionar mesclagem automática');
  assert.equal(t1.ctx.pendingSyncConflict?.manualOnly, true, 'conflito após wipe exige escolha manual');
  assert.equal(t1.ctx.pendingSyncConflict?.canResolve, true);
  assert.deepEqual(JSON.parse(JSON.stringify(t1.ctx.db.studyEvents)), [], 'candidato de wipe continua preservado em memória até escolha');

  // 2) Falha de rede no wipe seguida de recarregamento quando nuvem avançou para rev 5
  const t2 = createHarness({
    stateRevision: 4,
    initialState: { studyEvents: [makeEvent('ev-base')] },
    saveHandler: async () => ({ data: null, error: Object.assign(new Error('503'), { status: 503 }) })
  });
  const wipe2 = t2.handlers.btnWipeAll();
  t2.confirm(true);
  await wipe2;
  await t2.flushMicrotasks();

  const cachedAfterFail = t2.getCache();
  assert.equal(cachedAfterFail.manualSyncIntent, 'wipe');

  const t3 = createHarness({
    stateRevision: 0,
    cloudReady: false,
    hydratedUserId: null,
    withMergeBase: false,
    initialCache: cachedAfterFail,
    remoteRow: { data: remoteState, revision: 5, updated_at: '2026-12-28T00:05:00.000Z' }
  });
  await t3.ctx.loadFromCloud({ authGeneration: 1 });
  await t3.flushMicrotasks();

  assert.equal(t3.rpcCalls.filter((c) => c.name === 'resolve_estudo_sync_conflict_v2').length, 0);
  assert.equal(t3.ctx.pendingSyncConflict?.manualOnly, true);
  assert.equal(t3.ctx.pendingSyncConflict?.canResolve, true);
});

test('R-05 (regressão pós-ACK): após confirmação remota da substituição, edições normais posteriores retomam mesclagem automática 3-way', async () => {
  const backupState = makeFullState({
    updatedAt: 50,
    studyEvents: [makeEvent('ev-backup')]
  });
  const t = createHarness({
    stateRevision: 4,
    initialState: { studyEvents: [makeEvent('ev-base')] },
    saveHandler: async (args) => ({ data: [{ ok: true, revision: args.p_expected_revision + 1 }], error: null })
  });

  // 1) Substituição confirmada na rev 5
  await t.chooseReplace();
  await t.uploadFile(backupState);
  await t.flushMicrotasks();
  assert.equal(t.ctx.stateRevision, 5);
  assert.equal(t.getCache().manualSyncIntent, undefined);

  // 2) Edição normal posterior sobre rev 5 conflita com adição independente em outro dispositivo (rev 6)
  const remoteRev6 = makeFullState({
    updatedAt: 400,
    studyEvents: [makeEvent('ev-backup'), makeEvent('ev-other-after-ack')]
  });
  t.setRemoteRow({ data: remoteRev6, revision: 6, updated_at: '2026-12-28T00:10:00.000Z' });
  t.setSaveHandler(async () => ({ data: [{ ok: false, stale: true, revision: 6 }], error: null }));

  t.ctx.db.studyEvents.push(makeEvent('ev-local-after-ack'));
  t.ctx.persistDb(true);
  await t.flushMicrotasks();

  const merges = t.rpcCalls.filter((c) => c.name === 'resolve_estudo_sync_conflict_v2');
  assert.equal(merges.length, 1, 'edição normal posterior à confirmação da substituição deve voltar a mesclar automaticamente');
  assert.equal(merges[0].args.p_choice, 'merged');
  const mergedIds = merges[0].args.p_final_data.studyEvents.map((e) => e.id).sort();
  assert.deepEqual(mergedIds, ['ev-backup', 'ev-local-after-ack', 'ev-other-after-ack']);
});

test('R-05/R-07: edição local durante loadFromCloudOnce com manualSyncIntent pendente preserva intenção e bloqueia auto-merge', async () => {
  let releaseGet;
  const cachedReplace = {
    __estudoCache: true,
    revision: 4,
    pending: true,
    manualSyncIntent: 'replace',
    data: makeFullState({ updatedAt: 120, studyEvents: [makeEvent('ev-backup')] }),
    syncConflict: null,
    savedAt: '2026-12-28T00:01:00.000Z'
  };
  const t = createHarness({
    stateRevision: 4,
    cloudReady: false,
    hydratedUserId: 'user-a',
    withMergeBase: false,
    initialState: { updatedAt: 120, studyEvents: [makeEvent('ev-backup')] },
    initialCache: cachedReplace,
    remoteRow: () => new Promise((resolve) => { releaseGet = resolve; })
  });

  const loading = t.ctx.loadFromCloud({ authGeneration: 1 });
  await t.flushMicrotasks();
  // Edição local durante o GET inicial
  t.ctx.db.studyEvents.push(makeEvent('ev-edited-during-get'));
  t.ctx.db.updatedAt += 10;
  releaseGet({
    data: makeFullState({ updatedAt: 300, studyEvents: [makeEvent('ev-base'), makeEvent('ev-remote')] }),
    revision: 5,
    updated_at: '2026-12-28T00:05:00.000Z'
  });
  await loading;
  await t.flushMicrotasks();

  assert.equal(t.rpcCalls.filter((c) => c.name === 'resolve_estudo_sync_conflict_v2').length, 0);
  assert.equal(t.ctx.pendingSyncConflict?.manualOnly, true, 'edição durante GET com manualSyncIntent não pode rebaixar manualOnly');
  assert.equal(t.ctx.db.studyEvents.some((e) => e.id === 'ev-edited-during-get'), true, 'edição feita durante GET deve ser preservada');
});

