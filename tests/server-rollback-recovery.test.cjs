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
        log.rpcs.push({ name, args: args === undefined ? null : JSON.parse(JSON.stringify(args)) });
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

function setupWithRecoveryGen({
  cached = null,
  db = null,
  stateRevision = 0,
  stateRecoveryGeneration = null,
  hasPending = false,
  hydratedUserId = undefined,
  confirmedBase = null,
  remoteRow = null,
  serverRecoveryGeneration = null,
  online = true,
  rpcHandler = null
} = {}) {
  const t = setup({
    cached, db, stateRevision, hasPending, hydratedUserId, confirmedBase, remoteRow, online, rpcHandler
  });
  t.c.stateRecoveryGeneration = stateRecoveryGeneration;
  t.c.syncedSnapshotDigest = cached?.syncedDigest || null;
  t.c.fetchServerRecoveryGeneration = async () => (
    serverRecoveryGeneration
      ? { supported: true, generation: serverRecoveryGeneration }
      : { supported: false, generation: null }
  );
  return t;
}

test('S2b-C5: colisão de mesma revisão (rev 5 == rev 5) com geração restaurada (G1 != G2) e cache limpo não sobrescreve Dispositivo 1', async () => {
  const dev1Rev5 = makeState(['ev-rev1', 'ev-rev4', 'ev-rev5'], 500);
  const dev2PostRestoreRev5 = makeState(['ev-rev1', 'ev-post-restore-dev2'], 550);
  const t = setupWithRecoveryGen({
    cached: {
      __estudoCache: true,
      pending: false,
      revision: 5,
      recoveryGeneration: '11111111-1111-4111-8111-111111111111',
      syncedDigest: syncCore.computeStudentSnapshotDigest(dev1Rev5),
      data: dev1Rev5
    },
    remoteRow: { data: dev2PostRestoreRev5, revision: 5, updated_at: '2026-12-29T10:00:00Z' },
    serverRecoveryGeneration: '22222222-2222-4222-8222-222222222222'
  });

  await t.c.loadFromCloud();
  await flushMicrotasks();

  assert.deepEqual(t.c.db.studyEvents.map((e) => e.id), ['ev-rev1', 'ev-rev4', 'ev-rev5']);
  assert.ok(t.c.pendingSyncConflict, 'Deve abrir conflito explícito em colisão rev 5 == rev 5 com geração distinta');
  assert.equal(t.c.pendingSyncConflict.manualOnly, true);
  assert.equal(t.c.pendingSyncConflict.remoteRecoveryGeneration, '22222222-2222-4222-8222-222222222222');
  assert.equal(t.log.rpcs.filter((r) => r.name === 'resolveSyncConflict').length, 0);
});

test('S2b-C6: revisão remota recuperada MAIOR (rev 6 > rev 5) com geração restaurada (G1 != G2) e cache limpo não sobrescreve Dispositivo 1', async () => {
  const dev1Rev5 = makeState(['ev-rev1', 'ev-rev4', 'ev-rev5'], 500);
  const dev2PostRestoreRev6 = makeState(['ev-rev1', 'ev-post-restore-a', 'ev-post-restore-b'], 650);
  const t = setupWithRecoveryGen({
    cached: {
      __estudoCache: true,
      pending: false,
      revision: 5,
      recoveryGeneration: '11111111-1111-4111-8111-111111111111',
      syncedDigest: syncCore.computeStudentSnapshotDigest(dev1Rev5),
      data: dev1Rev5
    },
    remoteRow: { data: dev2PostRestoreRev6, revision: 6, updated_at: '2026-12-29T10:05:00Z' },
    serverRecoveryGeneration: '22222222-2222-4222-8222-222222222222'
  });

  await t.c.loadFromCloud();
  await flushMicrotasks();

  assert.deepEqual(t.c.db.studyEvents.map((e) => e.id), ['ev-rev1', 'ev-rev4', 'ev-rev5']);
  assert.ok(t.c.pendingSyncConflict, 'Deve abrir conflito explícito mesmo quando rev remota pós-restore (6) > rev local (5)');
  assert.equal(t.c.pendingSyncConflict.manualOnly, true);
  assert.equal(t.log.rpcs.filter((r) => r.name === 'resolveSyncConflict').length, 0);
});

test('S2b-C7: cache pendente offline na rev 5 (G1) NÃO faz push sobre servidor restaurado que voltou a atingir rev 5 (G2)', async () => {
  const dev1Offline = makeState(['ev-rev1', 'ev-rev4', 'ev-rev5', 'ev-offline'], 580);
  const dev2PostRestoreRev5 = makeState(['ev-rev1', 'ev-post-restore-dev2'], 550);
  const t = setupWithRecoveryGen({
    cached: {
      __estudoCache: true,
      pending: true,
      revision: 5,
      recoveryGeneration: '11111111-1111-4111-8111-111111111111',
      syncedDigest: syncCore.computeStudentSnapshotDigest(makeState(['ev-rev1', 'ev-rev4', 'ev-rev5'], 500)),
      data: dev1Offline
    },
    remoteRow: { data: dev2PostRestoreRev5, revision: 5, updated_at: '2026-12-29T10:00:00Z' },
    serverRecoveryGeneration: '22222222-2222-4222-8222-222222222222'
  });

  await t.c.loadFromCloud();
  await flushMicrotasks();

  assert.equal(
    t.log.rpcs.filter((r) => r.name === 'save_estudo_state' || r.name === 'save_estudo_state_v2').length,
    0,
    'Jamais pode enviar save automático sobre rev 5 de geração diferente (sobrescreveria Dispositivo 2!)'
  );
  assert.ok(t.c.pendingSyncConflict);
  assert.equal(t.c.pendingSyncConflict.manualOnly, true);
  assert.deepEqual(t.c.db.studyEvents.map((e) => e.id), ['ev-rev1', 'ev-rev4', 'ev-rev5', 'ev-offline']);
});

test('S2b-C8: aba aberta na rev 5 (G1) envia save_estudo_state_v2 com G1 e trata rejeição stale de colisão (rev 5, G2) sem auto-merge', async () => {
  const baseRev5 = makeState(['ev-rev1', 'ev-rev4', 'ev-rev5'], 500);
  const localEdit = makeState(['ev-rev1', 'ev-rev4', 'ev-rev5', 'ev-open-tab'], 600);
  const dev2PostRestoreRev5 = makeState(['ev-rev1', 'ev-post-restore-dev2'], 550);
  const t = setupWithRecoveryGen({
    db: localEdit,
    stateRevision: 5,
    stateRecoveryGeneration: '11111111-1111-4111-8111-111111111111',
    hasPending: true,
    hydratedUserId: 'student-a',
    confirmedBase: baseRev5,
    remoteRow: { data: dev2PostRestoreRev5, revision: 5, updated_at: '2026-12-29T10:00:00Z' },
    serverRecoveryGeneration: '22222222-2222-4222-8222-222222222222',
    rpcHandler: async (name, args) => {
      if (name === 'save_estudo_state_v2') {
        assert.equal(args.p_expected_revision, 5);
        assert.equal(args.p_expected_recovery_generation, '11111111-1111-4111-8111-111111111111');
        return { data: [{ ok: false, stale: true, revision: 5, recovery_generation: '22222222-2222-4222-8222-222222222222' }], error: null };
      }
      throw new Error('RPC inesperada: ' + name);
    }
  });

  await t.c.pushStudentState();
  await flushMicrotasks();

  assert.equal(t.log.rpcs.filter((r) => r.name === 'save_estudo_state_v2').length, 1);
  assert.ok(t.c.pendingSyncConflict);
  assert.equal(t.c.pendingSyncConflict.manualOnly, true, 'Mudança de recovery_generation deve bloquear auto-merge mesmo com rev 5 == rev 5');
  assert.equal(t.c.confirmedMergeBase, null);
  assert.equal(t.log.rpcs.filter((r) => r.name === 'resolveSyncConflict').length, 0);
});

test('S2b-C9: defesa em profundidade pré-S2 (sem estudo_recovery_state) detecta colisão rev 5 == rev 5 via syncedDigest divergente', async () => {
  const dev1Rev5 = makeState(['ev-rev1', 'ev-rev4', 'ev-rev5'], 500);
  const dev2PostRestoreRev5 = makeState(['ev-rev1', 'ev-post-restore-dev2'], 550);
  const t = setupWithRecoveryGen({
    cached: {
      __estudoCache: true,
      pending: false,
      revision: 5,
      syncedDigest: syncCore.computeStudentSnapshotDigest(dev1Rev5),
      data: dev1Rev5
    },
    remoteRow: { data: dev2PostRestoreRev5, revision: 5, updated_at: '2026-12-29T10:00:00Z' },
    serverRecoveryGeneration: null
  });

  await t.c.loadFromCloud();
  await flushMicrotasks();

  assert.deepEqual(t.c.db.studyEvents.map((e) => e.id), ['ev-rev1', 'ev-rev4', 'ev-rev5']);
  assert.ok(t.c.pendingSyncConflict, 'Mesmo sem tabela estudo_recovery_state, digest divergente na mesma rev deve abrir conflito manual');
  assert.equal(t.c.pendingSyncConflict.manualOnly, true);
});

test('S2b-C10: controle negativo — mesma revisão (rev 5 == rev 5), mesma geração (G1 == G1) e digest idêntico sincroniza sem falso conflito', async () => {
  const sameState = makeState(['ev-rev1', 'ev-rev5'], 500);
  const t = setupWithRecoveryGen({
    cached: {
      __estudoCache: true,
      pending: false,
      revision: 5,
      recoveryGeneration: '11111111-1111-4111-8111-111111111111',
      data: sameState
    },
    remoteRow: { data: sameState, revision: 5, updated_at: '2026-12-29T10:00:00Z' },
    serverRecoveryGeneration: '11111111-1111-4111-8111-111111111111'
  });
  // Usar o mesmo canonical digest produzido pelo cliente ao sincronizar
  const canonicalDigest = t.c.computeStateDigest(sameState);
  t.getCache().syncedDigest = canonicalDigest;
  t.c.syncedSnapshotDigest = canonicalDigest;

  await t.c.loadFromCloud();
  await flushMicrotasks();

  assert.equal(t.c.pendingSyncConflict, null, 'Mesma revisão, mesma geração e mesmo digest nunca devem disparar falso conflito');
  assert.equal(t.c.stateRevision, 5);
  assert.equal(t.c.stateRecoveryGeneration, '11111111-1111-4111-8111-111111111111');
  assert.equal(t.c.hasPendingCloudSync, false);
});

test('S2b-C11: defesa em profundidade pré-S2 — cache pendente offline na rev 5 NÃO sobrescreve rev 5 divergente quando syncedDigest diverge', async () => {
  const baseDev1Rev5 = makeState(['ev-rev1', 'ev-rev4', 'ev-rev5'], 500);
  const dev1Offline = makeState(['ev-rev1', 'ev-rev4', 'ev-rev5', 'ev-offline'], 580);
  const dev2PostRestoreRev5 = makeState(['ev-rev1', 'ev-post-restore-dev2'], 550);
  const t = setupWithRecoveryGen({
    cached: {
      __estudoCache: true,
      pending: true,
      revision: 5,
      data: dev1Offline
    },
    remoteRow: { data: dev2PostRestoreRev5, revision: 5, updated_at: '2026-12-29T10:00:00Z' },
    serverRecoveryGeneration: null
  });
  const baseDigest = t.c.computeStateDigest(baseDev1Rev5);
  t.getCache().syncedDigest = baseDigest;
  t.c.syncedSnapshotDigest = baseDigest;

  await t.c.loadFromCloud();
  await flushMicrotasks();

  assert.equal(t.log.rpcs.filter((r) => r.name === 'save_estudo_state' || r.name === 'save_estudo_state_v2').length, 0);
  assert.ok(t.c.pendingSyncConflict, 'Cache pendente offline pré-S2 não pode sobrescrever rev 5 de outra linhagem');
  assert.equal(t.c.pendingSyncConflict.manualOnly, true);
  assert.deepEqual(t.c.db.studyEvents.map((e) => e.id), ['ev-rev1', 'ev-rev4', 'ev-rev5', 'ev-offline']);
});

test('S2b-C12: restoreVersion atualiza syncedSnapshotDigest para que recarregamento subsequente não dispare falso conflito', async () => {
  const beforeRestore = makeState(['ev-rev1', 'ev-device-extra'], 500);
  const restoredCloud = makeState(['ev-rev1'], 200);
  const t = setupWithRecoveryGen({
    db: beforeRestore,
    stateRevision: 5,
    hydratedUserId: 'student-a',
    remoteRow: { data: restoredCloud, revision: 6, updated_at: '2026-12-29T10:10:00Z' },
    serverRecoveryGeneration: null
  });
  // Executa restoreStudentVersion real do index.html no mesmo contexto
  vm.runInContext(
    slice('    async function restoreStudentVersion(', '    async function loadFromCloud('),
    t.c
  );
  t.c.canRestoreStudentVersion = () => true;
  t.c.showConfirmModal = async () => true;
  t.c.currentView = 'home';
  t.c.loadVersionHistory = async () => {};
  t.c.syncedSnapshotDigest = t.c.computeStateDigest(beforeRestore);
  t.c.supabaseClient.rpc = async (name) => {
    assert.equal(name, 'restore_estudo_state_version');
    return { data: [{ ok: true, stale: false, revision: 6, state_data: restoredCloud }], error: null };
  };
  // Ajusta writeLocalNow do harness para gravar syncedDigest igual ao index.html
  const origWrite = t.c.writeLocalNow;
  t.c.writeLocalNow = () => {
    origWrite();
    t.getCache().syncedDigest = t.c.syncedSnapshotDigest;
    return true;
  };

  await t.c.restoreStudentVersion('ver-cloud-1');
  assert.equal(t.c.stateRevision, 6);
  assert.equal(t.c.syncedSnapshotDigest, t.c.computeStateDigest(restoredCloud), 'restoreVersion deve atualizar syncedSnapshotDigest');

  // Simula recarga limpa na rev 6 contra o mesmo estado restaurado
  t.c.hydratedUserId = null;
  t.c.hasPendingCloudSync = false;
  await t.c.loadFromCloud();
  await flushMicrotasks();

  assert.equal(t.c.pendingSyncConflict, null, 'Recarga após restoreVersion não pode disparar falso conflito por syncedDigest antigo');
  assert.equal(t.c.stateRevision, 6);
});



// Integração P9/S2b: geração restaurada nunca autoriza perda do histórico de alternâncias.
const p9MixedState = () => {
  const s = makeState(['ev-local'],500);
  s.activeExam = {id:'mix-1',mode:'prova',questions:[{enunciado:'QA',banca:'FGV',gabarito:'A'}],answers:{0:'A'},confirmed:{0:true},notes:{0:'nota'},modeTransitions:[{from:'estudo',to:'prova',at:'2026-12-29T12:00:00Z',elapsedSec:15,questionIndex:0}]};
  return s;
};
test('P9/S2b: state digest includes mode history and explicit banca (same revision)', () => {
  const current = p9MixedState();
  const older = JSON.parse(JSON.stringify(current));
  delete older.activeExam.modeTransitions;
  assert.notEqual(syncCore.computeStudentSnapshotDigest(current),syncCore.computeStudentSnapshotDigest(older));
  older.activeExam.modeTransitions=current.activeExam.modeTransitions;
  delete older.activeExam.questions[0].banca;
  assert.notEqual(syncCore.computeStudentSnapshotDigest(current),syncCore.computeStudentSnapshotDigest(older));
});
test('P9/S2b: pending and clean mixed sessions survive equal and greater restored revisions; no automatic push or merge', async () => {
  for (const pending of [false,true]) for (const remoteRevision of [5,6]) {
    const local=p9MixedState(), remote=makeState(['ev-restored'],550);
    const t=setupWithRecoveryGen({
      cached:{__estudoCache:true,pending,revision:5,recoveryGeneration:'11111111-1111-4111-8111-111111111111',syncedDigest:syncCore.computeStudentSnapshotDigest(local),data:local},
      remoteRow:{data:remote,revision:remoteRevision,updated_at:'2026-12-29T12:05:00Z'},
      serverRecoveryGeneration:'22222222-2222-4222-8222-222222222222'
    });
    await t.c.loadFromCloud(); await flushMicrotasks();
    assert.deepEqual(t.c.db.activeExam,local.activeExam);
    assert.equal(t.c.pendingSyncConflict.manualOnly,true);
    assert.equal(t.log.rpcs.filter(r=>/save_estudo_state|resolveSyncConflict/.test(r.name)).length,0);
  }
});

// ==================== Bloco S2c — Contrato Integral de Recuperação e Compatibilidade ====================
const G1 = '11111111-1111-4111-8111-111111111111';
const G2 = '22222222-2222-4222-8222-222222222222';
const G3 = '33333333-3333-4333-8333-333333333333';

function setupFullS2c({
  cached = null,
  db = null,
  stateRevision = 0,
  stateRecoveryGeneration = null,
  knownS2Support = false,
  hasPending = false,
  hydratedUserId = undefined,
  confirmedBase = null,
  online = true,
  rpcHandler = null,
  fromHandler = null
} = {}) {
  const t = setup({ cached, db, stateRevision, hasPending, hydratedUserId, confirmedBase, online, rpcHandler });
  t.c.stateRecoveryGeneration = stateRecoveryGeneration;
  t.c.knownS2Support = knownS2Support;
  t.c.syncedSnapshotDigest = cached?.syncedDigest || null;
  t.c.currentView = 'home';
  t.c.loadVersionHistory = async () => {};
  t.c.canRestoreStudentVersion = () => true;
  t.c.showConfirmModal = async () => true;
  t.c.setTimeout = (fn, ms) => {
    (t.log.timers ||= []).push({ ms });
    return t.log.timers.length;
  };
  if (fromHandler) {
    t.c.supabaseClient.from = (table) => ({
      select: () => ({
        eq: () => ({
          maybeSingle: async () => fromHandler(table)
        })
      })
    });
  }
  // Carrega também retryPendingSyncConflict, restoreStudentVersion e o helper de leitura atômica (se existir)
  const extra =
    (html.includes('async function fetchRemoteStateWithGeneration(')
      ? slice('    async function fetchRemoteStateWithGeneration(', '    function rememberConfirmedMergeBase(')
      : slice('    async function fetchServerRecoveryGeneration(', '    function rememberConfirmedMergeBase(')) +
    slice('    async function retryPendingSyncConflict(', '    async function attemptAutomaticSyncMerge(') +
    slice('    async function restoreStudentVersion(', '    async function loadFromCloud(');
  vm.runInContext(extra, t.c);
  // Estende writeLocalNow do harness para preservar recoveryGeneration e syncedDigest como no index.html
  const origWrite = t.c.writeLocalNow;
  t.c.writeLocalNow = () => {
    origWrite();
    const cur = t.getCache();
    if (cur) {
      if (t.c.stateRecoveryGeneration) cur.recoveryGeneration = t.c.stateRecoveryGeneration;
      if (t.c.syncedSnapshotDigest) cur.syncedDigest = t.c.syncedSnapshotDigest;
      if (cur.syncConflict && t.c.pendingSyncConflict?.remoteRecoveryGeneration) {
        cur.syncConflict.remoteRecoveryGeneration = t.c.pendingSyncConflict.remoteRecoveryGeneration;
      }
    }
    return true;
  };
  return t;
}

test('S2c-C13: restoreStudentVersion com S2 ativo chama restore_estudo_state_version_v2 com geração e trata stale G1->G2 preservando P7/P9', async () => {
  const localP9 = p9MixedState();
  const remotePostRestore = makeState(['ev-restored-g2'], 550);
  const t = setupFullS2c({
    db: localP9,
    stateRevision: 5,
    stateRecoveryGeneration: G1,
    knownS2Support: true,
    hydratedUserId: 'student-a',
    rpcHandler: async (name, args) => {
      if (name === 'restore_estudo_state_version_v2') {
        assert.equal(args.p_expected_revision, 5);
        assert.equal(args.p_expected_recovery_generation, G1);
        return { data: [{ ok: false, stale: true, revision: 5, state_data: remotePostRestore, recovery_generation: G2 }], error: null };
      }
      throw new Error('RPC incorreta (não deveria usar RPC legada sem geração): ' + name);
    }
  });

  await t.c.restoreStudentVersion('ver-1');
  await flushMicrotasks();

  assert.equal(t.log.rpcs.filter((r) => r.name === 'restore_estudo_state_version_v2').length, 1, 'Deve chamar restore_estudo_state_version_v2');
  assert.ok(t.c.pendingSyncConflict, 'Stale por geração na restauração deve abrir conflito explícito');
  assert.equal(t.c.pendingSyncConflict.manualOnly, true);
  assert.equal(t.c.pendingSyncConflict.remoteRecoveryGeneration, G2);
  assert.deepEqual(t.c.db.activeExam, localP9.activeExam, 'Sessão mista P7/P9 deve permanecer intacta em memória');
});

test('S2c-C14: leitura atômica via get_estudo_state_snapshot bloqueia fallback silencioso para pré-S2 após suporte S2 conhecido', async () => {
  const localP9 = p9MixedState();
  let legacySelectCalls = 0;
  const t = setupFullS2c({
    cached: {
      __estudoCache: true,
      pending: true,
      revision: 5,
      recoveryGeneration: G1,
      syncedDigest: syncCore.computeStudentSnapshotDigest(localP9),
      data: localP9
    },
    rpcHandler: async (name) => {
      if (name === 'get_estudo_state_snapshot') {
        return { data: null, error: { code: 'PGRST202', status: 404, message: 'Could not find the function public.get_estudo_state_snapshot' } };
      }
      throw new Error('RPC inesperada: ' + name);
    },
    fromHandler: async () => {
      legacySelectCalls++;
      return { data: { data: makeState(['ev-wrong-fallback'], 600), revision: 5, updated_at: '2026-12-29T12:00:00Z' }, error: null };
    }
  });

  const ok = await t.c.loadFromCloud();
  await flushMicrotasks();

  assert.equal(ok, false, 'Erro de snapshot após S2 conhecido (cached.recoveryGeneration) deve falhar fechado (offline/erro)');
  assert.equal(legacySelectCalls, 0, 'Jamais pode fazer fallback silencioso para SELECT pré-S2 quando S2 já era conhecido');
  assert.equal(t.log.rpcs.filter((r) => r.name === 'get_estudo_state_snapshot').length, 1, 'Deve consultar get_estudo_state_snapshot');
  assert.deepEqual(t.c.db.activeExam, localP9.activeExam, 'Progresso local P7/P9 preservado em falha fechada');
});

test('S2c-C15: resposta incoerente/vazia (HTTP 200 sem linha) de get_estudo_state_snapshot falha fechado mesmo sem suporte S2 prévio', async () => {
  let legacySelectCalls = 0;
  const t = setupFullS2c({
    cached: { __estudoCache: true, pending: true, revision: 2, data: makeState(['ev-local'], 200) },
    rpcHandler: async (name) => {
      if (name === 'get_estudo_state_snapshot') {
        return { data: [], error: null }; // Linha de estudo_recovery_state ausente / contrato incoerente
      }
      throw new Error('RPC inesperada: ' + name);
    },
    fromHandler: async () => {
      legacySelectCalls++;
      return { data: { data: makeState(['ev-remote'], 200), revision: 2, updated_at: '2026-12-29T12:00:00Z' }, error: null };
    }
  });

  const ok = await t.c.loadFromCloud();
  await flushMicrotasks();

  assert.equal(ok, false, 'Resposta vazia/incoerente de get_estudo_state_snapshot não pode ser interpretada como pré-S2');
  assert.equal(legacySelectCalls, 0, 'Contrato incoerente não pode fazer downgrade para SELECT pré-S2');
  assert.deepEqual(t.c.db.studyEvents.map((e) => e.id), ['ev-local']);
});

test('S2c-C16: cache pré-S2 (sem recoveryGeneration) divergente exige escolha manual (sem auto-merge/push), e idêntico adota geração sem conflito', async () => {
  const localP9 = p9MixedState();
  const remoteNewer = makeState(['ev-remote-rev4'], 600);

  // (a) Cache limpo pré-S2 com rev 2 < rev 4 (conteúdo divergente com dados P7/P9) -> conflito manual obrigatório
  const tDivergedClean = setupFullS2c({
    cached: { __estudoCache: true, pending: false, revision: 2, data: localP9 },
    rpcHandler: async (name) => {
      if (name === 'get_estudo_state_snapshot') {
        return { data: [{ has_state: true, data: remoteNewer, revision: 4, updated_at: '2026-12-29T12:00:00Z', recovery_generation: G2 }], error: null };
      }
      throw new Error('RPC inesperada: ' + name);
    }
  });
  await tDivergedClean.c.loadFromCloud();
  await flushMicrotasks();
  assert.ok(tDivergedClean.c.pendingSyncConflict, 'Cache pré-S2 divergente (rev 2 < rev 4) deve abrir conflito explícito em vez de sobrescrever silenciosamente');
  assert.equal(tDivergedClean.c.pendingSyncConflict.manualOnly, true);
  assert.equal(tDivergedClean.c.pendingSyncConflict.remoteRecoveryGeneration, G2);
  assert.deepEqual(tDivergedClean.c.db.activeExam, localP9.activeExam);

  // (b) Cache pendente pré-S2 sem syncedDigest com rev 4 == rev 4 -> NÃO pode dar push automático!
  const tDivergedPending = setupFullS2c({
    cached: { __estudoCache: true, pending: true, revision: 4, data: localP9 },
    rpcHandler: async (name) => {
      if (name === 'get_estudo_state_snapshot') {
        return { data: [{ has_state: true, data: remoteNewer, revision: 4, updated_at: '2026-12-29T12:00:00Z', recovery_generation: G2 }], error: null };
      }
      throw new Error('Jamais pode disparar push cego para cache pré-S2 pendente: ' + name);
    }
  });
  await tDivergedPending.c.loadFromCloud();
  await flushMicrotasks();
  assert.ok(tDivergedPending.c.pendingSyncConflict);
  assert.equal(tDivergedPending.c.pendingSyncConflict.manualOnly, true);
  assert.equal(tDivergedPending.log.rpcs.filter((r) => /save_estudo_state/.test(r.name)).length, 0);

  // (c) Cache limpo pré-S2 com conteúdo idêntico ao remoto -> adota geração G2 sem falso conflito
  const tIdentical = setupFullS2c({
    cached: { __estudoCache: true, pending: false, revision: 4, data: localP9 },
    rpcHandler: async (name) => {
      if (name === 'get_estudo_state_snapshot') {
        return { data: [{ has_state: true, data: localP9, revision: 4, updated_at: '2026-12-29T12:00:00Z', recovery_generation: G2 }], error: null };
      }
      throw new Error('RPC inesperada: ' + name);
    }
  });
  await tIdentical.c.loadFromCloud();
  await flushMicrotasks();
  assert.equal(tIdentical.c.pendingSyncConflict, null, 'Cache pré-S2 idêntico ao servidor deve adotar geração sem falso conflito');
  assert.equal(tIdentical.c.stateRecoveryGeneration, G2);
});

test('S2c-C17: conta sem estado remoto (has_state=false) após restore em servidor S2 exige confirmação explícita sem push cego', async () => {
  const localP9 = p9MixedState();
  const t = setupFullS2c({
    cached: {
      __estudoCache: true,
      pending: false,
      revision: 3,
      recoveryGeneration: G1,
      syncedDigest: syncCore.computeStudentSnapshotDigest(localP9),
      data: localP9
    },
    rpcHandler: async (name) => {
      if (name === 'get_estudo_state_snapshot') {
        return { data: [{ has_state: false, data: null, revision: 0, updated_at: null, recovery_generation: G2 }], error: null };
      }
      throw new Error('Não pode enviar save automático sobre servidor restaurado sem estado remoto: ' + name);
    }
  });

  await t.c.loadFromCloud();
  await flushMicrotasks();

  assert.equal(t.log.rpcs.filter((r) => /save_estudo_state/.test(r.name)).length, 0, 'Zero push automático');
  assert.ok(t.c.pendingSyncConflict, 'Deve abrir conflito manual quando servidor S2 restaurado está sem estado remoto para conta já sincronizada');
  assert.equal(t.c.pendingSyncConflict.manualOnly, true);
  assert.equal(t.c.pendingSyncConflict.canResolve, true);
  assert.equal(t.c.pendingSyncConflict.remoteRevision, 0);
  assert.equal(t.c.pendingSyncConflict.remoteRecoveryGeneration, G2);
  assert.deepEqual(t.c.db.activeExam, localP9.activeExam);
});

test('S2c-C18: mudança de geração entre stale (G2) e reconsulta atômica (G3), e em retryPendingSyncConflict, vincula conflito à geração mais recente (G3)', async () => {
  const localP9 = p9MixedState();
  const remoteG3 = makeState(['ev-g3-restored'], 700);
  const t = setupFullS2c({
    db: localP9,
    stateRevision: 5,
    stateRecoveryGeneration: G1,
    knownS2Support: true,
    hasPending: true,
    hydratedUserId: 'student-a',
    confirmedBase: localP9,
    rpcHandler: async (name) => {
      if (name === 'save_estudo_state_v2') {
        return { data: [{ ok: false, stale: true, revision: 5, recovery_generation: G2 }], error: null };
      }
      if (name === 'get_estudo_state_snapshot') {
        return { data: [{ has_state: true, data: remoteG3, revision: 6, updated_at: '2026-12-29T12:15:00Z', recovery_generation: G3 }], error: null };
      }
      throw new Error('RPC inesperada: ' + name);
    }
  });

  await t.c.pushStudentState();
  await flushMicrotasks();

  assert.ok(t.c.pendingSyncConflict);
  assert.equal(t.c.pendingSyncConflict.manualOnly, true);
  assert.equal(t.c.pendingSyncConflict.remoteRevision, 6, 'Reconsulta atômica deve trazer revisão 6 casada com G3');
  assert.equal(t.c.pendingSyncConflict.remoteRecoveryGeneration, G3, 'Conflito deve se vincular à geração G3 devolvida junto com os dados');
  assert.equal(t.log.rpcs.filter((r) => r.name === 'get_estudo_state_snapshot').length, 1);

  // Agora retryPendingSyncConflict recebe G3 novamente via get_estudo_state_snapshot
  const refreshed = await t.c.retryPendingSyncConflict();
  assert.equal(refreshed, true);
  assert.equal(t.c.pendingSyncConflict.remoteRecoveryGeneration, G3);
  assert.equal(t.log.rpcs.filter((r) => r.name === 'get_estudo_state_snapshot').length, 2);
});

test('S2c-C19: rejeição 42501 em RPC legada (enforcement S2) pausa retentativas, preserva cache pendente e orienta recarregar aplicativo', async () => {
  const localP9 = p9MixedState();
  const t = setupFullS2c({
    db: localP9,
    stateRevision: 5,
    stateRecoveryGeneration: null,
    hasPending: true,
    hydratedUserId: 'student-a',
    rpcHandler: async (name) => {
      if (name === 'save_estudo_state') {
        return { data: null, error: { code: '42501', status: 403, message: 'permission denied for function save_estudo_state' } };
      }
      throw new Error('RPC inesperada: ' + name);
    }
  });

  await t.c.pushStudentState();
  await flushMicrotasks();

  assert.equal(t.c.hasPendingCloudSync, true, 'Pendência preservada');
  assert.equal((t.log.timers || []).length, 0, 'Enforcement em RPC legada não pode agendar retryTimer infinito');
  assert.ok(t.getCache()?.pending === true && t.getCache().data.activeExam.id === 'mix-1', 'Cache local P7/P9 preservado');
  const lastPill = t.log.pills[t.log.pills.length - 1]?.txt || '';
  assert.match(lastPill, /atualiz|recarreg/i, 'Pill deve orientar atualização da página em vez de apenas Sessão expirada (recebeu: ' + lastPill + ')');
  assert.ok(t.log.toasts.some((m) => /atualiz|recarreg/i.test(m)), 'Toast deve orientar recarregar a página preservando progresso');
});

test('S2c-C20: fetchRemoteStateWithGeneration falha fechado para cardinalidade, data/revisão inválidos e combinações incoerentes de has_state/data/revision/updated_at', async () => {
  const validTs = '2026-12-29T12:00:00.000Z';
  const validRow = { has_state: true, data: { history: [] }, revision: 7, updated_at: validTs, recovery_generation: G1 };
  const invalidPayloads = [
    ['has_state:true com data:null e rev 7 (defeito 1)', [{ has_state: true, data: null, revision: 7, updated_at: validTs, recovery_generation: G1 }]],
    ['has_state:true com revision string lixo (defeito 2)', [{ has_state: true, data: { history: [] }, revision: 'garbage', updated_at: validTs, recovery_generation: G1 }]],
    ['has_state:false com data/revision preenchidos (defeito 3)', [{ has_state: false, data: { history: [1] }, revision: 7, updated_at: null, recovery_generation: G1 }]],
    ['cardinalidade vazia []', []],
    ['cardinalidade múltipla (2 linhas)', [validRow, validRow]],
    ['payload escalar inválido', 'unexpected-string'],
    ['has_state:true com data array', [{ has_state: true, data: [], revision: 7, updated_at: validTs, recovery_generation: G1 }]],
    ['has_state:true com revision 0', [{ has_state: true, data: {}, revision: 0, updated_at: validTs, recovery_generation: G1 }]],
    ['has_state:true com revision negativa', [{ has_state: true, data: {}, revision: -1, updated_at: validTs, recovery_generation: G1 }]],
    ['has_state:true com revision decimal', [{ has_state: true, data: {}, revision: 2.5, updated_at: validTs, recovery_generation: G1 }]],
    ['has_state:true com revision fora de safe integer', [{ has_state: true, data: {}, revision: '9007199254740993', updated_at: validTs, recovery_generation: G1 }]],
    ['has_state:true com updated_at null', [{ has_state: true, data: {}, revision: 7, updated_at: null, recovery_generation: G1 }]],
    ['has_state:true com updated_at inválido', [{ has_state: true, data: {}, revision: 7, updated_at: 'not-a-timestamp', recovery_generation: G1 }]],
    ['has_state:false com revision > 0 e data null', [{ has_state: false, data: null, revision: 7, updated_at: null, recovery_generation: G1 }]],
    ['has_state:false com updated_at preenchido', [{ has_state: false, data: null, revision: 0, updated_at: validTs, recovery_generation: G1 }]],
    ['has_state:false com data objeto vazio', [{ has_state: false, data: {}, revision: 0, updated_at: null, recovery_generation: G1 }]],
    ['has_state:false com revision lixo', [{ has_state: false, data: null, revision: 'garbage', updated_at: null, recovery_generation: G1 }]]
  ];

  for (const [label, rpcData] of invalidPayloads) {
    let legacyCalls = 0;
    const t = setupFullS2c({
      knownS2Support: true,
      stateRecoveryGeneration: G1,
      fromHandler: async () => { legacyCalls++; return { data: null, error: null }; },
      rpcHandler: async (name) => {
        if (name === 'get_estudo_state_snapshot') return { data: rpcData, error: null };
        throw new Error('RPC inesperada: ' + name);
      }
    });
    await assert.rejects(
      () => t.c.fetchRemoteStateWithGeneration('student-a', 1, { knownRecoveryGeneration: G1 }),
      /incoerente|inválid/i,
      'Deveria rejeitar fail-closed: ' + label
    );
    assert.equal(legacyCalls, 0, 'Não pode cair para SELECT pré-S2 em: ' + label);
    assert.equal(t.c.knownS2Support, true, 'knownS2Support não pode sofrer downgrade em: ' + label);
  }

  // Controle positivo: estados históricos válidos (incl. {} mínimo, bigint em string e has_state:false coerente) continuam aceitos
  const validPayloads = [
    [{ has_state: true, data: {}, revision: 1, updated_at: validTs, recovery_generation: G1 }, 1, {}],
    [{ has_state: true, data: { history: [] }, revision: '7', updated_at: '2026-12-29T12:00:00+00:00', recovery_generation: G1 }, 7, { history: [] }],
    [{ has_state: false, data: null, revision: 0, updated_at: null, recovery_generation: G1 }, null, null]
  ];
  for (const [row, expectedRev, expectedData] of validPayloads) {
    const t = setupFullS2c({
      rpcHandler: async (name) => {
        if (name === 'get_estudo_state_snapshot') return { data: [row], error: null };
        throw new Error('RPC inesperada: ' + name);
      }
    });
    const res = await t.c.fetchRemoteStateWithGeneration('student-a', 1);
    assert.equal(res.s2Supported, true);
    assert.equal(res.recoveryGeneration, G1);
    assert.equal(t.c.knownS2Support, true);
    if (expectedRev === null) {
      assert.equal(res.remote, null);
    } else {
      assert.equal(res.remote.revision, expectedRev);
      assert.deepEqual(res.remote.data, expectedData);
    }
  }
});

test('S2c-C21: cache limpo P7/P9 não é sobrescrito por resposta inválida mesmo com revisão remota maior (rev 7 > rev 5, mesma G1) e recupera após resposta válida', async () => {
  const localP9 = p9MixedState();
  const validRev7 = {
    ...p9MixedState(),
    updatedAt: 999,
    studyEvents: [...localP9.studyEvents, { id: 'ev-valid-rev7', title: 'Valido Rev 7', date: '2026-12-29', type: 'goal', completed: false, notes: '' }]
  };
  let callIndex = 0;
  let legacyCalls = 0;
  const responses = [
    // 1) Defeito crítico: revisão remota MAIOR (7 > 5) na mesma geração G1, mas data: null -> jamais pode aplicar {} sobre cache limpo!
    [{ has_state: true, data: null, revision: 7, updated_at: '2026-12-29T12:05:00Z', recovery_generation: G1 }],
    // 2) has_state:false incoerente com dados e revisão 7 -> jamais pode interpretar como remote:null!
    [{ has_state: false, data: { history: [1] }, revision: 7, updated_at: null, recovery_generation: G1 }],
    // 3) Resposta válida na rev 7 -> recupera normalmente
    [{ has_state: true, data: validRev7, revision: 7, updated_at: '2026-12-29T12:06:00Z', recovery_generation: G1 }]
  ];

  const t = setupFullS2c({
    cached: {
      __estudoCache: true,
      pending: false,
      revision: 5,
      recoveryGeneration: G1,
      syncedDigest: syncCore.computeStudentSnapshotDigest(localP9),
      data: localP9
    },
    knownS2Support: true,
    stateRecoveryGeneration: G1,
    fromHandler: async () => { legacyCalls++; return { data: null, error: null }; },
    rpcHandler: async (name) => {
      if (name === 'get_estudo_state_snapshot') {
        const next = responses[callIndex++];
        return { data: next, error: null };
      }
      throw new Error('RPC de escrita/merge proibida sob resposta inválida: ' + name);
    }
  });

  // Tentativa 1 (has_state:true, data:null, rev 7)
  const ok1 = await t.c.loadFromCloud();
  await flushMicrotasks();
  assert.equal(ok1, false, 'Resposta inválida com rev 7 > rev 5 deve falhar fechado');
  assert.equal(legacyCalls, 0, 'Sem downgrade para SELECT pré-S2');
  assert.equal(t.c.knownS2Support, true, 'Suporte S2 conhecido preservado');
  assert.equal(t.c.stateRevision, 5, 'Revisão local preservada');
  assert.deepEqual(t.c.db.activeExam, localP9.activeExam, 'Sessão mista P7/P9 (banca, notas, transições) preservada em memória');
  assert.deepEqual(t.getCache().data.activeExam, localP9.activeExam, 'Cache limpo P7/P9 intacto no armazenamento');
  assert.equal(t.log.rpcs.filter((r) => /save_estudo_state|resolve_estudo_sync_conflict/.test(r.name)).length, 0);

  // Tentativa 2 (has_state:false, data:{history:[1]}, rev 7)
  const ok2 = await t.c.loadFromCloud();
  await flushMicrotasks();
  assert.equal(ok2, false, 'Resposta incoerente has_state:false deve falhar fechado');
  assert.equal(legacyCalls, 0);
  assert.equal(t.c.knownS2Support, true);
  assert.deepEqual(t.c.db.activeExam, localP9.activeExam, 'Metadados P7/P9 continuam preservados');
  assert.equal(t.log.rpcs.filter((r) => /save_estudo_state|resolve_estudo_sync_conflict/.test(r.name)).length, 0);

  // Tentativa 3 (resposta válida na rev 7) -> recupera e sincroniza
  const ok3 = await t.c.loadFromCloud();
  await flushMicrotasks();
  assert.equal(ok3, true, 'Deve recuperar assim que o servidor responder com snapshot válido');
  assert.equal(t.c.cloudReady, true);
  assert.equal(t.c.stateRevision, 7);
  assert.equal(t.c.stateRecoveryGeneration, G1);
  assert.ok(t.c.db.studyEvents.some((e) => e.id === 'ev-valid-rev7'));
  assert.equal(t.c.db.activeExam.questions[0].banca, 'FGV');
  assert.equal(legacyCalls, 0);
});

test('S2c-C22: cache pendente P7/P9 é preservado sem push/auto-merge/downgrade sob respostas inválidas e retoma push seguro após resposta válida', async () => {
  const baseP9 = p9MixedState();
  const pendingP9 = {
    ...p9MixedState(),
    updatedAt: 850,
    studyEvents: [...baseP9.studyEvents, { id: 'ev-pending-local', title: 'Pendente P9', date: '2026-12-29', type: 'goal', completed: false, notes: '' }]
  };
  let snapshotCall = 0;
  let legacyCalls = 0;
  const snapshots = [
    // 1) revision lixo -> falha fechada
    [{ has_state: true, data: { history: [] }, revision: 'garbage', updated_at: '2026-12-29T12:00:00Z', recovery_generation: G1 }],
    // 2) cardinalidade 2 -> falha fechada
    [
      { has_state: true, data: baseP9, revision: 5, updated_at: '2026-12-29T12:00:00Z', recovery_generation: G1 },
      { has_state: true, data: baseP9, revision: 6, updated_at: '2026-12-29T12:01:00Z', recovery_generation: G1 }
    ],
    // 3) resposta válida na rev 5 (mesma base/geração G1) -> permite push controlado para rev 6
    [{ has_state: true, data: baseP9, revision: 5, updated_at: '2026-12-29T12:02:00Z', recovery_generation: G1 }]
  ];

  const t = setupFullS2c({
    cached: {
      __estudoCache: true,
      pending: true,
      revision: 5,
      recoveryGeneration: G1,
      syncedDigest: null,
      data: pendingP9
    },
    knownS2Support: true,
    stateRecoveryGeneration: G1,
    fromHandler: async () => { legacyCalls++; return { data: null, error: null }; },
    rpcHandler: async (name, args) => {
      if (name === 'get_estudo_state_snapshot') {
        return { data: snapshots[snapshotCall++], error: null };
      }
      if (name === 'save_estudo_state_v2') {
        assert.equal(args.p_expected_revision, 5);
        assert.equal(args.p_expected_recovery_generation, G1);
        return { data: [{ ok: true, stale: false, revision: 6, recovery_generation: G1 }], error: null };
      }
      throw new Error('RPC inesperada: ' + name);
    }
  });
  const canonicalBaseDigest = t.c.computeStateDigest(baseP9);
  t.getCache().syncedDigest = canonicalBaseDigest;
  t.c.syncedSnapshotDigest = canonicalBaseDigest;

  // Tentativas 1 e 2: respostas inválidas preservam pendência e bloqueiam push/merge/downgrade
  assert.equal(await t.c.loadFromCloud(), false);
  await flushMicrotasks();
  assert.equal(await t.c.loadFromCloud(), false);
  await flushMicrotasks();

  assert.equal(legacyCalls, 0, 'Sem fallback para SELECT pré-S2');
  assert.equal(t.c.knownS2Support, true, 'Suporte S2 conhecido mantido');
  assert.equal(t.c.hasPendingCloudSync, true, 'Pendência preservada');
  assert.equal(t.getCache().pending, true, 'Cache pendente preservado');
  assert.deepEqual(t.c.db.activeExam, pendingP9.activeExam, 'Sessão mista P7/P9 preservada');
  assert.ok(t.c.db.studyEvents.some((e) => e.id === 'ev-pending-local'), 'Edição pendente preservada');
  assert.equal(t.log.rpcs.filter((r) => /save_estudo_state|resolve_estudo_sync_conflict/.test(r.name)).length, 0,
    'Nenhum push ou auto-merge disparado sob respostas inválidas');

  // Tentativa 3: resposta válida na rev 5 -> retoma sincronização segura para rev 6
  assert.equal(await t.c.loadFromCloud(), true);
  await flushMicrotasks();
  assert.equal(t.c.stateRevision, 6);
  assert.equal(t.c.hasPendingCloudSync, false);
  assert.equal(t.c.cloudReady, true);
  assert.equal(t.log.rpcs.filter((r) => r.name === 'save_estudo_state_v2').length, 1);
  assert.equal(t.c.db.activeExam.questions[0].banca, 'FGV');
  assert.equal(t.c.db.activeExam.notes[0], baseP9.activeExam.notes[0]);
  assert.equal(legacyCalls, 0);
});

