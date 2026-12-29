// Bloco S2 (entrega #7): proteção contra perda silenciosa quando o servidor foi restaurado
// de um backup anterior (localRevision > remoteRevision, RPO > 0), incluindo cache limpo,
// aba aberta com confirmedMergeBase, cache pendente + reconexão offline e servidor sem linha.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const syncCore = require('../public/sync-core.js');

const html = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');
const slice = (a, b) => {
  const s = html.indexOf(a);
  const e = html.indexOf(b, s);
  assert.ok(s >= 0 && e > s, `Trecho não encontrado: ${a} -> ${b}`);
  return html.slice(s, e);
};

function makeState(events = [], updatedAt = 100) {
  return {
    schemaVersion: 1,
    history: [],
    activeExam: null,
    activeExams: [],
    theme: 'dark',
    uiThemeVersion: 2,
    updatedAt,
    srs: {},
    srsConfig: { preset: 'default', batchLimit: 15, includeUncertain: true },
    studyEvents: events.map((id, i) => ({
      id,
      title: 'Evento ' + id,
      date: '2026-12-29',
      type: 'estudo',
      notes: '',
      createdAt: 1000 + i
    })),
    bankStudy: { favorites: {}, review: {}, consulted: {}, errorArchive: {} }
  };
}

function setup({
  cached = null,
  db = null,
  stateRevision = 0,
  hasPending = false,
  hydratedUserId = undefined,
  confirmedBase = null,
  remoteRow = null,
  online = true,
  rpcHandler = null
} = {}) {
  const log = { pushes: 0, modals: [], pills: [], toasts: [], rpcs: [], writes: 0 };
  const elements = new Map();
  const el = (id) => elements.get(id) || (elements.set(id, {
    textContent: '',
    disabled: false,
    classList: { add() {}, remove() {}, toggle() {} }
  }), elements.get(id));

  let currentCache = cached ? JSON.parse(JSON.stringify(cached)) : null;
  let currentRemote = remoteRow;
  let failRemoteGet = false;

  const c = {
    HAS_SUPABASE_SYNC: true,
    MAX_STUDENT_STATE_BYTES: 8 * 1024 * 1024,
    WARN_STUDENT_STATE_BYTES: 6 * 1024 * 1024,
    SRS_PRESETS: { default: {} },
    syncCore,
    activeUser: { id: 'student-a' },
    authGeneration: 1,
    authMode: 'login',
    restoreOperation: null,
    conflictResolutionOperation: null,
    pendingManualSyncIntent: null,
    conflictReorganizeMode: false,
    syncConflictRefreshInFlight: false,
    syncConflictMergeInFlight: false,
    cloudLoadRetryTimer: null,
    saveDebounceTimer: null,
    retryTimer: null,
    saveInFlight: false,
    saveInFlightPromise: null,
    saveQueued: false,
    oversizedStateWarned: false,
    stateSizeWarningShown: false,
    cloudReady: true,
    cloudStale: false,
    cloudSyncFailed: false,
    hasPendingCloudSync: hasPending,
    pendingSyncConflict: null,
    stateRevision,
    hydratedUserId,
    confirmedMergeBase: confirmedBase ? { ownerId: 'student-a', revision: stateRevision, data: JSON.parse(JSON.stringify(confirmedBase)) } : null,
    navigator: { onLine: online },
    db: db ? JSON.parse(JSON.stringify(db)) : makeState([], 0),
    clearTimeout: () => {},
    setTimeout: () => 1,
    setSyncPill: (st, txt) => log.pills.push({ st, txt }),
    readUserCache: () => (currentCache ? JSON.parse(JSON.stringify(currentCache)) : null),
    applyLoadedDb: (s) => { c.db = JSON.parse(JSON.stringify(s)); },
    buildLoadedStudentDb: (s) => (s && Object.keys(s).length ? JSON.parse(JSON.stringify(s)) : makeState([], 0)),
    serializeStudentState: (src) => JSON.parse(JSON.stringify(src || c.db)),
    hasStudentData: (s) => Boolean(s && ((s.studyEvents || []).length > 0 || (s.history || []).length > 0)),
    normalizeBankStudyState: (b) => b || { favorites: {}, review: {}, consulted: {}, errorArchive: {} },
    writeLocalNow: () => {
      log.writes++;
      currentCache = {
        __estudoCache: true,
        revision: c.stateRevision,
        pending: Boolean(c.hasPendingCloudSync),
        syncConflict: c.pendingSyncConflict ? {
          remoteData: c.pendingSyncConflict.remoteData,
          remoteRevision: c.pendingSyncConflict.remoteRevision,
          remoteUpdatedAt: c.pendingSyncConflict.remoteUpdatedAt,
          manualOnly: Boolean(c.pendingSyncConflict.manualOnly)
        } : null,
        data: JSON.parse(JSON.stringify(c.db))
      };
      return true;
    },
    refreshCurrentView: () => {},
    scheduleCloudLoadRetry: () => {},
    showSyncConflictModal: (canResolve) => log.modals.push({
      canResolve,
      manualOnly: Boolean(c.pendingSyncConflict?.manualOnly),
      localRevision: c.pendingSyncConflict?.localRevision,
      remoteRevision: c.pendingSyncConflict?.remoteRevision,
      description: el('syncConflictDescription').textContent
    }),
    showToast: (msg) => log.toasts.push(msg),
    $: el,
    console: { warn: () => {}, error: () => {} },
    supabaseClient: {
      from: () => ({
        select: () => ({
          eq: () => ({
            maybeSingle: async () => {
              if (failRemoteGet) throw new Error('offline');
              return { data: currentRemote ? JSON.parse(JSON.stringify(currentRemote)) : null, error: null };
            }
          })
        })
      }),
      rpc: async (name, args) => {
        log.rpcs.push({ name, args: JSON.parse(JSON.stringify(args)) });
        if (rpcHandler) return rpcHandler(name, args);
        return { data: [{ ok: true, stale: false, revision: (args.p_expected_revision ?? 0) + 1 }], error: null };
      }
    }
  };

  vm.createContext(c);
  const code =
    slice('    function rememberConfirmedMergeBase(', '    function showSyncConflictModal(') +
    slice('    function registerSyncConflict(', '    async function retryPendingSyncConflict(') +
    slice('    async function attemptAutomaticSyncMerge(', '    async function resolveSyncConflict(') +
    slice('    async function loadFromCloud(', '    window.addEventListener(\'beforeunload\'');
  // stub resolveSyncConflict so we can observe if auto-merge tried to resolve as 'merged'
  c.resolveSyncConflict = async (choice, mergedData, originalLocal) => {
    log.rpcs.push({ name: 'resolveSyncConflict', choice, mergedData, originalLocal });
    return true;
  };
  vm.runInContext(code, c);

  return {
    c,
    log,
    el,
    getCache: () => currentCache,
    setRemote: (r) => { currentRemote = r; },
    setFailGet: (v) => { failRemoteGet = v; }
  };
}

const flushMicrotasks = async () => {
  for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
};

test('S2-C1: cache limpo (pending:false, rev 5) não é sobrescrito silenciosamente por servidor restaurado na rev 2', async () => {
  const localRev5 = makeState(['ev-rev2', 'ev-rev5'], 500);
  const restoredRev2 = makeState(['ev-rev2'], 200);
  const t = setup({
    cached: { __estudoCache: true, pending: false, revision: 5, data: localRev5 },
    remoteRow: { data: restoredRev2, revision: 2, updated_at: '2026-12-28T10:00:00Z' }
  });

  await t.c.loadFromCloud();
  await flushMicrotasks();

  assert.deepEqual(
    t.c.db.studyEvents.map((e) => e.id),
    ['ev-rev2', 'ev-rev5'],
    'Progresso local da rev 5 não pode ser sobrescrito pelo backup restaurado da rev 2'
  );
  assert.ok(t.c.pendingSyncConflict, 'Deve abrir conflito explícito quando cached.revision > remote.revision');
  assert.equal(t.c.pendingSyncConflict.manualOnly, true, 'Rollback do servidor deve exigir escolha manual (sem auto-merge)');
  assert.equal(t.c.pendingSyncConflict.localRevision, 5);
  assert.equal(t.c.pendingSyncConflict.remoteRevision, 2);
  assert.equal(t.log.rpcs.filter((r) => r.name === 'resolveSyncConflict').length, 0, 'Não pode disparar auto-merge');
  assert.match(t.el('syncConflictDescription').textContent, /mais recente|backup|restaura/i);
});

test('S2-C2: aba aberta na rev 5 (com confirmedMergeBase=rev5) não executa auto-merge destrutivo contra servidor restaurado na rev 2', async () => {
  const baseRev5 = makeState(['ev-rev2', 'ev-rev5'], 500);
  const localWithEdit = makeState(['ev-rev2', 'ev-rev5', 'ev-offline-edit'], 600);
  const restoredRev2 = makeState(['ev-rev2'], 200);
  const t = setup({
    db: localWithEdit,
    stateRevision: 5,
    hasPending: true,
    hydratedUserId: 'student-a',
    confirmedBase: baseRev5,
    cached: { __estudoCache: true, pending: true, revision: 5, data: localWithEdit },
    remoteRow: { data: restoredRev2, revision: 2, updated_at: '2026-12-28T10:00:00Z' },
    rpcHandler: async (name) => {
      if (name === 'save_estudo_state') return { data: [{ ok: false, stale: true, revision: 2 }], error: null };
      return { data: [{ ok: true, stale: false, revision: 3 }], error: null };
    }
  });

  // Caminho 1: pushStudentState recebe stale=true com remoteRevision=2 < localRevision=5
  await t.c.pushStudentState();
  await flushMicrotasks();

  assert.ok(t.c.pendingSyncConflict, 'pushStudentState stale com revisão regressiva deve registrar conflito');
  assert.equal(t.c.pendingSyncConflict.manualOnly, true, 'Revisão regressiva do servidor deve bloquear auto-merge');
  assert.equal(t.c.confirmedMergeBase, null, 'confirmedMergeBase da rev 5 não é ancestral comum da rev 2 e deve ser invalidada');
  assert.equal(
    t.log.rpcs.filter((r) => r.name === 'resolveSyncConflict').length,
    0,
    'Auto-merge 3-way jamais pode rodar contra servidor restaurado (apagaria ev-rev5 como deleção da nuvem)'
  );
  assert.deepEqual(t.c.db.studyEvents.map((e) => e.id), ['ev-rev2', 'ev-rev5', 'ev-offline-edit']);
});

test('S2-C3: cache pendente na rev 5 sobrevive a abertura offline e exige escolha manual ao reconectar contra servidor restaurado na rev 2', async () => {
  const localPending = makeState(['ev-rev2', 'ev-rev5', 'ev-offline'], 650);
  const restoredRev2 = makeState(['ev-rev2'], 200);
  const t = setup({
    cached: { __estudoCache: true, pending: true, revision: 5, data: localPending },
    remoteRow: { data: restoredRev2, revision: 2, updated_at: '2026-12-28T10:00:00Z' },
    online: false
  });
  t.setFailGet(true);

  // 1) Abertura offline carrega o cache pendente na rev 5
  const loadedOffline = await t.c.loadFromCloud();
  assert.equal(loadedOffline, false);
  assert.equal(t.c.stateRevision, 5);
  assert.equal(t.c.hasPendingCloudSync, true);
  assert.deepEqual(t.c.db.studyEvents.map((e) => e.id), ['ev-rev2', 'ev-rev5', 'ev-offline']);

  // 2) Reconexão online contra servidor restaurado na rev 2
  t.c.navigator.onLine = true;
  t.setFailGet(false);
  await t.c.loadFromCloud();
  await flushMicrotasks();

  assert.ok(t.c.pendingSyncConflict);
  assert.equal(t.c.pendingSyncConflict.manualOnly, true);
  assert.equal(t.c.pendingSyncConflict.localRevision, 5);
  assert.equal(t.c.pendingSyncConflict.remoteRevision, 2);
  assert.equal(t.log.rpcs.filter((r) => r.name === 'resolveSyncConflict').length, 0);
  assert.deepEqual(t.c.db.studyEvents.map((e) => e.id), ['ev-rev2', 'ev-rev5', 'ev-offline']);
});

test('S2-C4: servidor restaurado antes da criação da conta em estudo_student_states (remote=null) preserva progresso local e sincroniza rev 0->1', async () => {
  const localRev3 = makeState(['ev-local-1', 'ev-local-2'], 300);
  const t = setup({
    cached: { __estudoCache: true, pending: false, revision: 3, data: localRev3 },
    remoteRow: null
  });

  await t.c.loadFromCloud();
  await flushMicrotasks();

  assert.deepEqual(t.c.db.studyEvents.map((e) => e.id), ['ev-local-1', 'ev-local-2']);
  assert.equal(t.log.rpcs.filter((r) => r.name === 'save_estudo_state').length, 1);
  assert.equal(t.log.rpcs[0].args.p_expected_revision, 0);
  assert.equal(t.c.stateRevision, 1);
  assert.equal(t.c.hasPendingCloudSync, false);
});
