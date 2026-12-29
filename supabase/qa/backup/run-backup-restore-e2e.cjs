// Exercício ponta a ponta do Bloco S2 (duas instâncias descartáveis Supabase CLI):
// - Modo `seed`: cria 2 estudantes sintéticos + 1 admin na Instância #1, publica questões,
//   grava estados + par de conflito (rev 3) e salva estado sintético temporário (sem logar segredos).
// - Modo `advance`: avança o Estudante A na Instância #1 para rev 5 após o backup (simula RPO > 0).
// - Modo `verify`: valida na Instância #2 restaurada (limpa):
//     1) Invalidação de refresh_token antigo vs comportamento de access JWT (mesmo segredo vs segredo distinto);
//     2) Login real com senhas originais (A, B, admin);
//     3) Dados, isolamento A/B, privilégio admin, biblioteca e todas as travas S1 (A-04, A-09 8 RPCs + v1, A-16, A-22);
//     4) Playwright real em Chromium: dispositivo com cache limpo (rev 5 > rev 3) e cache pendente offline (rev 6 > rev 4)
//        reconectando contra servidor restaurado, sem perda silenciosa e com convergência confirmada;
//     5) Medição do tempo total de recuperação descartável (em ms/s).
const { chromium } = require('@playwright/test');
const assert = require('node:assert/strict');
const { randomUUID, createHmac } = require('node:crypto');
const fs = require('node:fs');

const mode = process.argv[2];
const api = process.env.S2_API_URL || 'http://127.0.0.1:54321';
const app = process.env.S2_APP_URL || 'http://127.0.0.1:4173';
const anon = process.env.QA_ANON_KEY;
const service = process.env.QA_SERVICE_KEY;
const stateFile = process.env.S2_STATE_FILE;

function check(cond, msg) {
  if (!cond) throw new Error(msg);
}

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
      notes: 'Sintético S2',
      createdAt: 1000 + i
    })),
    bankStudy: { favorites: {}, review: {}, consulted: {}, errorArchive: {} }
  };
}

async function req(path, method = 'GET', data, token = anon, key = anon) {
  const res = await fetch(api + path, {
    method,
    headers: {
      apikey: key,
      Authorization: 'Bearer ' + token,
      'Content-Type': 'application/json',
      Prefer: 'return=representation'
    },
    body: data === undefined ? undefined : JSON.stringify(data)
  });
  let body = null;
  try { body = await res.json(); } catch (_) {}
  return { ok: res.ok, status: res.status, body };
}

async function createUser(email, password) {
  const r = await req('/auth/v1/admin/users', 'POST', { email, password, email_confirm: true }, service, service);
  check(r.ok && r.body?.id, 'Falha ao criar conta sintética S2: ' + r.status);
  return r.body.id;
}

async function login(email, password) {
  return req('/auth/v1/token?grant_type=password', 'POST', { email, password });
}

function signForeignJwt(sub) {
  const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const header = b64({ alg: 'HS256', typ: 'JWT' });
  const payload = b64({ aud: 'authenticated', role: 'authenticated', sub, iat: now, exp: now + 3600 });
  const sig = createHmac('sha256', 'rotated-secret-from-other-project-' + randomUUID())
    .update(header + '.' + payload)
    .digest('base64url');
  return header + '.' + payload + '.' + sig;
}

async function runSeed() {
  check(anon && service && stateFile, 'Variáveis QA_ANON_KEY, QA_SERVICE_KEY ou S2_STATE_FILE ausentes');
  const emailA = 's2-student-a@example.test';
  const passA = 'QaS2A!' + randomUUID();
  const emailB = 's2-student-b@example.test';
  const passB = 'QaS2B!' + randomUUID();
  const emailAdmin = 's2-admin@example.test';
  const passAdmin = 'QaS2Adm!' + randomUUID();

  const idA = await createUser(emailA, passA);
  const idB = await createUser(emailB, passB);
  const idAdmin = await createUser(emailAdmin, passAdmin);

  // Promove admin na tabela estudo_admins via service_role
  const insAdm = await req('/rest/v1/estudo_admins', 'POST', { user_id: idAdmin }, service, service);
  check(insAdm.ok, 'Falha ao promover admin sintético S2: ' + insAdm.status);

  const loginAdmin = await login(emailAdmin, passAdmin);
  check(loginAdmin.ok, 'Login admin na Instância #1 falhou');
  const tokAdmin = loginAdmin.body.access_token;
  const pubRes = await req('/rest/v1/rpc/publish_estudo_questions', 'POST', {
    p_questions: [
      { bankId: 'qa-s2-q1', origin: 'Caderno S2', enunciado: 'Questão sintética 1', gabarito: 'A', alternativas: { A: 'A', B: 'B', C: 'C', D: 'D', E: 'E' } },
      { bankId: 'qa-s2-q2', origin: 'Caderno S2', enunciado: 'Questão sintética 2', gabarito: 'B', alternativas: { A: 'A', B: 'B', C: 'C', D: 'D', E: 'E' } }
    ]
  }, tokAdmin);
  check(pubRes.ok && pubRes.body === 2, 'Publicação de questões sintéticas S2 falhou');

  // Estudante A grava rev 1 -> rev 2 -> conflito v2 (rev 3 + par cloud/device)
  const loginA = await login(emailA, passA);
  check(loginA.ok && loginA.body.access_token && loginA.body.refresh_token, 'Login Estudante A na Instância #1 falhou');
  const tokA = loginA.body.access_token;
  const refreshA = loginA.body.refresh_token;

  check((await req('/rest/v1/rpc/save_estudo_state', 'POST', { p_data: makeState(['ev-rev1'], 100), p_expected_revision: 0 }, tokA)).body?.[0]?.ok, 'save A rev 1');
  check((await req('/rest/v1/rpc/save_estudo_state', 'POST', { p_data: makeState(['ev-rev1', 'ev-rev2'], 200), p_expected_revision: 1 }, tokA)).body?.[0]?.ok, 'save A rev 2');
  const confA = await req('/rest/v1/rpc/resolve_estudo_sync_conflict_v2', 'POST', {
    p_choice: 'device',
    p_local_data: makeState(['ev-rev1', 'ev-rev2', 'ev-rev3'], 300),
    p_final_data: null,
    p_expected_remote_revision: 2,
    p_local_revision: 2
  }, tokA);
  check(confA.ok && confA.body?.[0]?.ok && confA.body[0].revision === 3, 'resolve_estudo_sync_conflict_v2 A rev 3 falhou');

  const versA = await req('/rest/v1/rpc/get_estudo_state_versions', 'POST', { p_limit: 60 }, tokA);
  check(versA.ok && versA.body.length === 2, 'Histórico de versões A na Instância #1 deveria ter 2 linhas');

  // Estudante B grava rev 1
  const loginB = await login(emailB, passB);
  check(loginB.ok, 'Login Estudante B na Instância #1 falhou');
  const tokB = loginB.body.access_token;
  check((await req('/rest/v1/rpc/save_estudo_state', 'POST', { p_data: makeState(['ev-b1'], 150), p_expected_revision: 0 }, tokB)).body?.[0]?.ok, 'save B rev 1');

  fs.writeFileSync(stateFile, JSON.stringify({
    emailA, passA, idA,
    emailB, passB, idB,
    emailAdmin, passAdmin, idAdmin,
    oldAccessTokenA: tokA,
    oldRefreshTokenA: refreshA,
    versionIdA: versA.body[0].id
  }), { mode: 0o600 });

  console.log('PASS [s2-seed]: Instância #1 povoada (A rev=3 + 2 snapshots, B rev=1, admin + 2 questões).');
}

async function runAdvance() {
  const st = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  const loginA = await login(st.emailA, st.passA);
  check(loginA.ok, 'Login A para advance falhou');
  const tokA = loginA.body.access_token;
  check((await req('/rest/v1/rpc/save_estudo_state', 'POST', {
    p_data: makeState(['ev-rev1', 'ev-rev2', 'ev-rev3', 'ev-post-backup-rev4'], 400),
    p_expected_revision: 3
  }, tokA)).body?.[0]?.ok, 'advance A rev 4');
  check((await req('/rest/v1/rpc/save_estudo_state', 'POST', {
    p_data: makeState(['ev-rev1', 'ev-rev2', 'ev-rev3', 'ev-post-backup-rev4', 'ev-post-backup-rev5'], 500),
    p_expected_revision: 4
  }, tokA)).body?.[0]?.ok, 'advance A rev 5');
  console.log('PASS [s2-advance]: Instância #1 avançada para rev 5 após o backup (simulação RPO > 0).');
}

async function runVerify() {
  check(anon && stateFile, 'Variáveis QA_ANON_KEY ou S2_STATE_FILE ausentes');
  const st = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  const tRecoveryStart = Number(process.env.S2_RECOVERY_START_MS || Date.now());

  // 1) Política de invalidação de sessões: diferenciação explícita entre refresh_token e access JWT
  const refreshAttempt = await req('/auth/v1/token?grant_type=refresh_token', 'POST', {
    refresh_token: st.oldRefreshTokenA
  });
  check(!refreshAttempt.ok, 'Refresh token antigo deveria ser recusado após restauração (status=' + refreshAttempt.status + ')');

  const oldUserCall = await req('/auth/v1/user', 'GET', undefined, st.oldAccessTokenA);
  check(!oldUserCall.ok, 'GET /auth/v1/user com sessão removida deveria falhar no GoTrue (status=' + oldUserCall.status + ')');

  const foreignJwtCall = await req('/rest/v1/estudo_student_states?user_id=eq.' + st.idA, 'GET', undefined, signForeignJwt(st.idA));
  check(!foreignJwtCall.ok && foreignJwtCall.status === 401, 'JWT assinado com segredo distinto deveria receber HTTP 401 imediato (status=' + foreignJwtCall.status + ')');

  const sameSecretRest = await req('/rest/v1/estudo_student_states?user_id=eq.' + st.idA, 'GET', undefined, st.oldAccessTokenA);
  console.log(
    'INFO [s2-tokens]: refresh_token antigo RECUSADO (HTTP ' + refreshAttempt.status + '); ' +
    'GoTrue /auth/v1/user RECUSADO (HTTP ' + oldUserCall.status + '); ' +
    'JWT de segredo distinto RECUSADO (HTTP ' + foreignJwtCall.status + '); ' +
    'JWT pré-restore com mesmo segredo em PostgREST stateless = HTTP ' + sameSecretRest.status +
    ' (evidência de que rotação de JWT_SECRET ou novo projeto invalida imediatamente access JWTs, enquanto restore in-place sem rotação depende da expiração exp).'
  );

  // 2) Login real pós-restauração com as senhas originais (A, B, admin)
  const loginA = await login(st.emailA, st.passA);
  const loginB = await login(st.emailB, st.passB);
  const loginAdmin = await login(st.emailAdmin, st.passAdmin);
  check(loginA.ok && loginB.ok && loginAdmin.ok, 'Login real pós-restauração falhou para uma das contas sintéticas');
  const tokA = loginA.body.access_token;
  const tokB = loginB.body.access_token;
  const tokAdmin = loginAdmin.body.access_token;

  // 3) Integridade dos dados, privilégios admin, isolamento A/B e todas as travas S1 via PostgREST real
  const isAdmTrue = await req('/rest/v1/rpc/is_estudo_admin', 'POST', {}, tokAdmin);
  const isAdmFalse = await req('/rest/v1/rpc/is_estudo_admin', 'POST', {}, tokA);
  check(isAdmTrue.ok && isAdmTrue.body === true, 'Privilégio admin não restaurado');
  check(isAdmFalse.ok && isAdmFalse.body === false, 'Estudante visto indevidamente como admin');

  const pubAdmin = await req('/rest/v1/rpc/publish_estudo_questions', 'POST', {
    p_questions: [{ bankId: 'qa-s2-q3', origin: 'Caderno S2', enunciado: 'Questão pós-restore', gabarito: 'C', alternativas: { A: 'A', B: 'B', C: 'C', D: 'D', E: 'E' } }]
  }, tokAdmin);
  check(pubAdmin.ok && pubAdmin.body === 1, 'Admin não conseguiu publicar após restauração');
  check(!(await req('/rest/v1/rpc/publish_estudo_questions', 'POST', { p_questions: [] }, tokA)).ok, 'Não-admin publicou após restauração');

  const qs = await req('/rest/v1/rpc/get_estudo_questions', 'POST', { p_limit: 50, p_offset: 0 }, tokA);
  check(qs.ok && qs.body.length === 3, 'Biblioteca restaurada deveria ter 3 questões, obteve ' + qs.body?.length);

  const stateA = await req('/rest/v1/estudo_student_states?user_id=eq.' + st.idA, 'GET', undefined, tokA);
  check(stateA.ok && stateA.body.length === 1 && stateA.body[0].revision === 3, 'Estado A deveria estar na rev 3 pós-restauração');
  assert.deepEqual(stateA.body[0].data.studyEvents.map((e) => e.id), ['ev-rev1', 'ev-rev2', 'ev-rev3']);

  const stateB = await req('/rest/v1/estudo_student_states?user_id=eq.' + st.idB, 'GET', undefined, tokB);
  check(stateB.ok && stateB.body.length === 1 && stateB.body[0].revision === 1, 'Estado B deveria estar na rev 1 pós-restauração');

  // Isolamento estrito B -> A
  const crossRead = await req('/rest/v1/estudo_student_states?user_id=eq.' + st.idA, 'GET', undefined, tokB);
  check(crossRead.ok && crossRead.body.length === 0, 'Isolamento violado: B leu estado de A');
  const crossVers = await req('/rest/v1/rpc/get_estudo_state_versions', 'POST', { p_limit: 60 }, tokB);
  check(crossVers.ok && crossVers.body.length === 0, 'Isolamento violado: B leu histórico de A');
  check(!(await req('/rest/v1/rpc/restore_estudo_state_version', 'POST', { p_version_id: st.versionIdA, p_expected_revision: 1 }, tokB)).ok, 'Isolamento violado: B restaurou snapshot de A');

  // Travas S1 preservadas após restauração (A-04, A-09 8 RPCs + v1, A-16 pares, A-22 compatibilidade)
  check(!(await req('/rest/v1/estudo_student_states?user_id=eq.' + st.idA, 'PATCH', { data: { tamper: true } }, tokA)).ok, 'A-04 violado pós-restore: PATCH direto permitido');
  check(!(await req('/rest/v1/estudo_student_states', 'POST', { user_id: st.idA, data: {} }, tokA)).ok, 'A-04 violado pós-restore: INSERT direto permitido');
  for (const [rpcName, payload] of [
    ['is_estudo_admin', {}],
    ['get_estudo_questions', { p_limit: 10, p_offset: 0 }],
    ['get_estudo_state_versions', { p_limit: 60 }],
    ['save_estudo_state', { p_data: {}, p_expected_revision: 0 }],
    ['publish_estudo_questions', { p_questions: [] }],
    ['resolve_estudo_sync_conflict', { p_choice: 'device', p_local_data: {}, p_expected_remote_revision: 0, p_local_revision: 0 }],
    ['resolve_estudo_sync_conflict_v2', { p_choice: 'device', p_local_data: {}, p_final_data: null, p_expected_remote_revision: 0, p_local_revision: 0 }],
    ['restore_estudo_state_version', { p_version_id: randomUUID(), p_expected_revision: 0 }]
  ]) {
    check(!(await req('/rest/v1/rpc/' + rpcName, 'POST', payload)).ok, 'A-09 violado pós-restore: anon executou ' + rpcName);
  }
  check(!(await req('/rest/v1/rpc/resolve_estudo_sync_conflict', 'POST', { p_choice: 'device', p_local_data: makeState(), p_expected_remote_revision: 3, p_local_revision: 3 }, tokA)).ok, 'A-09 S1-B2 violado pós-restore: v1 executável');
  const versA = await req('/rest/v1/rpc/get_estudo_state_versions', 'POST', { p_limit: 60 }, tokA);
  check(versA.ok && versA.body.length === 2 && versA.body[0].conflict_id === versA.body[1].conflict_id && versA.body[0].source === 'cloud' && versA.body[1].source === 'device', 'A-16 par íntegro cloud->device violado pós-restore');
  check((await req('/rest/v1/estudo_bank_questions?select=id&limit=1', 'GET', undefined, tokA)).ok, 'A-22 compatibilidade main quebrada pós-restore');
  check(!(await req('/rest/v1/estudo_bank_questions?select=id&limit=1', 'GET')).ok, 'A-22 anon leu biblioteca pós-restore');

  console.log('PASS [s2-postgrest]: Auth, isolamento A/B, admin, biblioteca, A-04, A-09 (8 RPCs + v1), A-16 e A-22 100% íntegros após restauração.');

  // 4) Playwright real contra a Instância #2 restaurada:
  //    Cenário A: dispositivo com cache limpo na rev 5 (pending:false) vs servidor restaurado na rev 3
  //    Cenário B: dispositivo com cache pendente na rev 6 (pending:true) abrindo offline e reconectando contra rev 4
  const browser = await chromium.launch();
  try {
    // --- Cenário A: cache limpo rev 5 > servidor restaurado rev 3 ---
    const ctxA = await browser.newContext();
    const pageA = await ctxA.newPage();
    await pageA.route('**/*', (route) => {
      const u = new URL(route.request().url());
      return ['127.0.0.1', 'localhost', 'cdn.jsdelivr.net'].includes(u.hostname) ? route.continue() : route.abort();
    });
    const rev5Data = makeState(['ev-rev1', 'ev-rev2', 'ev-rev3', 'ev-post-backup-rev4', 'ev-post-backup-rev5'], 500);
    await pageA.addInitScript(({ uid, payload }) => {
      const key = 'estudo_student_cache_v1:' + uid;
      if (!localStorage.getItem(key)) {
        localStorage.setItem(key, JSON.stringify({ __estudoCache: true, revision: 5, pending: false, data: payload }));
      }
    }, { uid: st.idA, payload: rev5Data });

    await pageA.goto(app);
    await pageA.locator('#authEmail').fill(st.emailA);
    await pageA.locator('#authPassword').fill(st.passA);
    await pageA.locator('#authSubmit').click();

    // Deve abrir modal de conflito manual (NÃO sobrescrever silenciosamente rev 5 com rev 3)
    await pageA.locator('#syncConflictModal').waitFor({ state: 'visible', timeout: 45000 });
    const descA = await pageA.locator('#syncConflictDescription').textContent();
    check(/mais recente|backup|restaura/i.test(descA || ''), 'Descrição de rollback ausente no modal: ' + descA);
    const cacheBeforeChoiceA = await pageA.evaluate((uid) => JSON.parse(localStorage.getItem('estudo_student_cache_v1:' + uid)), st.idA);
    assert.deepEqual(cacheBeforeChoiceA.data.studyEvents.map((e) => e.id), ['ev-rev1', 'ev-rev2', 'ev-rev3', 'ev-post-backup-rev4', 'ev-post-backup-rev5']);

    // Estudante escolhe manter a versão deste dispositivo -> servidor converge na rev 4 com todos os 5 eventos
    await pageA.locator('#btnKeepLocalVersion').click();
    await pageA.locator('#syncConflictModal').waitFor({ state: 'hidden', timeout: 30000 });
    await pageA.locator('#syncStatus').filter({ hasText: 'Sincronizado' }).waitFor({ timeout: 30000 });

    const afterA = await req('/rest/v1/estudo_student_states?user_id=eq.' + st.idA, 'GET', undefined, tokA);
    check(afterA.ok && afterA.body[0].revision === 4, 'Servidor deveria convergir na rev 4 após escolha local (obteve ' + afterA.body?.[0]?.revision + ')');
    assert.deepEqual(afterA.body[0].data.studyEvents.map((e) => e.id), ['ev-rev1', 'ev-rev2', 'ev-rev3', 'ev-post-backup-rev4', 'ev-post-backup-rev5']);
    const versAfterA = await req('/rest/v1/rpc/get_estudo_state_versions', 'POST', { p_limit: 60 }, tokA);
    check(versAfterA.ok && versAfterA.body.length === 4, 'Histórico de versões deveria preservar o par original + par do rollback (4 linhas)');

    // --- Cenário B: dispositivo com cache pendente rev 6 > servidor rev 4 abrindo offline e reconectando ---
    const rev6Pending = makeState(['ev-rev1', 'ev-rev2', 'ev-rev3', 'ev-post-backup-rev4', 'ev-post-backup-rev5', 'ev-offline-s2'], 650);
    await pageA.evaluate(({ uid, payload }) => {
      localStorage.setItem('estudo_student_cache_v1:' + uid, JSON.stringify({
        __estudoCache: true,
        revision: 6,
        pending: true,
        data: payload
      }));
    }, { uid: st.idA, payload: rev6Pending });

    let blockStateGet = true;
    await pageA.route('**/rest/v1/estudo_student_states*', (route) => {
      if (blockStateGet) return route.abort('internetdisconnected');
      return route.continue();
    });

    await pageA.reload();
    await pageA.locator('.app-shell').waitFor({ state: 'visible', timeout: 45000 });
    await pageA.locator('#syncStatus').filter({ hasText: /Offline/i }).waitFor({ timeout: 30000 });
    const cacheOffline = await pageA.evaluate((uid) => JSON.parse(localStorage.getItem('estudo_student_cache_v1:' + uid)), st.idA);
    assert.deepEqual(cacheOffline.data.studyEvents.map((e) => e.id), rev6Pending.studyEvents.map((e) => e.id));

    // Reconexão online: consulta rev 4 restaurada vs rev 6 pendente -> exige escolha manual, sem auto-merge destrutivo
    blockStateGet = false;
    await pageA.evaluate(() => window.dispatchEvent(new Event('online')));
    await pageA.locator('#syncConflictModal').waitFor({ state: 'visible', timeout: 30000 });
    await pageA.locator('#btnKeepLocalVersion').click();
    await pageA.locator('#syncConflictModal').waitFor({ state: 'hidden', timeout: 30000 });
    await pageA.locator('#syncStatus').filter({ hasText: 'Sincronizado' }).waitFor({ timeout: 30000 });

    const afterB = await req('/rest/v1/estudo_student_states?user_id=eq.' + st.idA, 'GET', undefined, tokA);
    check(afterB.ok && afterB.body[0].revision === 5, 'Servidor deveria convergir na rev 5 após reconexão offline (obteve ' + afterB.body?.[0]?.revision + ')');
    assert.deepEqual(afterB.body[0].data.studyEvents.map((e) => e.id), rev6Pending.studyEvents.map((e) => e.id));

    await ctxA.close();
  } finally {
    await browser.close();
  }

  const totalRecoveryMs = Date.now() - tRecoveryStart;
  console.log(
    'PASS [s2-playwright-rollback]: cache limpo (rev 5 > rev 3) e cache pendente offline (rev 6 > rev 4) preservados sem perda silenciosa e convergidos no servidor restaurado. ' +
    'Tempo integral medido de recuperação descartável (boot Instância #2 + restore + validação + app funcional) = ' +
    totalRecoveryMs + ' ms (' + (totalRecoveryMs / 1000).toFixed(1) + ' s; métrica sintética descartável, não SLA hospedado).'
  );
}

(async () => {
  if (mode === 'seed') await runSeed();
  else if (mode === 'advance') await runAdvance();
  else if (mode === 'verify') await runVerify();
  else throw new Error('Modo inválido: use seed | advance | verify');
})().catch((err) => {
  console.error('FALHA [test-backup-restore-e2e]:', err && err.message ? err.message : err);
  process.exitCode = 1;
});
