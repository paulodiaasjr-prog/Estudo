'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const syncCore = require('../public/sync-core.js');
const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');

function sliceFunction(source, name) {
  const re = new RegExp(`(^    (?:async )?function ${name}\\([\\s\\S]*?^    \\})`, 'm');
  const m = source.match(re);
  assert.ok(m, `Function ${name} not found in public/index.html`);
  return m[1];
}

const G1 = '11111111-1111-4111-8111-111111111111';
const G2 = '22222222-2222-4222-8222-222222222222';

function makeEmptyState(overrides = {}) {
  return {
    schemaVersion: 2,
    history: [],
    activeExam: null,
    activeExams: [],
    theme: 'dark',
    uiThemeVersion: 2,
    updatedAt: 0,
    srs: {},
    srsConfig: { preset: 'default', batchLimit: 15, includeUncertain: true },
    studyEvents: [],
    bankStudy: { favorites: {}, review: {}, consulted: {}, errorArchive: {} },
    ...overrides
  };
}

function createA19Harness({ cached = null, remote = null, remoteGen = null } = {}) {
  const log = { pushes: [], conflicts: [], pills: [] };
  const loadFromCloudSrc = sliceFunction(html, 'loadFromCloudOnce');
  const hasDataSrc = sliceFunction(html, 'hasStudentData');
  const hasEditedPrefsSrc = sliceFunction(html, 'hasModifiedStudentPreferences');

  const ctx = {
    console,
    Date,
    Number,
    Boolean,
    String,
    Array,
    Object,
    Math,
    JSON,
    clearTimeout,
    setTimeout,
    saveDebounceTimer: null,
    cloudLoadRetryTimer: null,
    cloudLoadPromise: null,
    cloudLoadGeneration: 0,
    cloudLoadUserId: null,
    loadFromCloud: () => {},
    navigator: { onLine: true },
    HAS_SUPABASE_SYNC: true,
    SRS_PRESETS: { default: [1, 3, 7], intensive: [1, 2, 4], light: [2, 5, 10] },
    activeUser: { id: 'user-a19' },
    authGeneration: 1,
    hydratedUserId: null,
    hydratedGeneration: 0,
    db: makeEmptyState(),
    stateRevision: 0,
    stateRecoveryGeneration: null,
    knownS2Support: false,
    syncedSnapshotDigest: null,
    confirmedMergeBase: null,
    pendingManualSyncIntent: null,
    pendingSyncConflict: null,
    restoreOperation: null,
    conflictResolutionOperation: null,
    hasPendingCloudSync: false,
    cloudStale: false,
    cloudReady: false,
    cloudSyncFailed: false,
    supabaseClient: {},
    readUserCache: () => cached,
    writeLocalNow: () => true,
    applyLoadedDb: (data) => {
      ctx.db = makeEmptyState(data && typeof data === 'object' ? JSON.parse(JSON.stringify(data)) : {});
    },
    serializeStudentState: (src) => JSON.parse(JSON.stringify(src || ctx.db)),
    buildLoadedStudentDb: (src) => makeEmptyState(src && typeof src === 'object' ? src : {}),
    computeStateDigest: (v) => syncCore.computeStudentSnapshotDigest(v),
    rememberConfirmedMergeBase: (data, rev) => { ctx.confirmedMergeBase = { data, rev }; },
    refreshCurrentView: () => {},
    setSyncPill: (kind, text) => log.pills.push({ kind, text }),
    fetchRemoteStateWithGeneration: async () => ({ remote, recoveryGeneration: remoteGen }),
    registerSyncConflict: (remoteData, remoteRev, remoteUpdatedAt, localRev, canResolve, manualOnly, gen) => {
      ctx.pendingSyncConflict = { remoteData, remoteRev, remoteUpdatedAt, localRev, canResolve, manualOnly, remoteRecoveryGeneration: gen };
      ctx.cloudStale = true;
      log.conflicts.push(ctx.pendingSyncConflict);
    },
    pushStudentState: async () => {
      log.pushes.push(JSON.parse(JSON.stringify(ctx.db)));
      ctx.stateRevision += 1;
      ctx.hasPendingCloudSync = false;
      return true;
    }
  };

  vm.runInNewContext(
    `${hasDataSrc}\n${hasEditedPrefsSrc}\n${loadFromCloudSrc}\nthis.loadFromCloudOnce = loadFromCloudOnce; this.hasModifiedStudentPreferences = hasModifiedStudentPreferences;`,
    ctx
  );
  return { ctx, log };
}

test('A-19: brand-new account with untouched default preferences stays clean at rev 0 without unnecessary push (Pré-S2 and Pós-S2c)', async () => {
  for (const remoteGen of [null, G1]) {
    const { ctx, log } = createA19Harness({
      cached: {
        __estudoCache: true,
        revision: 0,
        pending: false,
        ...(remoteGen ? { recoveryGeneration: remoteGen } : {}),
        data: makeEmptyState()
      },
      remote: null,
      remoteGen
    });
    await ctx.loadFromCloudOnce();
    assert.equal(log.pushes.length, 0, `Should not push untouched default preferences (remoteGen=${remoteGen})`);
    assert.equal(log.conflicts.length, 0, `Should not open false conflict on clean reload (remoteGen=${remoteGen})`);
    assert.equal(ctx.stateRevision, 0);
    assert.equal(ctx.hasPendingCloudSync, false);
  }
});

test('A-19: brand-new account with offline theme + srsConfig edits (zero study history) preserves and pushes rev 0->1 (Pré-S2 and Pós-S2c)', async () => {
  const edited = makeEmptyState({
    theme: 'light',
    uiThemeVersion: 2,
    srsConfig: { preset: 'intensive', batchLimit: 25, includeUncertain: false }
  });
  for (const remoteGen of [null, G1]) {
    const { ctx, log } = createA19Harness({
      cached: {
        __estudoCache: true,
        revision: 0,
        pending: true,
        ...(remoteGen ? { recoveryGeneration: remoteGen } : {}),
        data: edited
      },
      remote: null,
      remoteGen
    });
    await ctx.loadFromCloudOnce();
    assert.equal(log.conflicts.length, 0, `Same-gen brand-new offline prefs must not open false conflict (remoteGen=${remoteGen})`);
    assert.equal(log.pushes.length, 1, `Offline preference edits must push rev 0->1 (remoteGen=${remoteGen})`);
    assert.equal(ctx.stateRevision, 1);
    assert.equal(ctx.db.theme, 'light');
    assert.deepEqual(ctx.db.srsConfig, { preset: 'intensive', batchLimit: 25, includeUncertain: false });
    if (remoteGen) assert.equal(ctx.stateRecoveryGeneration, G1);
  }
});

test('A-19 + S2c guard: offline preference edit under rotated recovery generation (G1 != G2) opens explicit conflict without blind push', async () => {
  const edited = makeEmptyState({ theme: 'light', uiThemeVersion: 2 });
  const { ctx, log } = createA19Harness({
    cached: {
      __estudoCache: true,
      revision: 0,
      pending: true,
      recoveryGeneration: G1,
      data: edited
    },
    remote: null,
    remoteGen: G2
  });
  await ctx.loadFromCloudOnce();
  assert.equal(log.pushes.length, 0, 'Must never blind-push across rotated generation G1->G2');
  assert.equal(log.conflicts.length, 1);
  assert.equal(log.conflicts[0].manualOnly, true);
  assert.equal(log.conflicts[0].remoteRecoveryGeneration, G2);
});

test('A-17: deleteLibraryOrigin enforces admin guard, normalizes origin, isolates delete target, and guards identity/generation', async () => {
  const fnSrc = sliceFunction(html, 'deleteLibraryOrigin');
  const normSrc = sliceFunction(html, 'normalizeOriginName');

  function makeAdminCtx({ isAdmin = true, deleteError = null, switchIdentityMidFlight = false } = {}) {
    const calls = { deleted: [], loaded: 0, renderedBank: 0, renderedAdmin: 0 };
    const ctx = {
      isAdmin,
      activeUser: { id: 'admin-1' },
      authGeneration: 7,
      selectedBankOrigin: 'Material Alvo',
      runIdentityScoped: async (ownerId, gen, fn) => fn(),
      supabaseClient: {
        from: (table) => ({
          delete: () => ({
            eq: async (col, val) => {
              calls.deleted.push({ table, col, val });
              if (switchIdentityMidFlight) ctx.authGeneration = 8;
              return { error: deleteError };
            }
          })
        })
      },
      loadLibrary: async () => { calls.loaded++; },
      renderBankView: () => { calls.renderedBank++; },
      renderAdminView: () => { calls.renderedAdmin++; }
    };
    vm.runInNewContext(`${normSrc}\n${fnSrc}\nthis.deleteLibraryOrigin = deleteLibraryOrigin;`, ctx);
    return { ctx, calls };
  }

  // 1) Non-admin rejected with zero DB calls
  const nonAdmin = makeAdminCtx({ isAdmin: false });
  await assert.rejects(() => nonAdmin.ctx.deleteLibraryOrigin('Material Alvo'), /administradores/i);
  assert.equal(nonAdmin.calls.deleted.length, 0);

  // 2) Admin normalizes batch suffix/spaces and targets exact origin only
  const adminOk = makeAdminCtx({ isAdmin: true });
  const ok = await adminOk.ctx.deleteLibraryOrigin('  Material Alvo (Lote 2)  ');
  assert.equal(ok, true);
  assert.deepEqual(adminOk.calls.deleted, [{ table: 'estudo_bank_questions', col: 'origin', val: 'Material Alvo' }]);
  assert.equal(adminOk.ctx.selectedBankOrigin, null);
  assert.equal(adminOk.calls.loaded, 1);
  assert.equal(adminOk.calls.renderedBank, 1);
  assert.equal(adminOk.calls.renderedAdmin, 1);

  // 3) Identity/generation change mid-flight aborts post-delete reload/render
  const staleAdmin = makeAdminCtx({ isAdmin: true, switchIdentityMidFlight: true });
  const res = await staleAdmin.ctx.deleteLibraryOrigin('Material Alvo');
  assert.equal(res, false);
  assert.equal(staleAdmin.calls.loaded, 0);
  assert.equal(staleAdmin.calls.renderedBank, 0);
});

test('Auth/A-19: redundant same-user SIGNED_IN during in-flight INITIAL_SESSION does not bump authGeneration or abort push ACK', async () => {
  const fnSrc = sliceFunction(html, 'handleAuthSession');
  let releaseHydration;
  const hydrationGate = new Promise((r) => { releaseHydration = r; });
  const processed = [];

  const ctx = {
    console,
    Promise,
    STORAGE_KEY: 'estudo_student_cache_v1',
    HAS_SUPABASE_SYNC: true,
    activeUser: null,
    userStorageKey: null,
    hydratedUserId: null,
    authMode: 'login',
    authGeneration: 0,
    authPendingCount: 0,
    authQueue: Promise.resolve(),
    checkpointAuthTransition: () => null,
    processAuthSession: async (session, eventName, generation) => {
      processed.push({ userId: session?.user?.id || null, eventName, generation });
      if (eventName === 'INITIAL_SESSION') await hydrationGate;
      return true;
    }
  };
  vm.runInNewContext(`${fnSrc}\nthis.handleAuthSession = handleAuthSession;`, ctx);

  // Start INITIAL_SESSION for user-1 (stays pending while hydrating / pushing offline prefs)
  const p1 = ctx.handleAuthSession({ user: { id: 'user-1', email: 'u1@example.test' } }, 'INITIAL_SESSION');
  assert.equal(ctx.authGeneration, 1);
  assert.equal(ctx.authPendingCount, 1);

  // Duplicate SIGNED_IN for same user-1 arrives mid-hydration (e.g. @supabase/supabase-js v2.111+)
  const p2 = ctx.handleAuthSession({ user: { id: 'user-1', email: 'u1@example.test' } }, 'SIGNED_IN');
  assert.equal(ctx.authGeneration, 1, 'Same-user SIGNED_IN mid-hydration must NOT bump authGeneration');
  assert.equal(p2, p1, 'Must coalesce onto existing authQueue');

  // PASSWORD_RECOVERY or user switch MUST still bump authGeneration immediately
  const pRec = ctx.handleAuthSession({ user: { id: 'user-1', email: 'u1@example.test' } }, 'PASSWORD_RECOVERY');
  assert.equal(ctx.authGeneration, 2, 'PASSWORD_RECOVERY must bump authGeneration immediately');

  const pSwitch = ctx.handleAuthSession({ user: { id: 'user-2', email: 'u2@example.test' } }, 'SIGNED_IN');
  assert.equal(ctx.authGeneration, 3, 'Different user SIGNED_IN must bump authGeneration immediately');

  releaseHydration();
  await Promise.all([p1, p2, pRec, pSwitch]);
  assert.equal(processed.filter((x) => x.userId === 'user-1' && x.eventName === 'SIGNED_IN').length, 0);
});

