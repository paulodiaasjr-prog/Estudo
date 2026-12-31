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
  bankId: 'q-lib-1',
  enunciado: 'Questão Biblioteca R11',
  alternativas: { A: 'a', B: 'b', C: 'c', D: 'd', E: 'e' },
  gabarito: 'A',
  topico: 'Direito',
  dificuldade: 'Intermediária',
  pegadinha_fgv: '',
  comentario: '',
  origin: 'Caderno QA'
};

function makeEvent(id, title = 'Evento ' + id) {
  return {
    id,
    title,
    date: '2027-04-10',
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
  const authGates = [];
  let confirmResolver = null;
  let quotaFailPersonal = Boolean(opts.quotaFailPersonal);
  let quotaFailLibrary = Boolean(opts.quotaFailLibrary);
  let maxStorageBytes = opts.maxStorageBytes ?? Infinity;
  let remoteRow = opts.remoteRow ?? null;
  let libraryRows = opts.libraryRows ?? [];
  let libraryError = opts.libraryError ?? null;
  let saveHandler = opts.saveHandler || (async (args) => ({ data: [{ ok: true, revision: args.p_expected_revision + 1 }], error: null }));
  let resolveHandler = opts.resolveHandler || (async (args) => ({
    data: [{
      ok: true,
      revision: args.p_choice === 'cloud' ? args.p_expected_remote_revision : args.p_expected_remote_revision + 1,
      latest_data: args.p_final_data || args.p_local_data
    }],
    error: null
  }));
  let restoreHandler = opts.restoreHandler || (async (args) => ({
    data: [{ ok: true, revision: args.p_expected_revision + 1, state_data: makeFullState({ studyEvents: [makeEvent('ev-restored')] }) }],
    error: null
  }));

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
        addEventListener: (_, fn) => { handlers[id] = fn; },
        click: () => {},
        focus: () => {},
        closest: () => ({ classList: { toggle: () => {} } }),
        removeAttribute: () => {}
      });
    }
    return elements.get(id);
  };

  const appShell = makeEl('__appShell');
  const ownerId = opts.ownerId || 'user-a';
  const storageKey = 'estudo_student_cache_v1:' + ownerId;
  const initialState = makeFullState(opts.initialState || { studyEvents: [makeEvent('ev-base')] });

  if (opts.seedStorage) {
    for (const [k, v] of Object.entries(opts.seedStorage)) {
      storage.set(k, typeof v === 'string' ? v : JSON.stringify(v));
    }
  }
  if (opts.initialCache !== undefined) {
    if (opts.initialCache !== null) storage.set(storageKey, JSON.stringify(opts.initialCache));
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

  const totalBytesWith = (key, value) => {
    let total = 0;
    for (const [k, v] of storage.entries()) {
      if (k !== key) total += k.length + v.length;
    }
    return total + key.length + value.length;
  };

  const supabaseClient = {
    rpc: async (name, args) => {
      rpcCalls.push({ name, args: JSON.parse(JSON.stringify(args || {})) });
      if (name === 'get_estudo_state_snapshot') return { data: null, error: { code: 'PGRST202', status: 404, message: 'Could not find the function public.get_estudo_state_snapshot' } };
      if (name === 'save_estudo_state') return await saveHandler(args);
      if (name === 'resolve_estudo_sync_conflict_v2') return await resolveHandler(args);
      if (name === 'restore_estudo_state_version') return await restoreHandler(args);
      if (name === 'get_estudo_questions') {
        if (libraryError) return { data: null, error: libraryError };
        const offset = Number(args?.p_offset) || 0;
        const limit = Number(args?.p_limit) || 1000;
        return { data: libraryRows.slice(offset, offset + limit), error: null };
      }
      if (name === 'is_estudo_admin') return { data: false, error: null };
      if (name === 'get_estudo_state_versions') return { data: [], error: null };
      return { data: [], error: null };
    },
    from: () => ({
      select: () => ({
        eq: () => ({
          abortSignal() { return this; },
          maybeSingle: async () => {
            if (opts.remoteError) return { data: null, error: opts.remoteError };
            const row = typeof remoteRow === 'function' ? await remoteRow() : remoteRow;
            return { data: row, error: null };
          }
        })
      })
    }),
    auth: {
      signOut: async () => ({ error: null })
    }
  };

  const ctx = {
    STORAGE_KEY: 'estudo_student_cache_v1',
    libraryCacheKey: 'estudo_library_cache_v1',
    HAS_SUPABASE_SYNC: true,
    SRS_PRESETS: { default: [], intensive: [], longterm: [] },
    LETTERS: ['A', 'B', 'C', 'D', 'E'],
    MAX_STUDENT_STATE_BYTES: 8 * 1024 * 1024,
    WARN_STUDENT_STATE_BYTES: 6 * 1024 * 1024,
    syncCore,
    supabaseClient,
    activeUser: { id: ownerId, email: ownerId + '@example.test' },
    userStorageKey: storageKey,
    hydratedUserId: opts.hydratedUserId !== undefined ? opts.hydratedUserId : ownerId,
    authGeneration: 1,
    authMode: 'login',
    authPendingCount: 0,
    authQueue: Promise.resolve(),
    isAdmin: false,
    adminStatusConfirmed: false,
    currentView: 'home',
    currentResultId: null,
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
    versionHistoryRequest: 0,
    backupImportMode: 'merge',
    quotaWarned: false,
    timerInterval: null,
    timerPaused: false,
    db: { ...JSON.parse(JSON.stringify(initialState)), bank: opts.initialBank ? [...opts.initialBank] : [QUESTION] },
    navigator: { onLine: opts.onLine !== undefined ? opts.onLine : true },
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
    showToast: (msg) => toasts.push(msg),
    setSyncPill: (state, text) => {
      pills.push({ state, text });
      makeEl('syncStatus').textContent = text;
    },
    showConfirmModal: () => new Promise((resolve) => { confirmResolver = resolve; }),
    refreshCurrentView: () => {},
    showView: (v) => { ctx.currentView = v; },
    applyTheme: () => {},
    updateSrsBadge: () => {},
    stopTimer: () => { ctx.timerInterval = null; },
    localStorage: {
      getItem: (key) => (storage.has(key) ? storage.get(key) : null),
      setItem: (key, value) => {
        const str = String(value);
        if (quotaFailPersonal && key.startsWith('estudo_student_cache_v1:')) {
          throw new Error('QuotaExceededError');
        }
        if (quotaFailLibrary && key === 'estudo_library_cache_v1') {
          throw new Error('QuotaExceededError');
        }
        if (totalBytesWith(key, str) > maxStorageBytes) {
          throw new Error('QuotaExceededError');
        }
        storage.set(key, str);
      },
      removeItem: (key) => { storage.delete(key); }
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
  const code = [
    html.includes('let pendingManualSyncIntent') ? 'let pendingManualSyncIntent = null;' : '',
    html.includes('let libraryLoaded') ? 'let libraryLoaded = false;' : '',
    html.includes('const MAX_LIBRARY_CACHE_BYTES') ? 'const MAX_LIBRARY_CACHE_BYTES = 2 * 1024 * 1024;' : '',
    slice('    function sanitizeQuestion(', '    function bankStudyQuestionKey('),
    slice('    function buildLoadedStudentDb(', '    async function loadDb('),
    slice('    function scheduleCloudLoadRetry(', '    window.addEventListener(\'beforeunload\''),
    slice('    function refreshAdminStatusOnReconnect(', '    window.addEventListener(\'online\''),
    slice('    function applyTheme(', '    async function initializeAuthentication('),
    slice('    function handleAuthSession(', '    async function submitAuthForm('),
    slice('    async function signOutUser(', '    function renderAdminView('),
    slice("      const bfi = $('backupFileInput');", '      // Keyboard Shortcuts')
  ].join('\n');
  vm.runInContext(code, ctx);

  const origShowAuthGate = ctx.showAuthGate;
  ctx.showAuthGate = (msg = '') => {
    authGates.push(msg);
    return origShowAuthGate(msg);
  };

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
    authGates,
    appShell,
    el: makeEl,
    getCache: (uid = ownerId) => {
      const k = 'estudo_student_cache_v1:' + uid;
      return storage.has(k) ? JSON.parse(storage.get(k)) : null;
    },
    confirm: (answer = true) => { const r = confirmResolver; confirmResolver = null; r(answer); },
    setQuotaFailPersonal: (v) => { quotaFailPersonal = v; },
    setQuotaFailLibrary: (v) => { quotaFailLibrary = v; },
    setLibraryError: (e) => { libraryError = e; },
    setLibraryRows: (rows) => { libraryRows = rows; },
    setRemoteRow: (row) => { remoteRow = row; },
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

// ======================== R-06: Quota segura e preservação de cache pós-ACK ========================

test('R-06: falha de quota em writeLocalNow e commitBackupCandidate libera apenas cache derivável da biblioteca/legado e preserva cache pendente de outra conta', async () => {
  const otherUserCache = {
    __estudoCache: true,
    revision: 2,
    pending: true,
    data: makeFullState({ studyEvents: [makeEvent('ev-user-b-pending')] }),
    syncConflict: null,
    savedAt: '2026-12-28T00:00:00.000Z'
  };
  const bigLibrary = JSON.stringify({ savedAt: Date.now(), bank: [{ enunciado: 'X'.repeat(3000) }] });
  const t = createHarness({
    maxStorageBytes: 3600,
    seedStorage: {
      estudo_library_cache_v1: bigLibrary,
      estudo_student_cache_v1: '{"legacy":"x"}',
      'estudo_student_cache_v1:user-b': otherUserCache
    }
  });

  // 1) writeLocalNow() recupera espaço liberando apenas libraryCacheKey e STORAGE_KEY legado
  t.ctx.db.studyEvents.push(makeEvent('ev-local-after-reclaim'));
  t.ctx.hasPendingCloudSync = true;
  const saved = t.ctx.writeLocalNow();
  assert.equal(saved, true, 'writeLocalNow deve recuperar espaço liberando cache derivável da biblioteca');
  assert.equal(t.storage.has('estudo_library_cache_v1'), false, 'cache derivável da biblioteca deve ser liberado sob quota');
  assert.equal(t.storage.has('estudo_student_cache_v1'), false, 'chave legada deve ser liberada sob quota');
  assert.deepEqual(t.getCache('user-b'), otherUserCache, 'cache pendente de outra conta jamais pode ser removido sob quota');
  assert.equal(t.getCache('user-a').data.studyEvents.some((e) => e.id === 'ev-local-after-reclaim'), true);

  // 2) commitBackupCandidate() também recupera espaço liberando biblioteca sob quota sem apagar user-b
  t.storage.set('estudo_library_cache_v1', bigLibrary);
  const candidate = { ...makeFullState({ studyEvents: [makeEvent('ev-backup-reclaim')] }), bank: t.ctx.db.bank };
  t.ctx.commitBackupCandidate(candidate, { manualSyncIntent: 'replace', stopActiveTimer: true });
  assert.equal(t.storage.has('estudo_library_cache_v1'), false);
  assert.deepEqual(t.getCache('user-b'), otherUserCache, 'commitBackupCandidate não pode tocar no cache de outra conta');
  assert.equal(t.getCache('user-a').manualSyncIntent, 'replace');
});

test('R-06: quota irrecuperável pós-ACK em substituição de backup e wipe preserva cache pendente/manualSyncIntent para comparação explícita', async () => {
  for (const mode of ['replace', 'wipe']) {
    const t = createHarness({ stateRevision: 4 });
    let pendingRpc;
    t.ctx.supabaseClient.rpc = async (name, args) => {
      t.rpcCalls.push({ name, args });
      if (name === 'save_estudo_state') {
        return await new Promise((resolve) => { pendingRpc = resolve; });
      }
      return { data: [], error: null };
    };

    if (mode === 'replace') {
      await t.chooseReplace();
      await t.uploadFile(makeFullState({ studyEvents: [makeEvent('ev-replaced')] }));
    } else {
      const wp = t.handlers.btnWipeAll();
      t.confirm(true);
      await wp;
    }
    await t.flushMicrotasks();
    assert.equal(t.getCache('user-a').pending, true);
    assert.equal(t.getCache('user-a').manualSyncIntent, mode);

    const beforeAck = t.getCache('user-a');
    // Simula falha de quota irrecuperável logo após o servidor confirmar ACK (rev 5)
    t.setQuotaFailPersonal(true);
    pendingRpc({ data: [{ ok: true, revision: 5 }], error: null });
    await t.flushMicrotasks();

    assert.equal(t.ctx.stateRevision, 5);
    assert.equal(t.ctx.hasPendingCloudSync, false);
    assert.match(t.pills.at(-1)?.text || '', /Salvo na nuvem — cache local não atualizado/);
    assert.deepEqual(t.getCache('user-a'), beforeAck,
      `pós-ACK (${mode}) preserva o cache compartilhado se a gravação falhar`);

    // Recarregamento deve exigir comparação, pois não existe ACK durável do cache
    const remoteFinal = makeFullState({
      updatedAt: 200,
      studyEvents: mode === 'replace' ? [makeEvent('ev-replaced')] : []
    });
    const tReload = createHarness({
      stateRevision: 0,
      cloudReady: false,
      hydratedUserId: null,
      withMergeBase: false,
      initialCache: t.getCache('user-a'),
      remoteRow: { data: remoteFinal, revision: 5, updated_at: '2026-12-28T00:05:00.000Z' }
    });
    await tReload.ctx.loadFromCloud({ authGeneration: 1 });
    await tReload.flushMicrotasks();
    assert.equal(tReload.ctx.pendingSyncConflict?.manualOnly, true);
    assert.equal(tReload.ctx.pendingSyncConflict?.remoteRevision, 5);
  }
});

test('R-06: quota irrecuperável pós-ACK em resolveSyncConflict e restoreStudentVersion preserva marcador resolutionPending/restorePending se falhar a gravação', async () => {
  // 1) resolveSyncConflict
  const t1 = createHarness({ stateRevision: 4 });
  t1.ctx.pendingSyncConflict = {
    remoteData: makeFullState({ studyEvents: [makeEvent('ev-remote')] }),
    remoteRevision: 5,
    remoteUpdatedAt: '2026-12-28T00:01:00.000Z',
    localRevision: 4,
    canResolve: true,
    manualOnly: true
  };
  t1.ctx.cloudStale = true;
  t1.ctx.cloudReady = false;
  let resolveRpc;
  t1.ctx.supabaseClient.rpc = async (name, args) => {
    if (name === 'resolve_estudo_sync_conflict_v2') {
      return await new Promise((resolve) => { resolveRpc = resolve; });
    }
    return { data: [], error: null };
  };
  const pRes = t1.ctx.resolveSyncConflict('device');
  await t1.flushMicrotasks();
  assert.equal(t1.getCache('user-a').resolutionPending, true);
  t1.setQuotaFailPersonal(true);
  resolveRpc({ data: [{ ok: true, revision: 6, latest_data: makeFullState({ studyEvents: [makeEvent('ev-base')] }) }], error: null });
  await pRes;
  assert.equal(t1.getCache('user-a').resolutionPending, true, 'cache compartilhado não pode ser removido após falha de gravação');
  assert.match(t1.pills.at(-1)?.text || '', /Salvo na nuvem — cache local não atualizado/);

  // 2) restoreStudentVersion
  const t2 = createHarness({ stateRevision: 4 });
  let restoreRpc;
  t2.ctx.supabaseClient.rpc = async (name) => {
    if (name === 'restore_estudo_state_version') {
      return await new Promise((resolve) => { restoreRpc = resolve; });
    }
    return { data: [], error: null };
  };
  const pRest = t2.ctx.restoreStudentVersion('ver-1');
  t2.confirm(true);
  await t2.flushMicrotasks();
  assert.equal(t2.getCache('user-a').restorePending, true);
  t2.setQuotaFailPersonal(true);
  restoreRpc({ data: [{ ok: true, revision: 5, state_data: makeFullState({ studyEvents: [makeEvent('ev-restored')] }) }], error: null });
  await pRest;
  assert.equal(t2.getCache('user-a').restorePending, true, 'cache compartilhado não pode ser removido após falha de gravação');
  assert.match(t2.pills.at(-1)?.text || '', /Salvo na nuvem — cache local não atualizado/);
});

test('R-06: quota irrecuperável COM edição posterior durante push ou SEM ACK jamais remove o cache pessoal', async () => {
  // 1) Edição posterior durante pushStudentState + quota
  const t1 = createHarness({ stateRevision: 4 });
  t1.ctx.db.studyEvents.push(makeEvent('ev-1'));
  t1.ctx.hasPendingCloudSync = true;
  assert.equal(t1.ctx.writeLocalNow(), true);
  const cacheBefore = t1.getCache('user-a');

  let firstSaveResolve;
  let calls = 0;
  t1.ctx.supabaseClient.rpc = async (name, args) => {
    if (name === 'save_estudo_state') {
      calls++;
      if (calls === 1) return await new Promise((resolve) => { firstSaveResolve = resolve; });
      return { data: null, error: new Error('network down on second save') };
    }
    return { data: [], error: null };
  };
  const p1 = t1.ctx.pushStudentState();
  await t1.flushMicrotasks();
  // Edição posterior enquanto 1ª RPC está em voo
  t1.ctx.db.studyEvents.push(makeEvent('ev-2-during-save'));
  t1.ctx.db.updatedAt += 10;
  t1.setQuotaFailPersonal(true);
  firstSaveResolve({ data: [{ ok: true, revision: 5 }], error: null });
  await p1;

  assert.deepEqual(t1.getCache('user-a'), cacheBefore, 'com edição posterior não confirmada, cache em disco não pode ser removido');
  assert.equal(t1.ctx.writeLocalNow.volatileCaches?.has(t1.storageKey), true, 'edição posterior sob quota deve permanecer no fallback volátil');

  // 2) Cache anterior limpo (pending: false) + quota pós-ACK preserva o cache limpo (contrato R-09)
  const t2 = createHarness({ stateRevision: 4 });
  const cleanBefore = t2.getCache('user-a');
  assert.equal(cleanBefore.pending, false);
  t2.setQuotaFailPersonal(true);
  t2.ctx.db.studyEvents.push(makeEvent('ev-clean-ack'));
  t2.ctx.db.updatedAt += 10;
  await t2.ctx.pushStudentState();
  assert.deepEqual(t2.getCache('user-a'), cleanBefore, 'cache limpo (sem pendências) deve ser preservado sob quota pós-ACK');
});

test('R-05/R-07 (pós-commit real): perda de resposta após commit real no servidor em replace e wipe exige escolha explícita na retentativa e no reload', async () => {
  for (const mode of ['replace', 'wipe']) {
    let serverRev = 4;
    let serverData = makeFullState({ studyEvents: [makeEvent('ev-base')] });
    let dropNextResponse = true;

    const serverSave = async (args) => {
      if (args.p_expected_revision !== serverRev) {
        return { data: [{ ok: false, stale: true, revision: serverRev }], error: null };
      }
      // Commit real no servidor!
      serverRev += 1;
      serverData = JSON.parse(JSON.stringify(args.p_data));
      if (dropNextResponse) {
        dropNextResponse = false;
        return { data: null, error: new Error('Failed to fetch (resposta perdida pós-commit)') };
      }
      return { data: [{ ok: true, revision: serverRev }], error: null };
    };

    const t1 = createHarness({
      stateRevision: 4,
      saveHandler: serverSave,
      remoteRow: () => ({ data: serverData, revision: serverRev, updated_at: '2026-12-28T00:05:00.000Z' })
    });

    if (mode === 'replace') {
      await t1.chooseReplace();
      await t1.uploadFile(makeFullState({ studyEvents: [makeEvent('ev-post-commit-replace')] }));
    } else {
      const wp = t1.handlers.btnWipeAll();
      t1.confirm(true);
      await wp;
    }
    await t1.flushMicrotasks();

    // Servidor JÁ comitou rev 5, mas cliente recebeu erro de rede e preservou rev 4 + manualSyncIntent
    assert.equal(serverRev, 5, `servidor deve ter comitado rev 5 (${mode})`);
    assert.equal(t1.ctx.stateRevision, 4);
    assert.equal(t1.getCache('user-a').manualSyncIntent, mode);

    // A) Recarregamento encontra rev 5 != rev 4 -> exige escolha manual, zero auto-merge
    const tReload = createHarness({
      stateRevision: 0,
      cloudReady: false,
      hydratedUserId: null,
      withMergeBase: false,
      initialCache: t1.getCache('user-a'),
      remoteRow: () => ({ data: serverData, revision: serverRev, updated_at: '2026-12-28T00:05:00.000Z' })
    });
    await tReload.ctx.loadFromCloud({ authGeneration: 1 });
    await tReload.flushMicrotasks();
    assert.equal(tReload.ctx.pendingSyncConflict?.manualOnly, true, `reload pós-commit perdido (${mode}) deve exigir escolha manual`);
    assert.equal(tReload.ctx.pendingSyncConflict?.canResolve, true);
    assert.equal(tReload.rpcCalls.filter((c) => c.name === 'resolve_estudo_sync_conflict_v2').length, 0);

    // B) Retentativa na mesma aba (pushStudentState com expected=4 contra serverRev=5) -> stale -> manualOnly=true, zero auto-merge
    await t1.ctx.pushStudentState();
    await t1.flushMicrotasks();
    assert.equal(t1.ctx.pendingSyncConflict?.manualOnly, true, `retentativa pós-commit perdido (${mode}) deve exigir escolha manual`);
    assert.equal(t1.ctx.pendingSyncConflict?.canResolve, true);
    assert.equal(t1.rpcCalls.filter((c) => c.name === 'resolve_estudo_sync_conflict_v2').length, 0);
  }
});

// ======================== R-11: Cache da biblioteca compartilhada, logout e resiliência offline ========================

test('R-11: abertura offline sem estudo_library_cache_v1 preserva acesso aos dados pessoais sem expulsar para authGate e recarrega biblioteca no online', async () => {
  const t = createHarness({
    stateRevision: 0,
    cloudReady: false,
    hydratedUserId: null,
    onLine: false,
    remoteError: new Error('offline'),
    libraryError: new Error('offline'),
    initialBank: [],
    initialCache: {
      __estudoCache: true,
      revision: 4,
      pending: true,
      data: makeFullState({ studyEvents: [makeEvent('ev-offline-personal')] }),
      syncConflict: null,
      savedAt: '2026-12-28T00:00:00.000Z'
    }
  });
  t.storage.delete('estudo_library_cache_v1');

  const opened = await t.ctx.processAuthSession({ user: { id: 'user-a', email: 'a@example.test' } }, 'INITIAL_SESSION', 1, '');
  assert.equal(opened, true, 'ausência de cache de biblioteca offline não pode derrubar abertura da conta');
  assert.equal(t.authGates.length, 0, 'não deve expulsar o estudante para authGate quando dados pessoais estão disponíveis offline');
  assert.equal(t.appShell.classList.contains('hidden'), false, 'app-shell deve abrir com os dados pessoais');
  assert.equal(t.ctx.db.studyEvents.some((e) => e.id === 'ev-offline-personal'), true);
  assert.equal(t.ctx.db.bank.length, 0);

  // Ao reconectar (online), mesmo se a nuvem pessoal já estiver ok, biblioteca degradada deve recarregar
  t.ctx.navigator.onLine = true;
  t.ctx.cloudReady = true;
  t.ctx.cloudSyncFailed = false;
  t.ctx.hasPendingCloudSync = false;
  t.setLibraryError(null);
  t.setLibraryRows([{ id: 'q-lib-1', origin: 'Caderno QA', question: QUESTION, updated_at: '2026-12-28T00:00:00.000Z' }]);
  await t.ctx.handleOnlineReconnect();
  await t.flushMicrotasks();

  assert.equal(t.ctx.db.bank.length, 1, 'reconexão online deve recarregar biblioteca degradada');
  assert.equal(t.ctx.db.bank[0].bankId, 'q-lib-1');
});

test('R-11: loadLibrary offline (com cache ou degradado) não sobrescreve a pill crítica de conflito ou falha de cache pessoal', async () => {
  const t = createHarness({
    libraryError: new Error('offline'),
    seedStorage: {
      estudo_library_cache_v1: JSON.stringify({ savedAt: Date.now(), bank: [QUESTION] })
    }
  });
  t.ctx.pendingSyncConflict = { remoteRevision: 5, localRevision: 4, canResolve: false, manualOnly: true };
  t.ctx.cloudStale = true;
  t.ctx.cloudSyncFailed = true;
  t.ctx.setSyncPill('error', 'Conflito — aguardando conexão');

  await t.ctx.loadLibrary({ authGeneration: 1, allowDegraded: true });

  assert.equal(
    t.el('syncStatus').textContent,
    'Conflito — aguardando conexão',
    'fallback offline da biblioteca não pode mascarar status de conflito pessoal'
  );
});

test('R-11: logout explícito (SIGNED_OUT) limpa estudo_library_cache_v1 e zera db.bank em memória', async () => {
  const t = createHarness({
    initialBank: [QUESTION],
    seedStorage: {
      estudo_library_cache_v1: JSON.stringify({ savedAt: Date.now(), bank: [QUESTION] })
    }
  });
  assert.equal(t.ctx.db.bank.length, 1);
  assert.equal(t.storage.has('estudo_library_cache_v1'), true);

  await t.ctx.handleAuthSession(null, 'SIGNED_OUT');
  await t.flushMicrotasks();

  assert.equal(t.ctx.db.bank.length, 0, 'logout deve limpar questões autenticadas da memória');
  assert.equal(t.storage.has('estudo_library_cache_v1'), false, 'logout explícito deve remover estudo_library_cache_v1 do localStorage');
});

test('R-11: loadLibrary sanitiza entradas do cache offline e remove cache obsoleto se gravação exceder limite/quota', async () => {
  // 1) Sanitização na leitura offline
  const t1 = createHarness({
    libraryError: new Error('offline'),
    seedStorage: {
      estudo_library_cache_v1: JSON.stringify({
        savedAt: Date.now(),
        bank: [QUESTION, { enunciado: '', gabarito: 'Z' }, null, 'corrompido']
      })
    }
  });
  const loaded = await t1.ctx.loadLibrary({ authGeneration: 1, allowDegraded: true });
  assert.equal(loaded.length, 1, 'entradas inválidas no cache da biblioteca devem ser descartadas na leitura offline');
  assert.equal(loaded[0].bankId, 'q-lib-1');

  // 2) Falha de quota ao gravar nova biblioteca remove cache antigo obsoleto sem perder db.bank em memória
  const t2 = createHarness({
    quotaFailLibrary: true,
    libraryRows: [{ id: 'q-new', origin: 'Novo', question: { ...QUESTION, bankId: 'q-new' }, updated_at: '2026-12-28T00:00:00.000Z' }],
    seedStorage: {
      estudo_library_cache_v1: JSON.stringify({ savedAt: 1, bank: [QUESTION] })
    }
  });
  const fresh = await t2.ctx.loadLibrary({ authGeneration: 1 });
  assert.equal(fresh.length, 1);
  assert.equal(fresh[0].bankId, 'q-new');
  assert.equal(t2.storage.has('estudo_library_cache_v1'), false, 'falha de quota na gravação da biblioteca deve remover cache antigo obsoleto');

  // 3) Biblioteca acima de MAX_LIBRARY_CACHE_BYTES (2 MiB) não é gravada no localStorage e remove cache antigo, mantendo db.bank em memória
  const hugeComment = 'A'.repeat(2 * 1024 * 1024 + 1024);
  const t3 = createHarness({
    libraryRows: [{ id: 'q-huge', origin: 'Grande', question: { ...QUESTION, bankId: 'q-huge', comentario: hugeComment }, updated_at: '2026-12-28T00:00:00.000Z' }],
    seedStorage: {
      estudo_library_cache_v1: JSON.stringify({ savedAt: 1, bank: [QUESTION] })
    }
  });
  const hugeLoaded = await t3.ctx.loadLibrary({ authGeneration: 1 });
  assert.equal(hugeLoaded.length, 1);
  assert.equal(hugeLoaded[0].bankId, 'q-huge', 'biblioteca grande deve permanecer operacional em memória');
  assert.equal(t3.storage.has('estudo_library_cache_v1'), false, 'biblioteca acima do teto seguro não deve estrangular localStorage');
});

test('R-06: ACK da aba A com quota não descarta edição pendente da aba B na mesma conta', async () => {
  const t = createHarness({ stateRevision: 4 });
  let sendAck;
  t.ctx.hasPendingCloudSync = true;
  t.ctx.db.studyEvents.push(makeEvent('A-confirmed'));
  assert.equal(t.ctx.writeLocalNow(), true);
  t.ctx.supabaseClient.rpc = async () => new Promise(resolve => { sendAck = resolve; });
  const saving = t.ctx.pushStudentState();
  await t.flushMicrotasks();
  const peerCache = { ...t.getCache('user-a'), pending: true,
    data: makeFullState({ studyEvents: [makeEvent('B-only-unsynced')] }) };
  const peerRaw = JSON.stringify(peerCache);
  t.storage.set(t.storageKey, peerRaw);
  t.setQuotaFailPersonal(true);
  sendAck({ data: [{ ok: true, revision: 5 }], error: null });
  await saving;
  assert.equal(t.ctx.stateRevision, 5);
  assert.equal(t.storage.get(t.storageKey), peerRaw,
    'ACK da aba A não confirma a edição independente da aba B');
});

test('R-06: flushPendingPersistence (pagehide/visibilitychange) sem pendência local não sobrescreve cache pendente da aba irmã', async () => {
  const t = createHarness({ stateRevision: 5, cloudReady: true });
  t.ctx.hasPendingCloudSync = false;
  t.ctx.localDebounceTimer = null;
  t.ctx.pendingSyncConflict = null;
  // Aba irmã gravou edição pendente no localStorage compartilhado enquanto aba A está limpa
  const peerCache = {
    __estudoCache: true,
    revision: 4,
    pending: true,
    manualSyncIntent: 'replace',
    data: makeFullState({ studyEvents: [makeEvent('peer-unsynced-edit')] }),
    syncConflict: null,
    savedAt: '2026-12-28T00:05:00.000Z'
  };
  const peerRaw = JSON.stringify(peerCache);
  t.storage.set(t.storageKey, peerRaw);

  await t.ctx.flushPendingPersistence();

  assert.equal(
    t.storage.get(t.storageKey),
    peerRaw,
    'pagehide/visibilitychange de aba limpa não pode sobrescrever cache pendente gravado por aba irmã'
  );
});

