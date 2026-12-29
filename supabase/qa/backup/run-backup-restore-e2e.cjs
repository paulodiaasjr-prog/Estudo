// Exercício ponta a ponta do Bloco S2/S2b (duas instâncias descartáveis Supabase CLI):
// Suporta dois modos de esquema via S2_SCHEMA_MODE:
// - `post-s1-s2` (padrão): S1 + candidato aditivo S2 (`estudo_recovery_state`, `save_estudo_state_v2`,
//   `resolve_estudo_sync_conflict_v3`), escrita concorrente durante exportação sob snapshot compartilhado,
//   rotação G1 -> G2 na restauração, rejeição atômica em aba aberta e colisões Playwright (rev ==, rev >, pending offline).
// - `pre-s1`: baseline hospedado atual (00-initial + 3 migrations, sem S1/S2), validando compatibilidade
//   de backup/restauração, fallback gracioso sem `estudo_recovery_state` e defesa em profundidade via `syncedDigest`.
const { chromium } = require('@playwright/test');
const assert = require('node:assert/strict');
const { randomUUID, createHmac } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const syncCore = require(path.join(__dirname, '../../../public/sync-core.js'));

const mode = process.argv[2];
const schemaMode = process.env.S2_SCHEMA_MODE || 'post-s1-s2';
const isPreS1 = schemaMode === 'pre-s1';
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
    studyEvents: events.map((id) => ({
      id,
      title: 'Evento ' + id,
      type: 'goal',
      date: '2026-12-29',
      completed: false,
      notes: 'Sintético S2'
    })),
    bankStudy: { favorites: {}, review: {}, consulted: {}, errorArchive: {} }
  };
}

async function req(urlPath, method = 'GET', data, token = anon, key = anon) {
  const res = await fetch(api + urlPath, {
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

async function getRecoveryGen(token) {
  const r = await req('/rest/v1/estudo_recovery_state?id=eq.1&select=recovery_generation', 'GET', undefined, token);
  if (!r.ok) return null;
  return Array.isArray(r.body) && r.body[0]?.recovery_generation ? r.body[0].recovery_generation : null;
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

  const loginA = await login(emailA, passA);
  check(loginA.ok && loginA.body.access_token && loginA.body.refresh_token, 'Login Estudante A na Instância #1 falhou');
  const tokA = loginA.body.access_token;
  const refreshA = loginA.body.refresh_token;

  let initialRecoveryGen = null;
  if (!isPreS1) {
    initialRecoveryGen = await getRecoveryGen(tokA);
    check(Boolean(initialRecoveryGen), 'estudo_recovery_state ausente na Instância #1 (modo post-s1-s2)');
    check((await req('/rest/v1/rpc/save_estudo_state_v2', 'POST', {
      p_data: makeState(['ev-rev1'], 100),
      p_expected_revision: 0,
      p_expected_recovery_generation: initialRecoveryGen
    }, tokA)).body?.[0]?.ok, 'save_estudo_state_v2 A rev 1');
    check((await req('/rest/v1/rpc/save_estudo_state_v2', 'POST', {
      p_data: makeState(['ev-rev1', 'ev-rev2'], 200),
      p_expected_revision: 1,
      p_expected_recovery_generation: initialRecoveryGen
    }, tokA)).body?.[0]?.ok, 'save_estudo_state_v2 A rev 2');
    const confA = await req('/rest/v1/rpc/resolve_estudo_sync_conflict_v3', 'POST', {
      p_choice: 'device',
      p_local_data: makeState(['ev-rev1', 'ev-rev2', 'ev-rev3'], 300),
      p_final_data: null,
      p_expected_remote_revision: 2,
      p_local_revision: 2,
      p_expected_recovery_generation: initialRecoveryGen
    }, tokA);
    check(confA.ok && confA.body?.[0]?.ok && confA.body[0].revision === 3, 'resolve_estudo_sync_conflict_v3 A rev 3 falhou');
  } else {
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
  }

  const versA = await req('/rest/v1/rpc/get_estudo_state_versions', 'POST', { p_limit: 60 }, tokA);
  check(versA.ok && versA.body.length === 2, 'Histórico de versões A na Instância #1 deveria ter 2 linhas');

  const loginB = await login(emailB, passB);
  check(loginB.ok, 'Login Estudante B na Instância #1 falhou');
  const tokB = loginB.body.access_token;
  if (!isPreS1) {
    check((await req('/rest/v1/rpc/save_estudo_state_v2', 'POST', {
      p_data: makeState(['ev-b1'], 150),
      p_expected_revision: 0,
      p_expected_recovery_generation: initialRecoveryGen
    }, tokB)).body?.[0]?.ok, 'save_v2 B rev 1');
  } else {
    check((await req('/rest/v1/rpc/save_estudo_state', 'POST', { p_data: makeState(['ev-b1'], 150), p_expected_revision: 0 }, tokB)).body?.[0]?.ok, 'save B rev 1');
  }

  fs.writeFileSync(stateFile, JSON.stringify({
    schemaMode,
    emailA, passA, idA,
    emailB, passB, idB,
    emailAdmin, passAdmin, idAdmin,
    oldAccessTokenA: tokA,
    oldRefreshTokenA: refreshA,
    versionIdA: versA.body[0].id,
    initialRecoveryGen
  }), { mode: 0o600 });

  console.log('PASS [s2-seed/' + schemaMode + ']: Instância #1 povoada (A rev=3 + 2 snapshots, B rev=1, admin + 2 questões, gen=' + (initialRecoveryGen || 'pre-s2') + ').');
}

// Escritas concorrentes durante backup-export.sh (prova snapshot compartilhado MVCC)
async function runConcurrentWrite() {
  const stopFile = process.env.S2_STOP_WRITER_FILE;
  check(stopFile && stateFile, 'S2_STOP_WRITER_FILE ou S2_STATE_FILE ausentes');
  const st = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  const loginB = await login(st.emailB, st.passB);
  const loginAdmin = await login(st.emailAdmin, st.passAdmin);
  check(loginB.ok && loginAdmin.ok, 'Login para concurrent-write falhou');
  const tokB = loginB.body.access_token;
  const tokAdmin = loginAdmin.body.access_token;

  let revB = 1;
  let writes = 0;
  const start = Date.now();
  while (!fs.existsSync(stopFile) && Date.now() - start < 25000) {
    writes++;
    const events = ['ev-b1'];
    for (let i = 1; i <= writes; i++) events.push('ev-b-conc-' + i);
    const saveB = st.initialRecoveryGen
      ? await req('/rest/v1/rpc/save_estudo_state_v2', 'POST', {
        p_data: makeState(events, 150 + writes * 10),
        p_expected_revision: revB,
        p_expected_recovery_generation: st.initialRecoveryGen
      }, tokB)
      : await req('/rest/v1/rpc/save_estudo_state', 'POST', {
        p_data: makeState(events, 150 + writes * 10),
        p_expected_revision: revB
      }, tokB);
    if (saveB.ok && saveB.body?.[0]?.ok) revB = saveB.body[0].revision;
    if (writes === 2) {
      await req('/rest/v1/rpc/publish_estudo_questions', 'POST', {
        p_questions: [{
          bankId: 'qa-s2-q-concurrent',
          origin: 'Caderno S2 Concorrente',
          enunciado: 'Questão publicada durante exportação de backup',
          gabarito: 'D',
          alternativas: { A: 'A', B: 'B', C: 'C', D: 'D', E: 'E' }
        }]
      }, tokAdmin);
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  console.log('PASS [s2-concurrent-write]: ' + writes + ' mutações concorrentes executadas em Estudante B + biblioteca durante a janela do backup (revB final=' + revB + ').');
}

async function runAdvance() {
  const st = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  const loginA = await login(st.emailA, st.passA);
  check(loginA.ok, 'Login A para advance falhou');
  const tokA = loginA.body.access_token;
  const saveFn = (events, ts, rev) => (st.initialRecoveryGen
    ? req('/rest/v1/rpc/save_estudo_state_v2', 'POST', {
      p_data: makeState(events, ts),
      p_expected_revision: rev,
      p_expected_recovery_generation: st.initialRecoveryGen
    }, tokA)
    : req('/rest/v1/rpc/save_estudo_state', 'POST', {
      p_data: makeState(events, ts),
      p_expected_revision: rev
    }, tokA));
  check((await saveFn(['ev-rev1', 'ev-rev2', 'ev-rev3', 'ev-post-backup-rev4'], 400, 3)).body?.[0]?.ok, 'advance A rev 4');
  check((await saveFn(['ev-rev1', 'ev-rev2', 'ev-rev3', 'ev-post-backup-rev4', 'ev-post-backup-rev5'], 500, 4)).body?.[0]?.ok, 'advance A rev 5');
  console.log('PASS [s2-advance]: Instância #1 avançada para rev 5 após o backup (simulação RPO > 0).');
}

async function runVerify() {
  check(anon && stateFile, 'Variáveis QA_ANON_KEY ou S2_STATE_FILE ausentes');
  const st = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  const tRecoveryStart = Number(process.env.S2_RECOVERY_START_MS || Date.now());

  // 1) Política de invalidação de sessões: refresh_token vs access JWT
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
    'INFO [s2-tokens/' + schemaMode + ']: refresh_token antigo RECUSADO (HTTP ' + refreshAttempt.status + '); ' +
    'GoTrue /auth/v1/user RECUSADO (HTTP ' + oldUserCall.status + '); ' +
    'JWT de segredo distinto RECUSADO (HTTP ' + foreignJwtCall.status + '); ' +
    'JWT pré-restore com mesmo segredo em PostgREST stateless = HTTP ' + sameSecretRest.status + '.'
  );

  // 2) Login real pós-restauração com as senhas originais (A, B, admin)
  const loginA = await login(st.emailA, st.passA);
  const loginB = await login(st.emailB, st.passB);
  const loginAdmin = await login(st.emailAdmin, st.passAdmin);
  check(loginA.ok && loginB.ok && loginAdmin.ok, 'Login real pós-restauração falhou para uma das contas sintéticas');
  const tokA = loginA.body.access_token;
  const tokB = loginB.body.access_token;
  const tokAdmin = loginAdmin.body.access_token;

  // 3) Integridade de dados, privilégios admin, isolamento A/B e biblioteca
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
  check(qs.ok && qs.body.length >= 3, 'Biblioteca restaurada deveria ter ao menos 3 questões, obteve ' + qs.body?.length);

  const stateA = await req('/rest/v1/estudo_student_states?user_id=eq.' + st.idA, 'GET', undefined, tokA);
  check(stateA.ok && stateA.body.length === 1 && stateA.body[0].revision === 3, 'Estado A deveria estar na rev 3 pós-restauração');
  assert.deepEqual(stateA.body[0].data.studyEvents.map((e) => e.id), ['ev-rev1', 'ev-rev2', 'ev-rev3']);

  const stateB = await req('/rest/v1/estudo_student_states?user_id=eq.' + st.idB, 'GET', undefined, tokB);
  check(stateB.ok && stateB.body.length === 1 && stateB.body[0].revision >= 1, 'Estado B deveria estar íntegro (rev >= 1) pós-restauração');
  check(stateB.body[0].data.studyEvents.some((e) => e.id === 'ev-b1'), 'Evento base de B ausente pós-restauração');

  // Isolamento estrito B -> A
  const crossRead = await req('/rest/v1/estudo_student_states?user_id=eq.' + st.idA, 'GET', undefined, tokB);
  check(crossRead.ok && crossRead.body.length === 0, 'Isolamento violado: B leu estado de A');
  const crossVers = await req('/rest/v1/rpc/get_estudo_state_versions', 'POST', { p_limit: 60 }, tokB);
  check(crossVers.ok && crossVers.body.length === 0, 'Isolamento violado: B leu histórico de A');
  const crossRestore = isPreS1
    ? await req('/rest/v1/rpc/restore_estudo_state_version', 'POST', {
      p_version_id: st.versionIdA,
      p_expected_revision: stateB.body[0].revision
    }, tokB)
    : await req('/rest/v1/rpc/restore_estudo_state_version_v2', 'POST', {
      p_version_id: st.versionIdA,
      p_expected_revision: stateB.body[0].revision,
      p_expected_recovery_generation: await getRecoveryGen(tokB)
    }, tokB);
  check(!crossRestore.ok, 'Isolamento violado: B restaurou snapshot de A (status=' + crossRestore.status + ', body=' + JSON.stringify(crossRestore.body) + ')');

  // A-22 compatibilidade da biblioteca (tanto pré-S1 quanto pós-S1)
  check((await req('/rest/v1/estudo_bank_questions?select=id&limit=1', 'GET', undefined, tokA)).ok, 'A-22 compatibilidade main quebrada pós-restore');
  check(!(await req('/rest/v1/estudo_bank_questions?select=id&limit=1', 'GET')).ok, 'A-22 anon leu biblioteca pós-restore');

  let restoredGen = null;
  if (isPreS1) {
    // Em modo pré-S1, estudo_recovery_state NÃO existe e o frontend faz fallback gracioso
    const recMissing = await req('/rest/v1/estudo_recovery_state?id=eq.1', 'GET', undefined, tokA);
    check(!recMissing.ok && recMissing.status === 404, 'Modo pré-S1 não deveria possuir estudo_recovery_state');
    const versA = await req('/rest/v1/rpc/get_estudo_state_versions', 'POST', { p_limit: 60 }, tokA);
    check(versA.ok && versA.body.length === 2, 'Histórico de versões A pré-S1 deveria ter 2 linhas');
    console.log('PASS [s2-postgrest/pre-s1]: Auth, isolamento A/B, admin, biblioteca e 2 snapshots íntegros no esquema pré-S1.');
  } else {
    // Modo pós-S1 + S2c + Enforcement: valida travas S1 + rotação G1->G2 + snapshot atômico + ACLs + bloqueio de RPCs legadas
    const snapA = await req('/rest/v1/rpc/get_estudo_state_snapshot', 'POST', {}, tokA);
    check(snapA.ok && snapA.body?.[0]?.has_state === true && snapA.body[0].revision === 3 && snapA.body[0].recovery_generation,
      'get_estudo_state_snapshot falhou pós-restore: ' + JSON.stringify(snapA.body));
    restoredGen = snapA.body[0].recovery_generation;
    check(Boolean(restoredGen) && restoredGen !== st.initialRecoveryGen,
      'Geração de recuperação não foi rotacionada na restauração! old=' + st.initialRecoveryGen + ' new=' + restoredGen);

    check(!(await req('/rest/v1/estudo_recovery_state?id=eq.1', 'GET')).ok, 'anon leu estudo_recovery_state pós-restore');
    check(!(await req('/rest/v1/estudo_recovery_state?id=eq.1', 'PATCH', { recovery_generation: randomUUID() }, tokA)).ok, 'authenticated alterou estudo_recovery_state');
    check(!(await req('/rest/v1/rpc/get_estudo_state_snapshot', 'POST', {})).ok, 'anon executou get_estudo_state_snapshot');
    check(!(await req('/rest/v1/rpc/save_estudo_state_v2', 'POST', { p_data: {}, p_expected_revision: 0, p_expected_recovery_generation: restoredGen })).ok, 'anon executou save_estudo_state_v2');
    check(!(await req('/rest/v1/rpc/resolve_estudo_sync_conflict_v3', 'POST', { p_choice: 'device', p_local_data: {}, p_final_data: null, p_expected_remote_revision: 0, p_local_revision: 0, p_expected_recovery_generation: restoredGen })).ok, 'anon executou resolve_estudo_sync_conflict_v3');
    check(!(await req('/rest/v1/rpc/restore_estudo_state_version_v2', 'POST', { p_version_id: randomUUID(), p_expected_revision: 0, p_expected_recovery_generation: restoredGen })).ok, 'anon executou restore_estudo_state_version_v2');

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

    // Dispositivo 2 avança servidor restaurado (G2) de rev 3 -> rev 4 -> rev 5 (colisão exata com Dispositivo 1 rev 5 de G1!)
    check((await req('/rest/v1/rpc/save_estudo_state_v2', 'POST', {
      p_data: makeState(['ev-rev1', 'ev-rev2', 'ev-rev3', 'ev-post-restore-dev2-rev4'], 410),
      p_expected_revision: 3,
      p_expected_recovery_generation: restoredGen
    }, tokA)).body?.[0]?.ok, 'Dispositivo 2 falhou ao avançar rev 3 -> 4 em G2');
    check((await req('/rest/v1/rpc/save_estudo_state_v2', 'POST', {
      p_data: makeState(['ev-rev1', 'ev-rev2', 'ev-rev3', 'ev-post-restore-dev2-rev4', 'ev-post-restore-dev2-rev5'], 510),
      p_expected_revision: 4,
      p_expected_recovery_generation: restoredGen
    }, tokA)).body?.[0]?.ok, 'Dispositivo 2 falhou ao avançar rev 4 -> 5 em G2');

    // Prova atômica de aba aberta: Dispositivo 1 (G1, rev 5) tenta gravar OU restaurar versão sobre servidor (G2, rev 5) -> REJEITADO!
    const openTabCollision = await req('/rest/v1/rpc/save_estudo_state_v2', 'POST', {
      p_data: makeState(['ev-rev1', 'ev-dev1-open-tab-overwrite-attempt'], 600),
      p_expected_revision: 5,
      p_expected_recovery_generation: st.initialRecoveryGen
    }, tokA);
    check(openTabCollision.ok && openTabCollision.body?.[0]?.ok === false && openTabCollision.body[0].stale === true &&
      openTabCollision.body[0].revision === 5 && openTabCollision.body[0].recovery_generation === restoredGen,
      'Aba aberta em G1 rev 5 deveria ser rejeitada atomicamente contra G2 rev 5: ' + JSON.stringify(openTabCollision.body));

    const openTabRestoreCollision = await req('/rest/v1/rpc/restore_estudo_state_version_v2', 'POST', {
      p_version_id: st.versionIdA,
      p_expected_revision: 5,
      p_expected_recovery_generation: st.initialRecoveryGen
    }, tokA);
    check(openTabRestoreCollision.ok && openTabRestoreCollision.body?.[0]?.ok === false && openTabRestoreCollision.body[0].stale === true &&
      openTabRestoreCollision.body[0].revision === 5 && openTabRestoreCollision.body[0].recovery_generation === restoredGen,
      'restore_estudo_state_version_v2 em G1 rev 5 deveria ser rejeitada atomicamente contra G2 rev 5: ' + JSON.stringify(openTabRestoreCollision.body));

    // Prova de enforcement pós-restore: aba antiga chamando RPCs legadas sem geração (mesma rev 5!) recebe HTTP 403 / SQLSTATE 42501
    for (const [legRpc, legArgs] of [
      ['save_estudo_state', { p_data: makeState(['ev-legacy-bypass'], 650), p_expected_revision: 5 }],
      ['resolve_estudo_sync_conflict_v2', { p_choice: 'device', p_local_data: makeState(['ev-legacy-bypass'], 650), p_final_data: null, p_expected_remote_revision: 5, p_local_revision: 5 }],
      ['restore_estudo_state_version', { p_version_id: st.versionIdA, p_expected_revision: 5 }]
    ]) {
      const legRes = await req('/rest/v1/rpc/' + legRpc, 'POST', legArgs, tokA);
      check(!legRes.ok && legRes.status === 403 && legRes.body?.code === '42501',
        'Enforcement S2c pós-restore falhou em ' + legRpc + ': status=' + legRes.status + ', code=' + legRes.body?.code);
    }

    const checkUnchanged = await req('/rest/v1/estudo_student_states?user_id=eq.' + st.idA, 'GET', undefined, tokA);
    assert.deepEqual(checkUnchanged.body[0].data.studyEvents.map((e) => e.id), [
      'ev-rev1', 'ev-rev2', 'ev-rev3', 'ev-post-restore-dev2-rev4', 'ev-post-restore-dev2-rev5'
    ]);

    console.log('PASS [s2-postgrest/post-s1-s2]: Auth, isolamento A/B, admin, S1, rotação G1->G2, snapshot atômico, enforcement 42501 nas 3 RPCs legadas e rejeição atômica (save_v2 + restore_v2) 100% íntegros.');
  }

  // 4) Playwright real em Chromium contra a Instância #2 restaurada
  const browser = await chromium.launch();
  try {
    if (isPreS1) {
      // Pré-S1: fallback gracioso sem estudo_recovery_state + defesa em profundidade via syncedDigest na mesma rev (rev 3 == rev 3)
      const ctx = await browser.newContext();
      const page = await ctx.newPage();
      await page.route('**/*', (route) => {
        const u = new URL(route.request().url());
        return ['127.0.0.1', 'localhost', 'cdn.jsdelivr.net'].includes(u.hostname) ? route.continue() : route.abort();
      });
      await page.goto(app);
      await page.locator('#authEmail').fill(st.emailA);
      await page.locator('#authPassword').fill(st.passA);
      await page.locator('#authSubmit').click();
      await page.locator('.app-shell').waitFor({ state: 'visible', timeout: 45000 });
      await page.locator('#syncStatus').filter({ hasText: 'Sincronizado' }).waitFor({ timeout: 30000 });

      const cleanCache = await page.evaluate((uid) => JSON.parse(localStorage.getItem('estudo_student_cache_v1:' + uid)), st.idA);
      check(cleanCache.revision === 3 && Boolean(cleanCache.syncedDigest) && !cleanCache.recoveryGeneration,
        'Cache pré-S1 deveria gravar syncedDigest e operar em fallback sem recoveryGeneration');

      // Simula cache limpo de outra linhagem na mesma rev 3 (syncedDigest divergente) -> abre conflito manual!
      const divergedRev3 = makeState(['ev-rev1', 'ev-pre-s1-dev1-diverged'], 320);
      const divergedDigest = syncCore.computeStudentSnapshotDigest(divergedRev3);
      await page.evaluate(({ uid, payload, digest }) => {
        localStorage.setItem('estudo_student_cache_v1:' + uid, JSON.stringify({
          __estudoCache: true,
          revision: 3,
          pending: false,
          syncedDigest: digest,
          data: payload
        }));
      }, { uid: st.idA, payload: divergedRev3, digest: divergedDigest });

      await page.reload();
      await page.locator('#syncConflictModal').waitFor({ state: 'visible', timeout: 45000 });
      await page.locator('#btnKeepLocalVersion').click();
      await page.locator('#syncConflictModal').waitFor({ state: 'hidden', timeout: 30000 });
      await page.locator('#syncStatus').filter({ hasText: 'Sincronizado' }).waitFor({ timeout: 30000 });

      const afterPreS1 = await req('/rest/v1/estudo_student_states?user_id=eq.' + st.idA, 'GET', undefined, tokA);
      check(afterPreS1.ok && afterPreS1.body[0].revision === 4, 'Pré-S1 deveria convergir para rev 4 via resolve_estudo_sync_conflict_v2');
      assert.deepEqual(afterPreS1.body[0].data.studyEvents.map((e) => e.id), ['ev-rev1', 'ev-pre-s1-dev1-diverged']);
      await ctx.close();
    } else {
      // --- Pós-S1+S2 Cenário A: colisão rev 5 == rev 5 (cache limpo G1 vs servidor restaurado+Dispositivo 2 em G2 rev 5) ---
      const ctxA = await browser.newContext();
      const pageA = await ctxA.newPage();
      await pageA.route('**/*', (route) => {
        const u = new URL(route.request().url());
        return ['127.0.0.1', 'localhost', 'cdn.jsdelivr.net'].includes(u.hostname) ? route.continue() : route.abort();
      });
      const dev1Rev5 = makeState(['ev-rev1', 'ev-rev2', 'ev-rev3', 'ev-post-backup-rev4', 'ev-post-backup-rev5'], 500);
      await pageA.addInitScript(({ uid, payload, gen, digest }) => {
        const key = 'estudo_student_cache_v1:' + uid;
        if (!localStorage.getItem(key)) {
          localStorage.setItem(key, JSON.stringify({
            __estudoCache: true,
            revision: 5,
            pending: false,
            recoveryGeneration: gen,
            syncedDigest: digest,
            data: payload
          }));
        }
      }, { uid: st.idA, payload: dev1Rev5, gen: st.initialRecoveryGen, digest: syncCore.computeStudentSnapshotDigest(dev1Rev5) });

      await pageA.goto(app);
      await pageA.locator('#authEmail').fill(st.emailA);
      await pageA.locator('#authPassword').fill(st.passA);
      await pageA.locator('#authSubmit').click();

      await pageA.locator('#syncConflictModal').waitFor({ state: 'visible', timeout: 45000 });
      const descA = await pageA.locator('#syncConflictDescription').textContent();
      check(/geração de recuperação|backup|restaura/i.test(descA || ''), 'Descrição de geração de recuperação ausente no modal: ' + descA);
      const cacheBeforeChoiceA = await pageA.evaluate((uid) => JSON.parse(localStorage.getItem('estudo_student_cache_v1:' + uid)), st.idA);
      assert.deepEqual(cacheBeforeChoiceA.data.studyEvents.map((e) => e.id), dev1Rev5.studyEvents.map((e) => e.id));

      // Escolhe manter versão local -> resolve via resolve_estudo_sync_conflict_v3 para rev 6 (G2) arquivando Dispositivo 2!
      await pageA.locator('#btnKeepLocalVersion').click();
      await pageA.locator('#syncConflictModal').waitFor({ state: 'hidden', timeout: 30000 });
      await pageA.locator('#syncStatus').filter({ hasText: 'Sincronizado' }).waitFor({ timeout: 30000 });

      const afterA = await req('/rest/v1/estudo_student_states?user_id=eq.' + st.idA, 'GET', undefined, tokA);
      check(afterA.ok && afterA.body[0].revision === 6, 'Servidor deveria convergir na rev 6 (G2), obteve ' + afterA.body?.[0]?.revision);
      assert.deepEqual(afterA.body[0].data.studyEvents.map((e) => e.id), dev1Rev5.studyEvents.map((e) => e.id));
      const cacheAfterA = await pageA.evaluate((uid) => JSON.parse(localStorage.getItem('estudo_student_cache_v1:' + uid)), st.idA);
      check(cacheAfterA.recoveryGeneration === restoredGen, 'Cache deveria adotar nova geração G2 após resolução');

      // --- Cenário B: colisão rev remota MAIOR (rev 6 G2 > rev 5 G1, cache limpo!) ---
      const dev1CleanOldGen = makeState(['ev-rev1', 'ev-dev1-clean-g1-rev5'], 490);
      await pageA.evaluate(({ uid, payload, gen, digest }) => {
        localStorage.setItem('estudo_student_cache_v1:' + uid, JSON.stringify({
          __estudoCache: true,
          revision: 5,
          pending: false,
          recoveryGeneration: gen,
          syncedDigest: digest,
          data: payload
        }));
      }, { uid: st.idA, payload: dev1CleanOldGen, gen: st.initialRecoveryGen, digest: syncCore.computeStudentSnapshotDigest(dev1CleanOldGen) });

      await pageA.reload();
      await pageA.locator('#syncConflictModal').waitFor({ state: 'visible', timeout: 45000 });
      const cacheBeforeChoiceB = await pageA.evaluate((uid) => JSON.parse(localStorage.getItem('estudo_student_cache_v1:' + uid)), st.idA);
      assert.deepEqual(cacheBeforeChoiceB.data.studyEvents.map((e) => e.id), ['ev-rev1', 'ev-dev1-clean-g1-rev5']);
      // Escolhe versão da nuvem -> mantém rev 6 (G2), arquivando ev-dev1-clean-g1-rev5 no histórico!
      await pageA.locator('#btnUseCloudVersion').click();
      await pageA.locator('#syncConflictModal').waitFor({ state: 'hidden', timeout: 30000 });
      await pageA.locator('#syncStatus').filter({ hasText: 'Sincronizado' }).waitFor({ timeout: 30000 });

      const versAfterB = await req('/rest/v1/rpc/get_estudo_state_versions', 'POST', { p_limit: 60 }, tokA);
      check(versAfterB.ok && versAfterB.body.length === 6, 'Histórico deveria preservar 3 pares (6 linhas), obteve ' + versAfterB.body?.length);

      // --- Cenário C: cache pendente offline na rev 6 (G1) reconectando contra rev 6 (G2) -> NÃO faz push cego! ---
      const dev1OfflineRev6G1 = makeState(['ev-rev1', 'ev-offline-g1-rev6'], 660);
      await pageA.evaluate(({ uid, payload, gen, digest }) => {
        localStorage.setItem('estudo_student_cache_v1:' + uid, JSON.stringify({
          __estudoCache: true,
          revision: 6,
          pending: true,
          recoveryGeneration: gen,
          syncedDigest: digest,
          data: payload
        }));
      }, { uid: st.idA, payload: dev1OfflineRev6G1, gen: st.initialRecoveryGen, digest: syncCore.computeStudentSnapshotDigest(dev1OfflineRev6G1) });

      let blockStateGet = true;
      const offlineStateHandler = (route) => {
        if (blockStateGet) return route.abort('internetdisconnected');
        return route.continue();
      };
      await pageA.route('**/rest/v1/estudo_student_states*', offlineStateHandler);
      await pageA.route('**/rest/v1/rpc/get_estudo_state_snapshot*', offlineStateHandler);

      await pageA.reload();
      await pageA.locator('.app-shell').waitFor({ state: 'visible', timeout: 45000 });
      await pageA.locator('#syncStatus').filter({ hasText: /Offline/i }).waitFor({ timeout: 30000 });

      blockStateGet = false;
      await pageA.evaluate(() => window.dispatchEvent(new Event('online')));
      await pageA.locator('#syncConflictModal').waitFor({ state: 'visible', timeout: 30000 });
      await pageA.locator('#btnKeepLocalVersion').click();
      await pageA.locator('#syncConflictModal').waitFor({ state: 'hidden', timeout: 30000 });
      await pageA.locator('#syncStatus').filter({ hasText: 'Sincronizado' }).waitFor({ timeout: 30000 });

      const afterC = await req('/rest/v1/estudo_student_states?user_id=eq.' + st.idA, 'GET', undefined, tokA);
      check(afterC.ok && afterC.body[0].revision === 7, 'Servidor deveria convergir na rev 7 (G2), obteve ' + afterC.body?.[0]?.revision);
      assert.deepEqual(afterC.body[0].data.studyEvents.map((e) => e.id), ['ev-rev1', 'ev-offline-g1-rev6']);

      await ctxA.close();
    }
  } finally {
    await browser.close();
  }

  const totalRecoveryMs = Date.now() - tRecoveryStart;
  console.log(
    'PASS [s2-playwright/' + schemaMode + ']: cenários pós-restauração validados sem perda silenciosa e com convergência confirmada. ' +
    'Tempo integral medido de recuperação descartável = ' +
    totalRecoveryMs + ' ms (' + (totalRecoveryMs / 1000).toFixed(1) + ' s; métrica sintética descartável, não SLA hospedado).'
  );
}

(async () => {
  if (mode === 'seed') await runSeed();
  else if (mode === 'concurrent-write') await runConcurrentWrite();
  else if (mode === 'advance') await runAdvance();
  else if (mode === 'verify') await runVerify();
  else throw new Error('Modo inválido: use seed | concurrent-write | advance | verify');
})().catch((err) => {
  console.error('FALHA [test-backup-restore-e2e]:', err && err.message ? err.message : err);
  process.exitCode = 1;
});
