const { chromium } = require('@playwright/test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const syncCore = require('../../public/sync-core.js');

const api = 'http://127.0.0.1:54321';
const app = 'http://127.0.0.1:4173';
const mail = 'http://127.0.0.1:54324';
const anon = process.env.QA_ANON_KEY;
const admin = process.env.QA_SERVICE_KEY;
const emailA = process.env.ESTUDO_E2E_EMAIL;
const passA = process.env.ESTUDO_E2E_PASSWORD;
const emailB = 'recovery-' + randomUUID() + '@example.test';
const passB = 'QaB!' + randomUUID();
const newPass = 'QaC!' + randomUUID();
const state = () => ({schemaVersion:1,history:[],activeExam:null,activeExams:[],theme:'dark',uiThemeVersion:2,updatedAt:1,srs:{},srsConfig:{preset:'default',batchLimit:15,includeUncertain:true},studyEvents:[],bankStudy:{favorites:{},review:{},consulted:{},errorArchive:{}}});
function check(ok, name) { if (!ok) throw new Error(name); }
async function req(path, method='GET', data, token=anon, key=anon) {
  const response = await fetch(api+path,{method,headers:{apikey:key,Authorization:'Bearer '+token,'Content-Type':'application/json',Prefer:'return=representation'},body:data===undefined?undefined:JSON.stringify(data)});
  let body;
  try { body=await response.json(); } catch { body=null; }
  return {ok:response.ok,status:response.status,body};
}
async function register(email,password) {
  const v = await req('/auth/v1/admin/users','POST',{email,password,email_confirm:true},admin,admin);
  check(v.ok,'criação da identidade QA falhou');
  return v.body.id;
}
async function login(email,password) {
  return req('/auth/v1/token?grant_type=password','POST',{email,password});
}
async function save(token,data,revision) {
  return req('/rest/v1/rpc/save_estudo_state','POST',{p_data:data,p_expected_revision:revision},token);
}
async function main(){
  check(anon && admin && emailA.endsWith('@example.test') && passA,'configuração QA inválida');
  const a=await register(emailA,passA), b=await register(emailB,passB);
  const ar=await login(emailA,passA), br=await login(emailB,passB);
  check(ar.ok&&br.ok,'login Auth nativo');
  const at=ar.body.access_token, bt=br.body.access_token;
  const weakSignup=await req('/auth/v1/signup','POST',{email:'weak-'+randomUUID()+'@example.test',password:'Weak1234'});
  check(!weakSignup.ok,'cadastro com senha de 8 caracteres aceito');
  const weakChange=await req('/auth/v1/user','PUT',{password:'Weak1234'},bt);
  check(!weakChange.ok,'alteração para senha de 8 caracteres aceita');
  check((await login(emailB,passB)).ok,'tentativa rejeitada alterou senha original');
  console.log('PASS política nativa: senhas com 8 caracteres recusadas no cadastro e na alteração.');
  check((await save(at,state(),0)).body?.[0]?.ok,'salvamento A');
  check((await save(bt,state(),0)).body?.[0]?.ok,'salvamento B');
  const direct=await req('/rest/v1/estudo_student_states?user_id=eq.'+a,'PATCH',{data:{tamper:true}},at);
  check(!direct.ok,'PATCH direto permitido');
  check(!(await req('/rest/v1/estudo_student_states','POST',{user_id:a,data:{}},at)).ok,'INSERT direto permitido');
  check((await save(at,state(),0)).body?.[0]?.stale,'revisão antiga aceita');
  const tooBig=await save(at,{oversize:'x'.repeat(8388608)},1);
  check(!tooBig.ok && tooBig.body?.code==='22023','payload excessivo aceito ou sem SQLSTATE 22023');
  // Experimento R-13 no PostgreSQL real: JSON compacto <= 8 MiB que ultrapassa 8 MiB em jsonb::text
  const gapMap={};
  for(let i=0;i<620000;i++) gapMap['k'+i]=1;
  const compactBytes=syncCore.measureJsonBytes(gapMap);
  const jsonbBytes=syncCore.measurePostgresJsonbTextBytes(gapMap);
  check(compactBytes<=8388608 && jsonbBytes>8388608,'fixture experimental R-13 fora da faixa compacto<=8MiB e jsonb>8MiB');
  const jsonbGap=await save(at,gapMap,1);
  check(!jsonbGap.ok && jsonbGap.status===400 && jsonbGap.body?.code==='22023',
    'PostgreSQL deveria rejeitar jsonb::text > 8 MiB com HTTP 400 / SQLSTATE 22023 (status='+jsonbGap.status+', code='+jsonbGap.body?.code+')');
  console.log('PASS experimento R-13 (PostgreSQL real): compacto='+compactBytes+'B <= 8MiB, jsonb::text='+jsonbBytes+'B > 8MiB -> rejeitado HTTP '+jsonbGap.status+' SQLSTATE '+jsonbGap.body.code);
  const resolved=await req('/rest/v1/rpc/resolve_estudo_sync_conflict_v2','POST',{p_choice:'device',p_local_data:state(),p_final_data:null,p_expected_remote_revision:1,p_local_revision:1},at);
  check(resolved.body?.[0]?.ok,'conflito nativo A');
  const own=await req('/rest/v1/rpc/get_estudo_state_versions','POST',{p_limit:60},at);
  check(own.ok && own.body.length===2 && own.body[0].conflict_id===own.body[1].conflict_id && own.body[0].source==='cloud' && own.body[1].source==='device','snapshots nativos A (A-16 ordenação cloud->device e par íntegro)');
  const foreign=await req('/rest/v1/estudo_student_states?user_id=eq.'+a,'GET',undefined,bt);
  check(foreign.ok && foreign.body.length===0,'leitura cruzada permitida');
  const foreignHistory=await req('/rest/v1/rpc/get_estudo_state_versions','POST',{p_limit:60},bt);
  check(foreignHistory.ok&&foreignHistory.body.length===0,'histórico cruzado permitido');
  const restore=await req('/rest/v1/rpc/restore_estudo_state_version','POST',{p_version_id:own.body[0].id,p_expected_revision:1},bt);
  check(!restore.ok,'restauração cruzada permitida');
  check(!(await req('/rest/v1/estudo_student_state_versions','GET',undefined,at)).ok,'acesso direto a snapshots');
  // A-09 (S1-B1): nenhuma das 8 RPCs pode ser executada por anon via PostgREST
  for (const [rpcName, payload] of [
    ['is_estudo_admin', {}],
    ['get_estudo_questions', {p_limit:10,p_offset:0}],
    ['get_estudo_state_versions', {p_limit:60}],
    ['save_estudo_state', {p_data:{},p_expected_revision:0}],
    ['publish_estudo_questions', {p_questions:[]}],
    ['resolve_estudo_sync_conflict', {p_choice:'device',p_local_data:{},p_expected_remote_revision:0,p_local_revision:0}],
    ['resolve_estudo_sync_conflict_v2', {p_choice:'device',p_local_data:{},p_final_data:null,p_expected_remote_revision:0,p_local_revision:0}],
    ['restore_estudo_state_version', {p_version_id:randomUUID(),p_expected_revision:0}]
  ]) {
    const r=await req('/rest/v1/rpc/'+rpcName,'POST',payload);
    check(!r.ok, 'A-09 falhou: anon executou RPC '+rpcName+' (status='+r.status+')');
  }
  // A-09 (S1-B2): RPC legada v1 revogada para authenticated enquanto v2 permanece ativa
  const legacyV1=await req('/rest/v1/rpc/resolve_estudo_sync_conflict','POST',{p_choice:'device',p_local_data:state(),p_expected_remote_revision:2,p_local_revision:2},at);
  check(!legacyV1.ok, 'A-09 (S1-B2) falhou: RPC legada v1 ainda executável por authenticated (status='+legacyV1.status+')');
  check(!(await req('/rest/v1/rpc/publish_estudo_questions','POST',{p_questions:[]},bt)).ok,'publicação não-admin permitida');
  // A-22: SELECT direto em estudo_bank_questions preservado para authenticated (compatibilidade com main) e bloqueado para anon
  const bankAuth=await req('/rest/v1/estudo_bank_questions?select=id&limit=1','GET',undefined,at);
  check(bankAuth.ok && Array.isArray(bankAuth.body),'A-22 falhou: SELECT autenticado em estudo_bank_questions foi quebrado');
  const bankAnon=await req('/rest/v1/estudo_bank_questions?select=id&limit=1','GET');
  check(!bankAnon.ok,'A-22 falhou: anon leu estudo_bank_questions');
  const aFinal=await req('/rest/v1/estudo_student_states?user_id=eq.'+a,'GET',undefined,at);
  check(aFinal.body[0].revision===2,'revisão A inesperada');
  console.log('PASS PostgREST e Auth reais: duas identidades, isolamento, RPC, revisão, payload, histórico, A-09 (8 RPCs + v1), A-16 (pares) e A-22 (compatibilidade main).');
  const browser=await chromium.launch();
  try {
    const p=await browser.newPage();
    await p.route('**/*', route=>{
      const u=new URL(route.request().url());
      return ['127.0.0.1','localhost','cdn.jsdelivr.net'].includes(u.hostname)?route.continue():route.abort();
    });
    await p.goto(app);
    check(await p.locator('#authPassword').getAttribute('minlength')===null,'login impõe nova política a senha existente');
    await p.locator('#authModeToggle').click();
    check(await p.locator('#authPassword').getAttribute('minlength')==='12','cadastro não indica mínimo novo');
    await p.locator('#authModeToggle').click();
    check(await p.locator('#authPassword').getAttribute('minlength')===null,'login não restaurou regra');
    await p.locator('#authEmail').fill(emailB);
    const recovery=p.waitForResponse(r=>r.url().startsWith(api+'/auth/v1/recover'));
    await p.locator('#authForgot').click();
    check((await recovery).ok(),'solicitação de recuperação falhou');
    let message;
    for(let i=0;i<30&&!message;i++){
      const list=await (await fetch(mail+'/api/v1/messages')).json();
      message=list.messages?.find(m=>m.To?.some(x=>x.Address===emailB));
      if(!message) await new Promise(r=>setTimeout(r,1000));
    }
    check(message,'e-mail de recuperação não chegou ao Mailpit');
    const msg=await (await fetch(mail+'/api/v1/message/'+message.ID)).json();
    const html=msg.HTML||msg.Text||'';
    const link=html.match(/https?:\/\/(?:127\.0\.0\.1|localhost):54321\/auth\/v1\/verify\?[^"'\s<>]+/)?.[0]?.replaceAll('&amp;','&');
    check(link,'link local de recuperação ausente');
    await p.goto(link);
    await p.locator('#authTitle').filter({hasText:'Definir nova senha'}).waitFor({timeout:30000});
    check(await p.locator('#authPassword').getAttribute('minlength')==='12','recuperação não indica mínimo novo');
    await p.locator('#authPassword').fill(newPass);
    const updated=p.waitForResponse(r=>r.url()===api+'/auth/v1/user'&&r.request().method()==='PUT');
    await p.locator('#authSubmit').click();
    check((await updated).ok(),'atualização da senha falhou');
    check(!(await login(emailB,passB)).ok,'senha anterior ainda aceita');
    const fresh=await browser.newPage();
    await fresh.route('**/*', route=>['127.0.0.1','cdn.jsdelivr.net'].includes(new URL(route.request().url()).hostname)?route.continue():route.abort());
    await fresh.goto(app);
    await fresh.locator('#authEmail').fill(emailB);
    await fresh.locator('#authPassword').fill(newPass);
    await fresh.locator('#authSubmit').click();
    await fresh.locator('.app-shell').waitFor({state:'visible',timeout:45000});
    await fresh.locator('#syncStatus').filter({hasText:'Sincronizado'}).waitFor();
    const data=await fresh.evaluate(()=>Object.keys(localStorage).filter(k=>k.startsWith('estudo_student_cache_v1:')).map(k=>[k,JSON.parse(localStorage[k]).revision]));
    check(data.length===1&&data[0][0].endsWith(b)&&data[0][1]===1,'identidade/progresso após recuperação');
    console.log('PASS recuperação: e-mail capturado, nova senha, senha antiga recusada e progresso preservado.');
    // P9: conta exclusiva C na stack descartável, nunca projeto ou estudante real.
    const emailC='p9-'+randomUUID()+'@example.test', passC='QaP9!'+randomUUID();
    const c=await register(emailC,passC), cr=await login(emailC,passC);
    check(cr.ok,'login identidade P9 descartável');const ct=cr.body.access_token;
    const question={enunciado:'Questão exclusiva QA P9',banca:'FGV',topico:'Tema sintético',dificuldade:'Difícil',gabarito:'A',alternativas:{A:'Correta',B:'Errada',C:'C',D:'D',E:'E'},comentario:'Explicação QA',pegadinha_fgv:'Atenção'};
    const seeded=state();seeded.activeExam={id:'p9-'+randomUUID(),title:'Sessão QA P9',mode:'prova',timerType:'up',countdownSec:3600,hideDifficulty:true,questions:[question,{...question,enunciado:'Segunda QA P9'}],currentIndex:0,answers:{},confirmed:{},eliminated:{},flagged:{},certainty:{},notes:{},errorCauses:{},timePerQ:{},elapsedSec:0,startedAt:new Date().toISOString(),finishedAt:null};
    check((await save(ct,seeded,0)).body?.[0]?.ok,'seed sessão P9 por RPC');
    const cp=await browser.newPage();
    await cp.route('**/*', route=>['127.0.0.1','cdn.jsdelivr.net'].includes(new URL(route.request().url()).hostname)?route.continue():route.abort());
    await cp.goto(app);
    await cp.locator('#authEmail').fill(emailC);await cp.locator('#authPassword').fill(passC);await cp.locator('#authSubmit').click();
    await cp.locator('.app-shell').waitFor({state:'visible',timeout:45000});
    await cp.locator('#syncStatus').filter({hasText:'Sincronizado'}).waitFor({timeout:45000});
    await cp.locator('#btnResumeExam').click();
    await cp.locator('#btnSwitchExamMode').click();await cp.locator('#btnConfirmOk').click();
    await cp.locator('[data-alt="A"]').click();await cp.locator('#btnConfirmStudy').click();
    await cp.locator('#studyPersonalNote').fill('Nota exclusiva QA P9');
    await cp.locator('#btnSwitchExamMode').click();await cp.locator('#btnConfirmOk').click();
    check(await cp.locator('#studyLivePerformance').isHidden(),'P9 desempenho exposto em prova');
    check(await cp.locator('[data-alt="A"]').isDisabled(),'P9 resposta confirmada desbloqueada');
    const readC=()=>req('/rest/v1/estudo_student_states?user_id=eq.'+c,'GET',undefined,ct);
    let savedC;
    for(let i=0;i<60;i++){
      const result=await readC();const data=result.body?.[0]?.data?.activeExam;
      if(result.ok && data?.mode==='prova' && data.modeTransitions?.length===2 && data.notes?.[0]==='Nota exclusiva QA P9'){savedC=result.body[0];break;}
      await new Promise(r=>setTimeout(r,500));
    }
    check(savedC && savedC.data.activeExam.confirmed[0]===true && savedC.data.activeExam.answers[0]==='A','P9 histórico ou resposta não persistido na RPC');
    const foreignC=await req('/rest/v1/estudo_student_states?user_id=eq.'+c,'GET',undefined,bt);
    check(foreignC.ok&&foreignC.body.length===0,'P9 acesso cruzado');
    // Segundo contexto limpo (sem cache compartilhado) deve hidratar a sessão do servidor real.
    const cp2=await browser.newPage();
    await cp2.route('**/*', route=>['127.0.0.1','cdn.jsdelivr.net'].includes(new URL(route.request().url()).hostname)?route.continue():route.abort());
    await cp.close();await cp2.goto(app);
    await cp2.locator('#authEmail').fill(emailC);await cp2.locator('#authPassword').fill(passC);await cp2.locator('#authSubmit').click();
    await cp2.locator('.app-shell').waitFor({state:'visible',timeout:45000});
    await cp2.locator('#syncStatus').filter({hasText:'Sincronizado'}).waitFor({timeout:45000});
    await cp2.locator('#btnResumeExam').click();
    check((await cp2.locator('#examModeLabel').innerText()).includes('Sessão mista · Modo Prova'),'P9 histórico ausente após hidratação real');
    check(await cp2.locator('[data-alt="A"]').isDisabled(),'P9 resposta exposta após hidratação');
    await cp2.close();
    // Preservação ponta a ponta também no histórico de recuperação de versões.
    const initial=(await readC()).body?.[0];
    check(initial?.data?.activeExam?.questions[0]?.banca==='FGV','P7 banca não persistida na sessão mista');
    const altered=JSON.parse(JSON.stringify(initial.data)); altered.activeExam.notes[0]='Nota posterior QA';
    const conflict=await req('/rest/v1/rpc/resolve_estudo_sync_conflict_v2','POST',{p_choice:'device',p_local_data:altered,p_final_data:null,p_expected_remote_revision:initial.revision,p_local_revision:initial.revision},ct);
    check(conflict.body?.[0]?.ok,'P9 conflito para snapshot');
    const versions=await req('/rest/v1/rpc/get_estudo_state_versions','POST',{p_limit:60},ct);
    check(versions.ok&&versions.body.length>=2,'P9 snapshots ausentes');
    const prior=versions.body.find(v=>v.source==='cloud');
    check(prior?.id,'P9 snapshot cloud ausente');
    const rr=await req('/rest/v1/rpc/restore_estudo_state_version','POST',{p_version_id:prior.id,p_expected_revision:conflict.body[0].revision},ct);
    check(rr.ok&&rr.body?.[0]?.ok,'P9 restauração de versão falhou');
    const reverted=(await readC()).body?.[0]?.data?.activeExam;
    check(JSON.stringify(reverted?.modeTransitions)===JSON.stringify(initial.data.activeExam.modeTransitions)
      && reverted?.questions[0]?.banca==='FGV' && reverted?.notes[0]==='Nota exclusiva QA P9' && reverted?.confirmed[0]===true,
      'P9 restauração não preservou metadados/resposta');
    console.log('PASS integração P7/P9: snapshot RPC e restauração preservam banca, trilha, resposta, nota.');
    console.log('PASS P9 Auth/RPC reais descartáveis: troca de modo, registro integral, resposta bloqueada, isolamento e segundo contexto limpo.');

  } finally { await browser.close(); }
}
main().catch(e=>{console.error('Falha QA nativa:',e.message.split('\n')[0].replace(/https?:\/\/\S+/g,'[URL omitida]'));process.exitCode=1;});
