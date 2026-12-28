'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
const syncCore = require('../public/sync-core.js');

function slice(startMarker, endMarker) {
  const i = html.indexOf(startMarker);
  assert.ok(i >= 0, 'Trecho inicial não encontrado: ' + startMarker);
  const j = html.indexOf(endMarker, i);
  assert.ok(j > i, 'Trecho final não encontrado: ' + startMarker + ' -> ' + endMarker);
  return html.slice(i, j);
}

const QUESTION = {
  id: 'q-r12-1',
  bankId: 'bank-q1',
  origin: 'Material Audit',
  topico: 'Constitucional',
  dificuldade: 'Intermediária',
  enunciado: 'Questão sintética de auditoria',
  alternativas: { A: 'Alt A', B: 'Alt B', C: 'Alt C', D: 'Alt D', E: 'Alt E' },
  gabarito: 'A',
  pegadinha_fgv: '',
  comentario: 'Comentário sintético.'
};

function makeBaseState(overrides = {}) {
  return {
    schemaVersion: 1,
    history: [],
    activeExam: null,
    activeExams: [],
    studyEvents: [],
    srs: {},
    bankStudy: { favorites: {}, review: {}, consulted: {}, errorArchive: {} },
    theme: 'dark',
    uiThemeVersion: 2,
    srsConfig: { preset: 'default', batchLimit: 15, includeUncertain: true },
    updatedAt: 1700000000000,
    ...overrides
  };
}

function makeDom() {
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
  return { makeEl, els };
}

// ======================== R-08 RESIDUAL: IDs compostos apenas por espaços em branco ========================

test('R-08 residual: hidratação de IDs compostos apenas por espaços em branco preserva interrompidas, mantém IDs válidos, evita colisões com prefixo local e bloqueia auto-merge', () => {
  const ctx = {
    activeUser: { id: 'user-r08-ws' },
    confirmedMergeBase: null,
    pendingSyncConflict: { localRevision: 4 },
    syncCore,
    SRS_PRESETS: { default: [], intensive: [], longterm: [] },
    LETTERS: ['A', 'B', 'C', 'D', 'E'],
    normalizeDifficulty: () => 'Intermediária',
    normalizeOriginName: (v) => String(v || 'Material sem origem'),
    normalizeKey: (v) => String(v || '').toLowerCase(),
    applyTheme() {},
    updateBankBadge() {},
    db: { bank: [] }
  };
  vm.createContext(ctx);
  vm.runInContext(
    slice('    function sanitizeQuestion(', '    function bankStudyQuestionKey(') +
    slice('    function buildLoadedStudentDb(', '    function buildBackupCandidate(') +
    slice('    function serializeStudentState(', '    function readUserCache(') +
    slice('    function rememberConfirmedMergeBase(', '    function showSyncConflictModal('),
    ctx
  );

  const rec = (title, id) => ({ id, title, questions: [QUESTION], answers: { 0: 'A' } });
  const raw = makeBaseState({
    activeExam: rec('Ativa Espaços', '   '),
    activeExams: [
      rec('Interrompida Espaços 1', '   '),
      rec('Interrompida Tab', '\t\n '),
      rec('Interrompida Colisão Prefixo', 'legacy_interrupted_0'),
      rec('Interrompida Válida', 'sim-valid-42')
    ],
    history: [
      rec('Histórico Espaços', '  '),
      rec('Histórico Colisão', 'legacy_history_0'),
      rec('Histórico Válido', 'hist-valid-1')
    ],
    studyEvents: [
      { id: '   ', title: 'Meta Espaços', date: '2027-05-01', type: 'goal' },
      { id: 'legacy_event_0', title: 'Meta Colisão', date: '2027-05-02', type: 'goal' },
      { id: 'evt-valid-1', title: 'Meta Válida', date: '2027-05-03', type: 'goal' }
    ]
  });

  ctx.applyLoadedDb(JSON.parse(JSON.stringify(raw)));

  // 1) Nenhuma sessão interrompida pode desaparecer por colisão de '   ' com activeExam.id
  assert.equal(ctx.db.activeExams.length, 4, 'todas as 4 sessões interrompidas devem ser preservadas (incluindo 2 com whitespace)');
  assert.equal(ctx.db.activeExam.title, 'Ativa Espaços');
  assert.ok(ctx.db.activeExam.id.trim().length > 0, 'sessão ativa com ID whitespace deve receber ID local não vazio');

  // 2) IDs válidos existentes (inclusive colidindo com prefixo legacy_*) devem ser preservados intactos
  assert.ok(ctx.db.activeExams.some((x) => x.title === 'Interrompida Colisão Prefixo' && x.id === 'legacy_interrupted_0'));
  assert.ok(ctx.db.activeExams.some((x) => x.title === 'Interrompida Válida' && x.id === 'sim-valid-42'));
  assert.ok(ctx.db.history.some((x) => x.title === 'Histórico Colisão' && x.id === 'legacy_history_0'));
  assert.ok(ctx.db.history.some((x) => x.title === 'Histórico Válido' && x.id === 'hist-valid-1'));
  assert.ok(ctx.db.studyEvents.some((x) => x.title === 'Meta Colisão' && x.id === 'legacy_event_0'));
  assert.ok(ctx.db.studyEvents.some((x) => x.title === 'Meta Válida' && x.id === 'evt-valid-1'));

  // 3) Todos os 11 IDs são preenchidos (trim > 0) e distintos (zero colisão)
  const allIds = [ctx.db.activeExam, ...ctx.db.activeExams, ...ctx.db.history, ...ctx.db.studyEvents].map((r) => r.id);
  assert.equal(allIds.length, 11);
  assert.ok(allIds.every((id) => typeof id === 'string' && id.trim().length > 0), 'todos os IDs reparados devem ter conteúdo não-branco');
  assert.equal(new Set(allIds).size, allIds.length, 'IDs locais não podem colidir entre si nem com prefixos pré-existentes: ' + JSON.stringify(allIds));

  // 4) Determinismo em recarga subsequente
  const loaded1 = JSON.stringify(ctx.serializeStudentState());
  ctx.applyLoadedDb(JSON.parse(JSON.stringify(raw)));
  assert.equal(JSON.stringify(ctx.serializeStudentState()), loaded1, 'reparação de IDs whitespace deve ser determinística');

  // 5) Base ambígua (com whitespace ID) continua bloqueando auto-merge tanto via rememberConfirmedMergeBase quanto diretamente no sync-core
  ctx.rememberConfirmedMergeBase(raw, 4);
  assert.equal(ctx.mergeIndependentStudentVersions(ctx.serializeStudentState(), raw).ok, false,
    'base remota com IDs somente espaços deve bloquear mesclagem automática');

  const directWhitespaceBase = makeBaseState({
    studyEvents: [{ id: '   ', title: 'Evento Espaços', date: '2027-05-01', type: 'goal', completed: false, notes: '', createdAt: 1 }]
  });
  const directRes = syncCore.mergeIndependentStudentVersions(directWhitespaceBase, directWhitespaceBase, directWhitespaceBase);
  assert.equal(directRes.ok, false, 'sync-core.js também deve rejeitar ID somente espaços diretamente');

  // 6) validateBackup rejeita sessões e compromissos com ID composto apenas por espaços em branco
  assert.throws(
    () => ctx.validateBackup({ history: [rec('Backup Espaços', '   ')] }, 'merge'),
    /Sessão inválida/
  );
  assert.throws(
    () => ctx.validateBackup({ studyEvents: [{ id: '\t ', title: 'Compromisso Espaços', date: '2027-05-01' }] }, 'merge'),
    /Compromisso inválido/
  );
});

// ======================== R-13: Expansão jsonb::text, rejeição permanente 22023/413 vs falha transitória ========================

test('R-13: measurePostgresJsonbTextBytes estima expansão jsonb::text e isPermanentSyncRejection distingue 22023/413 de falhas transitórias', () => {
  assert.equal(typeof syncCore.measurePostgresJsonbTextBytes, 'function',
    'syncCore deve exportar measurePostgresJsonbTextBytes');
  assert.equal(typeof syncCore.isPermanentSyncRejection, 'function',
    'syncCore deve exportar isPermanentSyncRejection');

  // {"a":1,"b":2,"c":[1,2,3]} (25 bytes compacto) -> {"a": 1, "b": 2, "c": [1, 2, 3]} (32 bytes jsonb::text)
  const sample = { a: 1, b: 2, c: [1, 2, 3] };
  assert.equal(syncCore.measureJsonBytes(sample), 25);
  assert.equal(syncCore.measurePostgresJsonbTextBytes(sample), 32);

  // Objeto com ~520k entradas pequenas: compacto < 8 MiB, jsonb::text > 8 MiB
  const bigMap = {};
  for (let i = 0; i < 650000; i++) bigMap['k' + i] = 1;
  const compact = syncCore.measureJsonBytes(bigMap);
  const jsonb = syncCore.measurePostgresJsonbTextBytes(bigMap);
  assert.ok(compact <= 8 * 1024 * 1024, 'payload compacto deve ficar abaixo de 8 MiB (' + compact + ')');
  assert.ok(jsonb > 8 * 1024 * 1024, 'representação jsonb::text deve exceder 8 MiB (' + jsonb + ')');

  // Classificação de erros permanentes vs transitórios
  const pg22023 = syncCore.isPermanentSyncRejection({ code: '22023', message: 'O estado pessoal é inválido ou excede o limite de 8 MiB.' });
  assert.equal(pg22023.permanent, true);
  assert.equal(pg22023.oversized, true);

  const http413 = syncCore.isPermanentSyncRejection({ status: 413, message: 'Payload Too Large' });
  assert.equal(http413.permanent, true);
  assert.equal(http413.oversized, true);

  const pgCheck = syncCore.isPermanentSyncRejection({ code: '23514', message: 'violates check constraint' });
  assert.equal(pgCheck.permanent, true);

  const transient503 = syncCore.isPermanentSyncRejection({ status: 503, message: 'Service Unavailable' });
  assert.equal(transient503.permanent, false);

  const transientNet = syncCore.isPermanentSyncRejection(new TypeError('Failed to fetch'));
  assert.equal(transientNet.permanent, false);

  const auth401 = syncCore.isPermanentSyncRejection({ status: 401, code: '42501', message: 'JWT expired' });
  assert.equal(auth401.permanent, false);
});

test('R-13: rejeição permanente 22023 do PostgreSQL em pushStudentState interrompe loop infinito de retry, preserva cache/intenção e retoma após reduzir estado', async () => {
  const storage = new Map();
  const storageKey = 'estudo_student_cache_v1:user-r13';
  const { makeEl } = makeDom();
  const toasts = [];
  const pills = [];
  const scheduledTimers = [];
  let rpcMode = 'pg22023';
  let saveCalls = 0;

  const ctx = {
    HAS_SUPABASE_SYNC: true,
    STORAGE_KEY: 'estudo_student_cache_v1',
    MAX_STUDENT_STATE_BYTES: 8 * 1024 * 1024,
    WARN_STUDENT_STATE_BYTES: 6 * 1024 * 1024,
    SRS_PRESETS: { default: [], intensive: [], longterm: [] },
    LETTERS: ['A', 'B', 'C', 'D', 'E'],
    syncCore,
    activeUser: { id: 'user-r13', email: 'r13@example.test' },
    userStorageKey: storageKey,
    hydratedUserId: 'user-r13',
    authGeneration: 1,
    authMode: 'login',
    stateRevision: 2,
    cloudReady: true,
    cloudStale: false,
    cloudSyncFailed: false,
    hasPendingCloudSync: true,
    saveInFlight: false,
    saveInFlightPromise: null,
    saveQueued: false,
    localDebounceTimer: null,
    saveDebounceTimer: null,
    retryTimer: null,
    cloudLoadRetryTimer: null,
    confirmedMergeBase: null,
    pendingSyncConflict: null,
    pendingManualSyncIntent: 'replace',
    restoreOperation: null,
    conflictResolutionOperation: null,
    oversizedStateWarned: false,
    stateSizeWarningShown: false,
    isAdmin: false,
    adminStatusConfirmed: true,
    db: { ...makeBaseState({ studyEvents: [{ id: 'ev-1', title: 'Grande', date: '2027-06-01', type: 'goal', completed: false, notes: 'x'.repeat(200), createdAt: 1 }] }), bank: [] },
    navigator: { onLine: true },
    normalizeDifficulty: () => 'Intermediária',
    normalizeOriginName: (v) => String(v || 'Material sem origem'),
    normalizeKey: (v) => String(v || '').toLowerCase(),
    $: makeEl,
    showToast: (msg) => toasts.push(msg),
    setSyncPill: (state, text) => pills.push({ state, text }),
    refreshCurrentView: () => {},
    updateBankBadge: () => {},
    applyTheme: () => {},
    loadLibrary: async () => true,
    loadAdminStatus: async () => false,
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k)
    },
    supabaseClient: {
      rpc: async (name) => {
        if (name === 'save_estudo_state') {
          saveCalls++;
          if (rpcMode === 'pg22023') {
            return { data: null, error: { code: '22023', status: 400, message: 'O estado pessoal é inválido ou excede o limite de 8 MiB. Exporte um backup antes de reduzir o volume do histórico.' } };
          }
          if (rpcMode === 'transient503') {
            return { data: null, error: { status: 503, message: 'Service Unavailable' } };
          }
          return { data: [{ ok: true, stale: false, revision: 3 }], error: null };
        }
        return { data: [], error: null };
      }
    },
    setTimeout: (fn, ms) => { const t = { fn, ms, cleared: false }; scheduledTimers.push(t); return t; },
    clearTimeout: (t) => { if (t) t.cleared = true; },
    console: { warn: () => {}, error: () => {}, log: () => {} },
    Date, Promise, JSON, Math, Number, String, Boolean, Array, Object, Set, Map, Error,
    globalThis: {}
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(
    slice('    function sanitizeQuestion(', '    function bankStudyQuestionKey(') +
    slice('    function buildLoadedStudentDb(', '    function validateBackup(') +
    slice('    function serializeStudentState(', '    function showSyncConflictModal(') +
    slice('    function pushStudentState(', '    window.addEventListener(\'beforeunload\'') +
    slice('    function refreshAdminStatusOnReconnect(', '    window.addEventListener(\'online\''),
    ctx
  );

  // 1) Envio rejeitado pelo PostgreSQL com 22023 -> ZERO retryTimer agendado, cache + intenção preservados, orientação clara
  await ctx.pushStudentState();
  assert.equal(saveCalls, 1);
  assert.equal(ctx.retryTimer, null, 'rejeição permanente 22023 NÃO pode agendar retryTimer de 20s');
  assert.equal(scheduledTimers.filter((t) => !t.cleared && t.ms === 20000).length, 0, 'nenhum timer de 20s deve ficar pendente');
  const cachedAfter22023 = JSON.parse(storage.get(storageKey));
  assert.equal(cachedAfter22023.pending, true, 'cache local deve preservar pendência');
  assert.equal(cachedAfter22023.manualSyncIntent, 'replace', 'intenção manual não pode ser apagada na rejeição permanente');
  assert.equal(cachedAfter22023.data.studyEvents[0].title, 'Grande', 'dados locais devem ser preservados integralmente');
  assert.ok(toasts.some((m) => /8 MiB/i.test(m) && /backup/i.test(m)), 'deve orientar o estudante a exportar backup e reduzir dados: ' + JSON.stringify(toasts));
  assert.ok(/8 MiB|limite|pausada/i.test(pills.at(-1)?.text || ''), 'pill deve informar pausa/limite honestamente: ' + JSON.stringify(pills.at(-1)));

  // 2) Eventos automáticos (online, flushPendingPersistence, pushStudentState automático) com o MESMO snapshot NÃO reenviam em loop
  await ctx.handleOnlineReconnect();
  await ctx.flushPendingPersistence();
  await ctx.pushStudentState();
  assert.equal(saveCalls, 1, 'eventos automáticos com snapshot idêntico não podem disparar retentativas em loop');

  // 3) Estudante reduz/edita os dados -> bloqueio permanente é limpo automaticamente e a sincronização funciona
  ctx.db.studyEvents[0].notes = 'reduzido';
  ctx.db.updatedAt += 100;
  rpcMode = 'ok';
  await ctx.pushStudentState();
  assert.equal(saveCalls, 2, 'após reduzir/editar os dados, a sincronização deve retomar automaticamente');
  assert.equal(ctx.stateRevision, 3);
  assert.equal(ctx.hasPendingCloudSync, false);
  assert.equal(ctx.pendingManualSyncIntent, null);

  // 4) Contraste: falha transitória (503) CONTINUA agendando retryTimer de 20s normalmente
  ctx.db.studyEvents[0].notes = 'nova edicao';
  ctx.db.updatedAt += 100;
  rpcMode = 'transient503';
  await ctx.pushStudentState();
  assert.equal(saveCalls, 3);
  assert.ok(ctx.retryTimer !== null, 'falha transitória 503 deve continuar agendando retryTimer');
});

test('R-13: rejeição 22023 em resolveSyncConflict preserva dados locais e orienta recuperação sem marcar resposta como perda de rede', async () => {
  const storage = new Map();
  const storageKey = 'estudo_student_cache_v1:user-r13-conf';
  const { makeEl } = makeDom();
  const toasts = [];
  const pills = [];

  const localState = makeBaseState({
    studyEvents: [{ id: 'ev-local', title: 'Local grande', date: '2027-06-01', type: 'goal', completed: false, notes: 'x', createdAt: 1 }]
  });
  const cloudState = makeBaseState({
    studyEvents: [{ id: 'ev-cloud', title: 'Nuvem', date: '2027-06-01', type: 'goal', completed: false, notes: '', createdAt: 1 }]
  });

  const ctx = {
    HAS_SUPABASE_SYNC: true,
    STORAGE_KEY: 'estudo_student_cache_v1',
    MAX_STUDENT_STATE_BYTES: 8 * 1024 * 1024,
    WARN_STUDENT_STATE_BYTES: 6 * 1024 * 1024,
    SRS_PRESETS: { default: [], intensive: [], longterm: [] },
    LETTERS: ['A', 'B', 'C', 'D', 'E'],
    syncCore,
    activeUser: { id: 'user-r13-conf', email: 'c@example.test' },
    userStorageKey: storageKey,
    hydratedUserId: 'user-r13-conf',
    authGeneration: 1,
    authMode: 'login',
    stateRevision: 2,
    cloudReady: false,
    cloudStale: true,
    cloudSyncFailed: false,
    hasPendingCloudSync: true,
    saveInFlight: false,
    saveInFlightPromise: null,
    saveQueued: false,
    localDebounceTimer: null,
    saveDebounceTimer: null,
    retryTimer: null,
    cloudLoadRetryTimer: null,
    confirmedMergeBase: null,
    pendingSyncConflict: {
      remoteData: cloudState,
      remoteRevision: 3,
      remoteUpdatedAt: '2026-12-28T00:00:00.000Z',
      localRevision: 2,
      detectedAt: '2026-12-28T00:00:00.000Z',
      canResolve: true,
      manualOnly: true
    },
    pendingManualSyncIntent: null,
    restoreOperation: null,
    conflictResolutionOperation: null,
    syncConflictRefreshInFlight: false,
    db: { ...JSON.parse(JSON.stringify(localState)), bank: [] },
    navigator: { onLine: true },
    normalizeDifficulty: () => 'Intermediária',
    normalizeOriginName: (v) => String(v || 'Material sem origem'),
    normalizeKey: (v) => String(v || '').toLowerCase(),
    escapeHtml: (s) => String(s || ''),
    formatDateTime: (v) => String(v || ''),
    $: makeEl,
    showToast: (msg) => toasts.push(msg),
    setSyncPill: (state, text) => pills.push({ state, text }),
    refreshCurrentView: () => {},
    updateBankBadge: () => {},
    applyTheme: () => {},
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k)
    },
    supabaseClient: {
      rpc: async () => ({
        data: null,
        error: { code: '22023', status: 400, message: 'A versão original deste dispositivo é inválida ou excede o limite de 8 MiB.' }
      })
    },
    setTimeout, clearTimeout,
    console: { warn: () => {}, error: () => {}, log: () => {} },
    Date, Promise, JSON, Math, Number, String, Boolean, Array, Object, Set, Map, Error,
    globalThis: {}
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(
    slice('    function sanitizeQuestion(', '    function bankStudyQuestionKey(') +
    slice('    function buildLoadedStudentDb(', '    function validateBackup(') +
    slice('    function serializeStudentState(', '    async function loadVersionHistory('),
    ctx
  );

  const ok = await ctx.resolveSyncConflict('device');
  assert.equal(ok, false);
  assert.equal(ctx.db.studyEvents[0].title, 'Local grande', 'dados locais não podem ser descartados após 22023 na resolução');
  assert.equal(ctx.pendingSyncConflict?.canResolve, true, '22023 é rejeição pré-gravação no servidor: usuário ainda pode escolher nuvem ou exportar backup');
  assert.equal(ctx.pendingSyncConflict?.manualOnly, true);
  assert.ok(/8 MiB|limite/i.test(makeEl('syncConflictDescription').textContent),
    'descrição do modal deve orientar sobre o limite de 8 MiB: ' + makeEl('syncConflictDescription').textContent);
  assert.ok(toasts.some((m) => /8 MiB/i.test(m) && /backup/i.test(m)), 'toast deve orientar backup/redução');
});

// ======================== R-12: Lacunas integradas remanescentes (Auth × Cache × Sync × Backup × Restore × Wipe) ========================

test('R-12 integrada A: Wipe deliberado (manualSyncIntent) preservado através de troca de identidade A -> B -> A exige escolha manual e não vaza para B', async () => {
  const storage = new Map();
  const { makeEl } = makeDom();
  const appShell = makeEl('__appShell');
  const userA = { id: 'user-r12-a', email: 'a@example.test' };
  const userB = { id: 'user-r12-b', email: 'b@example.test' };
  const cloudByUser = {
    'user-r12-a': {
      revision: 2,
      updated_at: '2026-12-28T01:00:00.000Z',
      data: makeBaseState({
        studyEvents: [{ id: 'ev-a-cloud', title: 'Evento A Nuvem', date: '2027-07-01', type: 'goal', completed: false, notes: '', createdAt: 1 }]
      })
    },
    'user-r12-b': {
      revision: 1,
      updated_at: '2026-12-28T01:00:00.000Z',
      data: makeBaseState({
        studyEvents: [{ id: 'ev-b-cloud', title: 'Evento B Nuvem', date: '2027-07-02', type: 'goal', completed: false, notes: '', createdAt: 1 }]
      })
    }
  };
  let autoMergeCalls = 0;

  const ctx = {
    HAS_SUPABASE_SYNC: true,
    STORAGE_KEY: 'estudo_student_cache_v1',
    libraryCacheKey: 'estudo_library_cache_v1',
    MAX_STUDENT_STATE_BYTES: 8 * 1024 * 1024,
    WARN_STUDENT_STATE_BYTES: 6 * 1024 * 1024,
    MAX_LIBRARY_CACHE_BYTES: 2 * 1024 * 1024,
    SRS_PRESETS: { default: [], intensive: [], longterm: [] },
    DEFAULT_SRS_CONFIG: { preset: 'default', batchLimit: 15, includeUncertain: true },
    LETTERS: ['A', 'B', 'C', 'D', 'E'],
    syncCore,
    activeUser: userA,
    userStorageKey: 'estudo_student_cache_v1:user-r12-a',
    hydratedUserId: 'user-r12-a',
    authGeneration: 1,
    authMode: 'login',
    authPendingCount: 0,
    authQueue: Promise.resolve(),
    stateRevision: 1,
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
    confirmedMergeBase: makeBaseState(),
    pendingSyncConflict: null,
    pendingManualSyncIntent: null,
    restoreOperation: null,
    conflictResolutionOperation: null,
    syncConflictRefreshInFlight: false,
    versionHistoryRequest: 0,
    quotaWarned: false,
    timerInterval: null,
    timerPaused: false,
    isAdmin: false,
    adminStatusConfirmed: true,
    libraryLoaded: true,
    currentView: 'backup',
    currentResultId: null,
    db: { ...makeBaseState({ studyEvents: [{ id: 'ev-a-old', title: 'Apagar', date: '2027-07-01', type: 'goal', completed: false, notes: '', createdAt: 1 }] }), bank: [QUESTION] },
    navigator: { onLine: true },
    normalizeDifficulty: () => 'Intermediária',
    normalizeOriginName: (v) => String(v || 'Material sem origem'),
    normalizeKey: (v) => String(v || '').toLowerCase(),
    escapeHtml: (s) => String(s || ''),
    formatDateTime: (v) => String(v || ''),
    $: makeEl,
    document: {
      documentElement: { setAttribute: () => {}, removeAttribute: () => {} },
      querySelector: (sel) => (sel === '.app-shell' ? appShell : null),
      querySelectorAll: () => []
    },
    window: { addEventListener: () => {}, location: { origin: 'http://127.0.0.1:4173' } },
    showToast: () => {},
    setSyncPill: () => {},
    refreshCurrentView: () => {},
    showView: () => {},
    updateBankBadge: () => {},
    updateSrsBadge: () => {},
    stopTimer: () => {},
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k)
    },
    supabaseClient: {
      from: () => ({
        select: () => ({
          eq: (_col, uid) => ({
            abortSignal() { return this; },
            maybeSingle: async () => ({ data: cloudByUser[uid], error: null })
          })
        })
      }),
      rpc: async (name) => {
        if (name === 'resolve_estudo_sync_conflict_v2') autoMergeCalls++;
        if (name === 'get_estudo_questions') return { data: [], error: null };
        if (name === 'is_estudo_admin') return { data: false, error: null };
        return { data: [], error: null };
      }
    },
    TextEncoder, AbortController,
    setTimeout: (fn) => ({ fn }),
    clearTimeout: () => {},
    console: { warn: () => {}, error: () => {}, log: () => {} },
    Date, Promise, JSON, Math, Number, String, Boolean, Array, Object, Set, Map, Error,
    globalThis: {}
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(
    slice('    function sanitizeQuestion(', '    function bankStudyQuestionKey(') +
    slice('    function buildLoadedStudentDb(', '    async function loadDb(') +
    slice('    function scheduleCloudLoadRetry(', '    window.addEventListener(\'beforeunload\'') +
    slice('    function applyTheme(', '    async function initializeAuthentication(') +
    slice('    function handleAuthSession(', '    async function submitAuthForm(') +
    slice('    async function loadLibrary(', '    function renderAdminView('),
    ctx
  );

  // 1) Conta A aplica wipe local (manualSyncIntent='wipe') sem rede confirmada
  const wiped = makeBaseState({ updatedAt: 1700000005000 });
  ctx.commitBackupCandidate(wiped, { manualSyncIntent: 'wipe', stopActiveTimer: true });
  assert.equal(ctx.pendingManualSyncIntent, 'wipe');
  assert.equal(JSON.parse(storage.get('estudo_student_cache_v1:user-r12-a')).manualSyncIntent, 'wipe');

  // 2) Troca de identidade A -> B: B hidrata seus próprios dados sem herdar manualSyncIntent nem conflito de A
  await ctx.handleAuthSession({ user: userB }, 'SIGNED_IN');
  for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
  assert.equal(ctx.activeUser.id, 'user-r12-b');
  assert.equal(ctx.pendingManualSyncIntent, null, 'manualSyncIntent da conta A não pode vazar para B');
  assert.equal(ctx.pendingSyncConflict, null, 'B não pode herdar conflito de A');
  assert.equal(ctx.db.studyEvents[0].title, 'Evento B Nuvem');
  assert.equal(JSON.parse(storage.get('estudo_student_cache_v1:user-r12-a')).manualSyncIntent, 'wipe',
    'cache privado de A com intenção wipe deve permanecer intacto enquanto B usa o app');

  // 3) Retorno para conta A (enquanto nuvem de A avançou para rev 2): exige escolha manual sem auto-merge!
  await ctx.handleAuthSession({ user: userA }, 'SIGNED_IN');
  for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
  assert.equal(ctx.activeUser.id, 'user-r12-a');
  assert.equal(ctx.pendingManualSyncIntent, 'wipe', 'intenção wipe de A deve ser restaurada ao retornar para A');
  assert.equal(ctx.pendingSyncConflict?.manualOnly, true, 'conflito pós-wipe após troca de conta deve exigir escolha manual');
  assert.equal(autoMergeCalls, 0, 'nenhuma mesclagem automática pode ressuscitar dados apagados');
});

test('R-12 integrada B: cadeia SRS manual (mastered/today) -> merge de backup intermediário -> sync sem regressão + guarda de restauração em conflito com cronômetro pausado', async () => {
  const storage = new Map();
  const { makeEl } = makeDom();
  let timerStopped = 0;
  let confirmCalls = 0;

  const ctx = {
    HAS_SUPABASE_SYNC: true,
    STORAGE_KEY: 'estudo_student_cache_v1',
    MAX_STUDENT_STATE_BYTES: 8 * 1024 * 1024,
    WARN_STUDENT_STATE_BYTES: 6 * 1024 * 1024,
    SRS_PRESETS: { default: [], intensive: [], longterm: [] },
    LETTERS: ['A', 'B', 'C', 'D', 'E'],
    syncCore,
    activeUser: { id: 'user-r12-b2', email: 'b2@example.test' },
    userStorageKey: 'estudo_student_cache_v1:user-r12-b2',
    hydratedUserId: 'user-r12-b2',
    authGeneration: 1,
    authMode: 'login',
    stateRevision: 3,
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
    timerInterval: 123,
    timerPaused: false,
    db: {
      ...makeBaseState({
        activeExam: { id: 'sim-active-1', title: 'Prova Ativa', mode: 'estudo', questions: [QUESTION], answers: { 0: 'A' }, elapsedSec: 120 },
        srs: {
          'bank-q1': { key: 'bank-q1', streak: 2, wrongCount: 1, reviewsDone: 2, intervalDays: 3, mastered: false, lastReviewedAt: 1000, nextReviewAt: 2000 }
        }
      }),
      bank: [QUESTION]
    },
    navigator: { onLine: true },
    normalizeDifficulty: () => 'Intermediária',
    normalizeOriginName: (v) => String(v || 'Material sem origem'),
    normalizeKey: (v) => String(v || '').toLowerCase(),
    escapeHtml: (s) => String(s || ''),
    formatDateTime: (v) => String(v || ''),
    $: makeEl,
    showToast: () => {},
    setSyncPill: () => {},
    showConfirmModal: async () => { confirmCalls++; return true; },
    refreshCurrentView: () => {},
    updateBankBadge: () => {},
    applyTheme: () => {},
    stopTimer: () => { timerStopped++; ctx.timerInterval = null; },
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k)
    },
    supabaseClient: { rpc: async () => ({ data: [], error: null }) },
    setTimeout: (fn) => ({ fn }),
    clearTimeout: () => {},
    console: { warn: () => {}, error: () => {}, log: () => {} },
    Date, Promise, JSON, Math, Number, String, Boolean, Array, Object, Set, Map, Error,
    globalThis: {}
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(
    slice('    function sanitizeQuestion(', '    function bankStudyQuestionKey(') +
    slice('    function buildLoadedStudentDb(', '    async function loadFromCloud('),
    ctx
  );

  // 1) Ação manual mastered atualiza lastReviewedAt (R-10) -> backup intermediário anterior NÃO desfaz decisão
  const now = 5000;
  ctx.db.srs['bank-q1'].mastered = true;
  ctx.db.srs['bank-q1'].lastReviewedAt = Math.max(now, (Number(ctx.db.srs['bank-q1'].lastReviewedAt) || 0) + 1);
  const olderBackup = makeBaseState({
    srs: {
      'bank-q1': { key: 'bank-q1', streak: 1, wrongCount: 1, reviewsDone: 1, intervalDays: 1, mastered: false, lastReviewedAt: 3000, nextReviewAt: 4000 }
    }
  });
  const merged = ctx.buildBackupCandidate(ctx.db, olderBackup, 'merge');
  assert.equal(merged.srs['bank-q1'].mastered, true, 'backup intermediário anterior não pode reverter decisão manual mastered');
  assert.equal(merged.srs['bank-q1'].lastReviewedAt, 5000);

  // 2) Durante conflito ativo com prova em andamento, restoreStudentVersion é bloqueada antes mesmo de abrir confirmação
  ctx.registerSyncConflict(makeBaseState(), 4, '2026-12-28T00:00:00.000Z', 3, true, true);
  assert.equal(ctx.cloudStale, true);
  await ctx.restoreStudentVersion('ver-1');
  assert.equal(confirmCalls, 0, 'restauração não pode iniciar enquanto houver conflito ativo');
  assert.equal(ctx.db.activeExam.id, 'sim-active-1', 'prova ativa deve permanecer intacta durante conflito');
  assert.equal(ctx.db.activeExam.answers[0], 'A', 'resposta da prova ativa preservada');
});
