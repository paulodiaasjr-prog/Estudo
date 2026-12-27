// R-03: resolução concorrente de conflitos de sincronização, preservação de edições locais,
// guarda de identidade/geração Auth e tratamento de respostas perdidas sem presumir falha.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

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

const baseState = (extra = {}) => ({
  schemaVersion: 1,
  updatedAt: 100,
  theme: 'dark',
  studyEvents: [{ id: 'ev-local', title: 'Local' }],
  srsConfig: { preset: 'intensive', batchLimit: 15, includeUncertain: true },
  ...extra
});

const cloudState = (extra = {}) => ({
  schemaVersion: 1,
  updatedAt: 110,
  theme: 'dark',
  studyEvents: [{ id: 'ev-cloud', title: 'Cloud' }],
  srsConfig: { preset: 'longterm', batchLimit: 15, includeUncertain: true },
  ...extra
});

function setup({
  manualOnly = false,
  writeOk = true,
  remoteRevision = 5,
  localRevision = 4,
  saveInFlightPromise = null,
  confirmedBase = null,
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
      focused: false,
      focus() { this.focused = true; },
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

  const cache = new Map();
  const rpcCalls = [];
  const getCalls = [];
  const log = { applies: [], toasts: [], pills: [], bases: [], refreshes: 0, pushes: 0, modals: 0, hiddenModals: 0 };
  let quota = !writeOk;

  const conflict = {
    remoteData: cloudState(),
    remoteRevision,
    remoteUpdatedAt: '2026-12-27T10:00:00.000Z',
    localRevision,
    detectedAt: '2026-12-27T10:00:01.000Z',
    canResolve: true,
    manualOnly
  };

  const c = {
    HAS_SUPABASE_SYNC: true,
    MAX_STUDENT_STATE_BYTES: 8 * 1024 * 1024,
    SRS_PRESETS: { default: [], intensive: [], longterm: [] },
    syncCore,
    activeUser: { id: 'user-a' },
    userStorageKey: 'estudo_student_cache_v1:user-a',
    authGeneration: 1,
    hydratedUserId: 'user-a',
    stateRevision: localRevision,
    cloudReady: false,
    cloudStale: true,
    cloudSyncFailed: false,
    hasPendingCloudSync: true,
    pendingSyncConflict: conflict,
    restoreOperation: null,
    conflictResolutionOperation: null,
    saveInFlight: Boolean(saveInFlightPromise),
    saveInFlightPromise,
    confirmedMergeBase: confirmedBase ? { userId: 'user-a', revision: localRevision, data: confirmedBase } : null,
    quotaWarned: false,
    localDebounceTimer: null,
    cloudLoadRetryTimer: null,
    navigator: { onLine: true },
    db: baseState(),
    $,
    clearTimeout: () => {},
    localStorage: {
      getItem: (k) => cache.get(k) ?? null,
      setItem: (k, v) => { if (quota) throw new Error('quota'); cache.set(k, v); }
    },
    serializeStudentState: (src) => src || c.db,
    buildLoadedStudentDb: (d) => d || {},
    hasStudentData: () => true,
    summarizeStudentVersion: (s) => JSON.stringify(s || {}),
    applyLoadedDb: (s) => { log.applies.push(JSON.parse(JSON.stringify(s))); c.db = JSON.parse(JSON.stringify(s)); },
    rememberConfirmedMergeBase: (data, rev) => { log.bases.push({ data, rev }); c.confirmedMergeBase = { userId: c.activeUser?.id, revision: rev, data }; },
    mergeBaseForRevision: (rev) => (c.confirmedMergeBase && c.confirmedMergeBase.userId === c.activeUser?.id && c.confirmedMergeBase.revision === rev ? c.confirmedMergeBase.data : null),
    setSyncPill: (st, txt) => { log.pills.push({ st, txt }); },
    showToast: (msg) => { log.toasts.push(msg); },
    refreshCurrentView: () => { log.refreshes++; },
    scheduleCloudLoadRetry: () => {},
    pushStudentState: async () => { log.pushes++; },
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
      })
    }
  };

  vm.createContext(c);
  const code =
    slice('    function readUserCache(', '    async function loadDb(') +
    slice('    function mergeIndependentStudentVersions(', '    async function loadVersionHistory(') +
    (includeCloudLoad ? slice('    async function loadFromCloud(', '    // Grava apenas os dados pessoais.') : '');
  vm.runInContext(code, c);

  const origShow = c.showSyncConflictModal;
  c.showSyncConflictModal = (...args) => { log.modals++; return origShow(...args); };
  const origHide = c.hideSyncConflictModal;
  c.hideSyncConflictModal = (...args) => { log.hiddenModals++; return origHide(...args); };

  return {
    c, $, cache, rpcCalls, getCalls, log,
    setQuota: (v) => { quota = v; },
    readCache: () => (cache.has(c.userStorageKey) ? JSON.parse(cache.get(c.userStorageKey)) : null)
  };
}

test('R-03: impede resoluções simultâneas ou duplicadas do mesmo conflito (clique duplo e durante saveInFlight)', async () => {
  const saveGate = deferred();
  const t = setup({ saveInFlightPromise: saveGate.promise });

  // Dispara duas escolhas concorrentes enquanto saveInFlightPromise ainda aguarda
  const p1 = t.c.resolveSyncConflict('device');
  const p2 = t.c.resolveSyncConflict('cloud');
  const p3 = t.c.resolveSyncConflict('device');

  // Botões devem estar imediatamente bloqueados
  assert.equal(t.$('btnKeepLocalVersion').disabled, true);
  assert.equal(t.$('btnUseCloudVersion').disabled, true);

  saveGate.resolve();
  await tick(); await tick();

  assert.equal(t.rpcCalls.length, 1, 'deve disparar exatamente uma RPC resolve_estudo_sync_conflict_v2');
  assert.equal(t.rpcCalls[0].args.p_choice, 'device');

  // Tentativa adicional enquanto a RPC está em voo também deve ser ignorada
  const p4 = t.c.resolveSyncConflict('cloud');
  assert.equal(t.rpcCalls.length, 1);

  t.rpcCalls[0].resolve({ data: [{ ok: true, stale: false, revision: 6, latest_data: baseState(), conflict_id: 'cid-1' }], error: null });
  await Promise.all([p1, p2, p3, p4]);
  assert.equal(t.rpcCalls.length, 1);
  assert.equal(t.c.stateRevision, 6);
  assert.equal(t.c.pendingSyncConflict, null);
});

test('R-03: retryPendingSyncConflict e loadFromCloud ficam bloqueados enquanto resolveSyncConflict está em voo', async () => {
  const t = setup({ includeCloudLoad: true });
  const p = t.c.resolveSyncConflict('device');
  await tick();
  assert.equal(t.rpcCalls.length, 1);

  const retryP = t.c.retryPendingSyncConflict();
  const loadP = t.c.loadFromCloud();
  await tick();
  assert.equal(t.getCalls.length, 0, 'nenhuma leitura remota concorrente deve disparar durante a RPC de resolução');
  assert.equal(await retryP, false);
  assert.equal(await loadP, false);

  t.rpcCalls[0].resolve({ data: [{ ok: true, stale: false, revision: 6, latest_data: baseState(), conflict_id: 'cid-2' }], error: null });
  await p;
});

test('R-03: alterações locais feitas durante resolveSyncConflict (device, cloud e merged) não são sobrescritas', async () => {
  for (const choice of ['device', 'cloud', 'merged']) {
    const t = setup({ manualOnly: choice !== 'merged' });
    const mergedPayload = baseState({ studyEvents: [{ id: 'ev-local' }, { id: 'ev-cloud' }] });
    const p = t.c.resolveSyncConflict(choice, choice === 'merged' ? mergedPayload : null);
    await tick();
    assert.equal(t.rpcCalls.length, 1);

    // Usuário edita em memória enquanto a RPC ainda aguarda resposta do servidor
    t.c.db.studyEvents.push({ id: 'edit-during-rpc', title: 'Criado durante RPC' });
    t.c.db.updatedAt += 5;
    t.c.hasPendingCloudSync = true;

    const expectedRev = choice === 'cloud' ? 5 : 6;
    const serverState = choice === 'cloud' ? cloudState() : (choice === 'merged' ? mergedPayload : baseState());
    t.rpcCalls[0].resolve({ data: [{ ok: true, stale: false, revision: expectedRev, latest_data: serverState, conflict_id: 'cid-' + choice }], error: null });
    await p;

    assert.equal(t.log.applies.length, 0, `applyLoadedDb não pode sobrescrever edição durante RPC (${choice})`);
    assert.ok(t.c.db.studyEvents.some((e) => e.id === 'edit-during-rpc'), `edição local deve permanecer em memória (${choice})`);
    assert.equal(t.c.hasPendingCloudSync, true);
    assert.equal(t.c.cloudStale, true);
    assert.equal(t.c.cloudReady, false);
    assert.equal(t.c.pendingSyncConflict?.manualOnly, true, 'deve exigir escolha explícita sem auto-merge');
    assert.equal(t.c.pendingSyncConflict?.remoteRevision, expectedRev);
    assert.equal(t.c.pendingSyncConflict?.canResolve, true);
  }
});

test('R-03: attemptAutomaticSyncMerge cancela envio se o estado local mudar antes da RPC', async () => {
  const saveGate = deferred();
  const base = baseState({ studyEvents: [], srsConfig: { preset: 'default', batchLimit: 15, includeUncertain: true } });
  const t = setup({ saveInFlightPromise: saveGate.promise, confirmedBase: base });
  t.c.db = baseState({ studyEvents: [{ id: 'a1', title: 'A1' }], srsConfig: { preset: 'default', batchLimit: 15, includeUncertain: true } });
  t.c.pendingSyncConflict.remoteData = cloudState({ studyEvents: [{ id: 'b1', title: 'B1' }], srsConfig: { preset: 'default', batchLimit: 15, includeUncertain: true } });

  const localSnapBefore = JSON.parse(JSON.stringify(t.c.db));
  const p = t.c.resolveSyncConflict('merged', baseState({ studyEvents: [{ id: 'a1' }, { id: 'b1' }] }), localSnapBefore);

  // Estado local muda antes de saveInFlightPromise concluir
  t.c.db.studyEvents.push({ id: 'edited-before-rpc', title: 'Editado' });
  t.c.db.updatedAt += 1;
  saveGate.resolve();
  await tick(); await tick();

  assert.equal(t.rpcCalls.length, 0, 'não deve enviar merge calculado sobre snapshot obsoleto');
  await p;
  assert.ok(t.c.db.studyEvents.some((e) => e.id === 'edited-before-rpc'));
  assert.equal(t.c.cloudStale, true);
});

test('R-03: troca de identidade ou mudança de authGeneration descarta resposta (sucesso e erro) sem contaminar sessão atual', async () => {
  // 1) Troca de conta durante RPC + resposta ok:true
  const t1 = setup();
  const p1 = t1.c.resolveSyncConflict('device');
  await tick();
  t1.c.activeUser = { id: 'user-b' };
  t1.c.userStorageKey = 'estudo_student_cache_v1:user-b';
  t1.c.authGeneration = 2;
  t1.c.stateRevision = 10;
  t1.c.db = { schemaVersion: 1, updatedAt: 500, studyEvents: [{ id: 'only-b' }] };
  t1.c.pendingSyncConflict = null;
  t1.c.cloudStale = false;
  t1.c.cloudReady = true;
  t1.c.hasPendingCloudSync = false;

  t1.rpcCalls[0].resolve({ data: [{ ok: true, stale: false, revision: 6, latest_data: baseState(), conflict_id: 'cid-a' }], error: null });
  await p1;
  assert.equal(t1.log.applies.length, 0);
  assert.equal(t1.c.stateRevision, 10);
  assert.deepEqual(t1.c.db.studyEvents.map((e) => e.id), ['only-b']);
  assert.equal(t1.cache.has('estudo_student_cache_v1:user-b'), false);

  // 2) Troca de conta durante RPC + erro de rede (não pode exibir toast nem mutar conta B)
  const t2 = setup();
  const p2 = t2.c.resolveSyncConflict('device');
  await tick();
  t2.c.activeUser = { id: 'user-b' };
  t2.c.userStorageKey = 'estudo_student_cache_v1:user-b';
  t2.c.authGeneration = 2;
  t2.c.pendingSyncConflict = null;
  t2.c.cloudStale = false;
  t2.rpcCalls[0].reject(new TypeError('Failed to fetch'));
  await p2;
  assert.equal(t2.log.toasts.length, 0, 'erro da conta A não pode gerar toast na conta B');
  assert.equal(t2.c.pendingSyncConflict, null);
  assert.equal(t2.cache.has('estudo_student_cache_v1:user-b'), false);

  // 3) Mesma conta, nova authGeneration -> resposta antiga não é aplicada e exige nova conferência manual
  const t3 = setup();
  const p3 = t3.c.resolveSyncConflict('device');
  await tick();
  t3.c.authGeneration = 2;
  t3.rpcCalls[0].resolve({ data: [{ ok: true, stale: false, revision: 6, latest_data: baseState(), conflict_id: 'cid-old-gen' }], error: null });
  await p3;
  assert.equal(t3.log.applies.length, 0, 'resposta de authGeneration antiga não pode aplicar estado');
  assert.equal(t3.c.pendingSyncConflict?.canResolve, false);
  assert.equal(t3.c.pendingSyncConflict?.manualOnly, true);
  assert.equal(t3.c.cloudStale, true);

  // 4) Mesma conta, nova authGeneration + rejeição de rede -> também marca incerteza manual sem toast da geração antiga
  const t4 = setup();
  const p4 = t4.c.resolveSyncConflict('device');
  await tick();
  t4.c.authGeneration = 2;
  t4.rpcCalls[0].reject(new TypeError('Failed to fetch'));
  await p4;
  assert.equal(t4.c.pendingSyncConflict?.canResolve, false);
  assert.equal(t4.c.pendingSyncConflict?.manualOnly, true);
  assert.equal(t4.log.toasts.length, 0);
});

test('R-03: resposta de rede perdida não presume falha, bloqueia nova escolha até consulta remota e persiste manualOnly', async () => {
  const t = setup();
  const p = t.c.resolveSyncConflict('device');
  await tick();
  assert.equal(t.rpcCalls.length, 1);

  // Antes da resposta voltar, cache já deve ter marcador durável de resolução em voo
  const duringRpcCache = t.readCache();
  assert.equal(duringRpcCache?.resolutionPending, true);

  // Simula resposta de rede perdida (ex.: servidor comitou mas cliente recebeu falha de transporte)
  t.rpcCalls[0].reject(new TypeError('Failed to fetch'));
  await p;

  assert.equal(t.c.pendingSyncConflict?.canResolve, false, 'não pode deixar escolhas habilitadas após resposta perdida');
  assert.equal(t.c.pendingSyncConflict?.manualOnly, true, 'deve exigir escolha explícita após resultado incerto');
  assert.equal(t.c.cloudStale, true);
  assert.equal(t.c.cloudReady, false);
  assert.equal(t.c.cloudSyncFailed, true);
  assert.equal(t.c.hasPendingCloudSync, true);
  assert.equal(t.$('btnKeepLocalVersion').disabled, true);
  assert.equal(t.$('btnUseCloudVersion').disabled, true);
  assert.equal(t.$('btnRetrySyncConflict').disabled, false);

  const afterErrorCache = t.readCache();
  assert.equal(afterErrorCache?.syncConflict?.manualOnly, true);
  assert.equal(afterErrorCache?.resolutionPending, undefined);
});

test('R-03: falha de quota ao gravar cache após resposta perdida não afirma preservação no dispositivo', async () => {
  const t = setup({ writeOk: false });
  const p = t.c.resolveSyncConflict('device');
  await tick();
  t.rpcCalls[0].reject(new TypeError('Failed to fetch'));
  await p;

  assert.equal(t.c.pendingSyncConflict?.canResolve, false);
  assert.equal(t.c.pendingSyncConflict?.manualOnly, true);
  assert.doesNotMatch(t.$('syncConflictDescription').textContent, /progresso local foi preservado/i);
  assert.match(t.$('syncConflictDescription').textContent, /cache/i);
  assert.match(t.log.pills.at(-1)?.txt || '', /cache/i);
});

test('R-03 + A-14 + R-01: reabertura com resolutionPending no cache exige comparação manual sem push nem auto-merge', async () => {
  const t = setup({ includeCloudLoad: true });
  t.c.pendingSyncConflict = null;
  t.c.cloudStale = false;
  t.c.hasPendingCloudSync = false;
  t.cache.set(t.c.userStorageKey, JSON.stringify({
    __estudoCache: true,
    revision: 4,
    pending: true,
    resolutionPending: true,
    data: baseState()
  }));

  const p = t.c.loadFromCloud();
  await tick();
  // Mesmo com edição durante o GET e revisão remota igual (4), resolutionPending exige manualOnly sem push
  t.c.db.studyEvents.push({ id: 'edit-on-reopen' });
  t.c.db.updatedAt += 1;
  t.getCalls[0].resolve({ data: { data: cloudState(), revision: 4, updated_at: '2026-12-27T10:05:00Z' }, error: null });
  await p;

  assert.equal(t.log.pushes, 0, 'não pode fazer push automático com resolutionPending');
  assert.equal(t.c.pendingSyncConflict?.manualOnly, true);
  assert.equal(t.c.pendingSyncConflict?.canResolve, true);
  assert.ok(t.c.db.studyEvents.some((e) => e.id === 'edit-on-reopen'));
});

test('R-03 (regressão): resolução normal sem concorrência conclui e aplica revisão esperada (device e cloud)', async () => {
  // device -> remoteRevision + 1
  const td = setup({ remoteRevision: 5, localRevision: 4 });
  const pd = td.c.resolveSyncConflict('device');
  await tick();
  td.rpcCalls[0].resolve({ data: [{ ok: true, stale: false, revision: 6, latest_data: baseState(), conflict_id: 'cid-d' }], error: null });
  await pd;
  assert.equal(td.c.stateRevision, 6);
  assert.equal(td.c.pendingSyncConflict, null);
  assert.equal(td.c.cloudStale, false);
  assert.equal(td.c.cloudReady, true);
  assert.equal(td.c.hasPendingCloudSync, false);

  // cloud -> remoteRevision (inalterada)
  const tc = setup({ remoteRevision: 5, localRevision: 4 });
  const pc = tc.c.resolveSyncConflict('cloud');
  await tick();
  tc.rpcCalls[0].resolve({ data: [{ ok: true, stale: false, revision: 5, latest_data: cloudState(), conflict_id: 'cid-c' }], error: null });
  await pc;
  assert.equal(tc.c.stateRevision, 5);
  assert.equal(tc.c.pendingSyncConflict, null);
  assert.equal(tc.c.cloudReady, true);
  assert.equal(tc.c.db.srsConfig.preset, 'longterm');
});
