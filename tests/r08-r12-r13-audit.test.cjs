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

test('R-13: rejeição 22023 em resolveSyncConflict (inclusive ao escolher nuvem) bloqueia escolhas até reduzir snapshot, oferece exportação e reorganização e converge após revisão concorrente', async () => {
  const storage = new Map();
  const storageKey = 'estudo_student_cache_v1:user-r13-conf';
  const { makeEl } = makeDom();
  const toasts = [];
  const pills = [];
  const views = [];
  let exportedBlobs = 0;

  const localState = makeBaseState({
    activeExams: [{ id: 'int-big', title: 'Sessão Excessiva', questions: [QUESTION], answers: { 0: 'A' }, timePerQ: { 0: 10 } }],
    studyEvents: [{ id: 'ev-local', title: 'Local preservado', date: '2027-06-01', type: 'goal', completed: false, notes: 'x', createdAt: 1 }]
  });
  const cloudStateRev3 = makeBaseState({
    studyEvents: [{ id: 'ev-cloud-3', title: 'Nuvem Rev 3', date: '2027-06-01', type: 'goal', completed: false, notes: '', createdAt: 1 }]
  });
  const cloudStateRev4 = makeBaseState({
    studyEvents: [{ id: 'ev-cloud-4', title: 'Nuvem Rev 4', date: '2027-06-02', type: 'goal', completed: false, notes: '', createdAt: 2 }]
  });

  let remoteData = cloudStateRev3;
  let remoteRevision = 3;
  let rpcCalls = 0;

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
      remoteData: cloudStateRev3,
      remoteRevision: 3,
      remoteUpdatedAt: '2026-12-28T00:00:00.000Z',
      localRevision: 2,
      detectedAt: '2026-12-28T00:00:00.000Z',
      canResolve: true,
      manualOnly: true
    },
    pendingManualSyncIntent: 'replace',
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
    showView: (v) => views.push(v),
    downloadBlob: () => { exportedBlobs++; },
    Blob: class FakeBlob { constructor(parts) { this.parts = parts; } },
    refreshCurrentView: () => {},
    updateBankBadge: () => {},
    applyTheme: () => {},
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k)
    },
    supabaseClient: {
      from: () => ({
        select: () => ({
          eq: () => ({
            maybeSingle: async () => ({
              data: { data: remoteData, revision: remoteRevision, updated_at: '2026-12-28T00:05:00.000Z' },
              error: null
            })
          })
        })
      }),
      rpc: async (name, params) => {
        if (name === 'get_estudo_state_snapshot') {
          return { data: null, error: { code: 'PGRST202', message: 'Could not find the function public.get_estudo_state_snapshot in the schema cache' } };
        }
        rpcCalls++;
        if (name === 'resolve_estudo_sync_conflict_v2') {
          if ((params.p_local_data.activeExams || []).some((x) => x.id === 'int-big')) {
            return {
              data: null,
              status: 400,
              error: { code: '22023', message: 'A versão original deste dispositivo é inválida ou excede o limite de 8 MiB.' }
            };
          }
          if (params.p_expected_remote_revision !== remoteRevision) {
            return { data: [{ ok: false, stale: true, revision: remoteRevision, latest_data: remoteData }], error: null };
          }
          const finalData = params.p_choice === 'cloud' ? remoteData : params.p_local_data;
          const nextRev = params.p_choice === 'cloud' ? remoteRevision : remoteRevision + 1;
          return { data: [{ ok: true, stale: false, revision: nextRev, latest_data: finalData, conflict_id: 'cid-1' }], error: null };
        }
        return { data: null, error: new Error('RPC inesperada: ' + name) };
      }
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

  // 1) Mesmo escolhendo 'cloud', resolve_estudo_sync_conflict_v2 valida p_local_data e rejeita com 22023
  const ok = await ctx.resolveSyncConflict('cloud');
  assert.equal(ok, false);
  assert.equal(ctx.db.studyEvents[0].title, 'Local preservado', 'dados locais não podem ser descartados após 22023 na resolução');
  assert.equal(ctx.pendingSyncConflict?.manualOnly, true);
  assert.equal(makeEl('btnKeepLocalVersion').disabled, true, 'botão local deve ficar desabilitado enquanto snapshot exceder 8 MiB no servidor');
  assert.equal(makeEl('btnUseCloudVersion').disabled, true, 'botão nuvem também deve ficar desabilitado enquanto p_local_data exceder 8 MiB (RPC rejeita ambos)');
  assert.equal(makeEl('syncConflictOfflineNotice').classList.contains('hidden'), false, 'aviso de recuperação de tamanho deve estar visível');
  assert.equal(makeEl('btnExportConflictBackup').classList.contains('hidden'), false, 'botão de exportar backup deve estar acessível no modal');
  assert.equal(makeEl('btnReorganizeConflictData').classList.contains('hidden'), false, 'botão de reorganizar dados deve estar acessível no modal');
  assert.equal(makeEl('btnReorganizeConflictData').disabled, false);
  assert.doesNotMatch(makeEl('syncConflictDescription').textContent, /escolha manter a versão da nuvem/i,
    'não deve orientar escolha da nuvem enquanto p_local_data for rejeitado pela RPC');

  // 2) Exportação direta e saída controlada para reorganizar preservam conflito, intenção e cache
  assert.equal(typeof ctx.exportPersonalBackup, 'function', 'deve existir exportPersonalBackup reutilizável');
  ctx.exportPersonalBackup();
  assert.equal(exportedBlobs, 1, 'exportação direta a partir do conflito deve gerar arquivo de backup');

  assert.equal(typeof ctx.enterConflictReorganizeMode, 'function', 'deve existir enterConflictReorganizeMode para sair temporariamente do modal sem perder o conflito');
  ctx.enterConflictReorganizeMode();
  assert.equal(makeEl('syncConflictModal').classList.contains('hidden'), true, 'modal deve ocultar temporariamente para reorganização');
  assert.equal(ctx.cloudStale, true, 'cloudStale deve permanecer true durante reorganização');
  assert.ok(ctx.pendingSyncConflict && ctx.pendingSyncConflict.manualOnly === true, 'conflito manualOnly deve ser preservado');
  assert.equal(ctx.pendingManualSyncIntent, 'replace', 'intenção manualSyncIntent deve ser preservada');
  assert.equal(views[views.length - 1], 'solve', 'deve direcionar para view de sessões salvas quando houver activeExams');
  const cachedDuringReorg = JSON.parse(storage.get(storageKey));
  assert.equal(cachedDuringReorg.pending, true);
  assert.equal(cachedDuringReorg.manualSyncIntent, 'replace');
  assert.equal(cachedDuringReorg.syncConflict?.manualOnly, true);

  // 3) Estudante reduz o snapshot local enquanto outro dispositivo avança a nuvem para rev 4
  ctx.db.activeExams = [];
  ctx.db.updatedAt += 100;
  remoteData = cloudStateRev4;
  remoteRevision = 4;

  // 4) Retorno ao conflito via retryPendingSyncConflict atualiza rev 4 e reabilita as escolhas sem auto-merge
  const refreshed = await ctx.retryPendingSyncConflict();
  assert.equal(refreshed, true);
  assert.equal(ctx.pendingSyncConflict.remoteRevision, 4, 'nova consulta deve refletir revisão concorrente 4');
  assert.equal(makeEl('syncConflictModal').classList.contains('hidden'), false, 'modal deve reabrir com escolhas liberadas');
  assert.equal(makeEl('btnKeepLocalVersion').disabled, false, 'após reduzir snapshot, botão local deve reabilitar');
  assert.equal(makeEl('btnUseCloudVersion').disabled, false, 'após reduzir snapshot, botão nuvem deve reabilitar');
  assert.equal(makeEl('btnReorganizeConflictData').classList.contains('hidden'), true, 'botão de reorganização deve ocultar quando dentro do limite');

  // 5) Escolha explícita agora converge com sucesso na rev 4
  const resolved = await ctx.resolveSyncConflict('cloud');
  assert.equal(resolved, true);
  assert.equal(ctx.stateRevision, 4);
  assert.equal(ctx.pendingSyncConflict, null);
  assert.equal(ctx.pendingManualSyncIntent, null);
  assert.equal(ctx.cloudReady, true);
  assert.equal(ctx.cloudStale, false);
  assert.equal(ctx.db.studyEvents[0].title, 'Nuvem Rev 4');
  assert.equal(rpcCalls, 2);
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
        if (name === 'get_estudo_state_snapshot') {
          return { data: null, error: { code: 'PGRST202', message: 'Could not find the function public.get_estudo_state_snapshot in the schema cache' } };
        }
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

test('R-13: showSyncConflictModal com snapshot local acima do limite estimado oferece exportação direta e reorganização sem deadlock', () => {
  const storage = new Map();
  const storageKey = 'estudo_student_cache_v1:user-r13-est';
  const { makeEl } = makeDom();
  const toasts = [];
  const pills = [];
  const views = [];
  let exported = 0;

  const bigNotes = 'x'.repeat(1500);
  const localState = makeBaseState({
    studyEvents: [{ id: 'ev-huge', title: 'Grande', date: '2027-06-01', type: 'goal', completed: false, notes: bigNotes, createdAt: 1 }]
  });
  const ctx = {
    HAS_SUPABASE_SYNC: true,
    STORAGE_KEY: 'estudo_student_cache_v1',
    MAX_STUDENT_STATE_BYTES: 1024, // Teto reduzido para teste rápido e determinístico de limite estimado
    WARN_STUDENT_STATE_BYTES: 512,
    SRS_PRESETS: { default: [], intensive: [], longterm: [] },
    LETTERS: ['A', 'B', 'C', 'D', 'E'],
    syncCore,
    activeUser: { id: 'user-r13-est', email: 'est@example.test' },
    userStorageKey: storageKey,
    hydratedUserId: 'user-r13-est',
    authGeneration: 1,
    authMode: 'login',
    stateRevision: 1,
    cloudReady: false,
    cloudStale: true,
    cloudSyncFailed: false,
    hasPendingCloudSync: true,
    pendingSyncConflict: {
      remoteData: makeBaseState(),
      remoteRevision: 2,
      remoteUpdatedAt: '2026-12-28T00:00:00.000Z',
      localRevision: 1,
      detectedAt: '2026-12-28T00:00:00.000Z',
      canResolve: true,
      manualOnly: false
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
    showView: (v) => views.push(v),
    downloadBlob: () => { exported++; },
    Blob: class FakeBlob { constructor(parts) { this.parts = parts; } },
    refreshCurrentView: () => {},
    updateBankBadge: () => {},
    applyTheme: () => {},
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k)
    },
    localDebounceTimer: null,
    setTimeout, clearTimeout,
    Date, JSON, Math, Number, String, Boolean, Array, Object, Set, Map, Error,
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

  ctx.showSyncConflictModal(true);
  assert.equal(makeEl('btnKeepLocalVersion').disabled, true, 'escolha local deve ficar bloqueada acima do limite');
  assert.equal(makeEl('btnUseCloudVersion').disabled, true, 'escolha nuvem deve ficar bloqueada enquanto p_local_data exceder o limite');
  assert.equal(makeEl('btnRetrySyncConflict').classList.contains('hidden'), true);
  assert.equal(makeEl('btnExportConflictBackup').classList.contains('hidden'), false, 'exportação direta deve estar visível no modal');
  assert.equal(makeEl('btnReorganizeConflictData').classList.contains('hidden'), false, 'reorganização controlada deve estar visível no modal');

  ctx.exportPersonalBackup();
  assert.equal(exported, 1);
  ctx.enterConflictReorganizeMode();
  assert.equal(makeEl('syncConflictModal').classList.contains('hidden'), true);
  assert.equal(ctx.cloudStale, true);
  assert.equal(ctx.pendingSyncConflict.manualOnly, true, 'reorganização força manualOnly para impedir auto-merge não intencional');

  // Reduz o estado local abaixo do limite e reabre o modal
  ctx.db.studyEvents[0].notes = 'ok';
  ctx.showSyncConflictModal(true);
  assert.equal(makeEl('btnKeepLocalVersion').disabled, false);
  assert.equal(makeEl('btnUseCloudVersion').disabled, false);
  assert.equal(makeEl('btnReorganizeConflictData').classList.contains('hidden'), true);
});

test('R-13: HTTP 413 na fronteira real do SDK Supabase (status no objeto resposta, sem error.status nem texto padrão) é permanente, enquanto HTTP 502 permanece incerto', async () => {
  const storage = new Map();
  const storageKey = 'estudo_student_cache_v1:user-r13-413';
  const { makeEl } = makeDom();
  const toasts = [];
  const pills = [];
  let rpcResponse = null;
  let rpcCalls = 0;

  const localState = makeBaseState({
    studyEvents: [{ id: 'ev-413', title: 'Evento 413', date: '2027-06-01', type: 'goal', completed: false, notes: 'ok', createdAt: 1 }]
  });

  const ctx = {
    HAS_SUPABASE_SYNC: true,
    STORAGE_KEY: 'estudo_student_cache_v1',
    MAX_STUDENT_STATE_BYTES: 8 * 1024 * 1024,
    WARN_STUDENT_STATE_BYTES: 6 * 1024 * 1024,
    SRS_PRESETS: { default: [], intensive: [], longterm: [] },
    LETTERS: ['A', 'B', 'C', 'D', 'E'],
    syncCore,
    activeUser: { id: 'user-r13-413', email: '413@example.test' },
    userStorageKey: storageKey,
    hydratedUserId: 'user-r13-413',
    authGeneration: 1,
    authMode: 'login',
    stateRevision: 1,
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
      rpc: async () => {
        rpcCalls++;
        return rpcResponse;
      }
    },
    setTimeout: (fn, ms) => ({ fn, ms, cleared: false }),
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
    slice('    function serializeStudentState(', '    function persistDb('),
    ctx
  );

  // 1) pushStudentState com formato exato do @supabase/postgrest-js para HTTP 413 (status no wrapper, error sem .status e sem "payload too large")
  rpcResponse = {
    data: null,
    error: { message: 'Gateway rejected entity', details: null, hint: null, code: '' },
    status: 413,
    statusText: 'Payload Too Large'
  };
  await ctx.pushStudentState();
  assert.equal(rpcCalls, 1);
  assert.equal(ctx.retryTimer, null, 'HTTP 413 no wrapper do SDK não pode agendar retryTimer infinito');
  assert.ok(ctx.pushStudentState.permanentRejection && ctx.pushStudentState.permanentRejection.oversized === true,
    'HTTP 413 no wrapper do SDK deve registrar permanentRejection oversized');
  assert.match(pills[pills.length - 1].text, /Limite de 8 MiB/i);

  // Segunda chamada automática para o mesmo snapshot não dispara nova RPC
  await ctx.pushStudentState();
  assert.equal(rpcCalls, 1, 'HTTP 413 deve bloquear retentativa automática repetida para o mesmo snapshot');

  // 2) resolveSyncConflict com o mesmo HTTP 413 no wrapper do SDK -> rejeição permanente (export + reorganizar, escolhas bloqueadas)
  ctx.cloudReady = false;
  ctx.cloudStale = true;
  ctx.pendingSyncConflict = {
    remoteData: makeBaseState(),
    remoteRevision: 2,
    remoteUpdatedAt: '2026-12-28T00:00:00.000Z',
    localRevision: 1,
    detectedAt: '2026-12-28T00:00:00.000Z',
    canResolve: true,
    manualOnly: true
  };
  const ok413 = await ctx.resolveSyncConflict('device');
  assert.equal(ok413, false);
  assert.equal(ctx.pendingSyncConflict.canResolve, true, 'HTTP 413 é rejeição pré-gravação comprovada, não falha incerta de transporte');
  assert.equal(makeEl('btnKeepLocalVersion').disabled, true, 'botão local bloqueado após HTTP 413');
  assert.equal(makeEl('btnUseCloudVersion').disabled, true, 'botão nuvem bloqueado após HTTP 413');
  assert.equal(makeEl('btnReorganizeConflictData').classList.contains('hidden'), false, 'HTTP 413 em conflito deve liberar caminho de reorganização');

  // 3) Contraste obrigatório: HTTP 502 no wrapper do SDK em resolveSyncConflict É INCERTO (canResolve=false, sem modo reorganização)
  ctx.db.studyEvents[0].notes = 'alterado-para-novo-snapshot';
  ctx.db.updatedAt += 50;
  ctx.pendingSyncConflict = {
    remoteData: makeBaseState(),
    remoteRevision: 2,
    remoteUpdatedAt: '2026-12-28T00:00:00.000Z',
    localRevision: 1,
    detectedAt: '2026-12-28T00:00:00.000Z',
    canResolve: true,
    manualOnly: true
  };
  rpcResponse = {
    data: null,
    error: { message: 'Bad Gateway', details: null, hint: null, code: '' },
    status: 502,
    statusText: 'Bad Gateway'
  };
  const ok502 = await ctx.resolveSyncConflict('device');
  assert.equal(ok502, false);
  assert.equal(ctx.pendingSyncConflict.canResolve, false, 'HTTP 502 deve ser tratado como resultado INCERTO exigindo nova consulta');
  assert.equal(makeEl('btnRetrySyncConflict').classList.contains('hidden'), false, 'HTTP 502 deve exibir botão Tentar novamente');
  assert.equal(makeEl('btnReorganizeConflictData').classList.contains('hidden'), true, 'HTTP 502 não deve ser classificado como excesso de tamanho');
});

