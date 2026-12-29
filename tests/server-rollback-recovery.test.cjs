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
