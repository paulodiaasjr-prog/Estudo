// R-01: carregamento remoto concorrente não pode sobrescrever alterações locais.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const html=fs.readFileSync(require('node:path').join(__dirname,'../public/index.html'),'utf8');
const slice=(a,b)=>{const s=html.indexOf(a),e=html.indexOf(b,s);assert.ok(s>=0&&e>s);return html.slice(s,e);};
const deferred=()=>{let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b});return {promise,resolve,reject};};
// A fatia começa em "async function loadFromCloud(" (pré-correção) ou "function loadFromCloud(" (pós-correção).
const html0=html;
function load(){
  const a=html0.indexOf('    function loadFromCloud(')>=0?'    function loadFromCloud(':'    async function loadFromCloud(';
  return a;
}
function setup0(o){
  const requests=[],log={applies:[],conflicts:[],pushes:0,writes:0,retries:0};
  const cached=o&&o.cached||null;
  const c={HAS_SUPABASE_SYNC:true,activeUser:{id:'a'},authGeneration:1,restoreOperation:null,cloudLoadRetryTimer:null,
    cloudReady:true,cloudStale:false,cloudSyncFailed:false,hasPendingCloudSync:false,pendingSyncConflict:null,stateRevision:4,
    db:{updatedAt:100,studyEvents:[{id:'base'}]},clearTimeout:()=>{},setSyncPill:()=>{},
    readUserCache:()=>cached,
    applyLoadedDb:s=>{log.applies.push(s);c.db=JSON.parse(JSON.stringify(s))},
    rememberConfirmedMergeBase:()=>{},serializeStudentState:()=>c.db,buildLoadedStudentDb:()=>({}),hasStudentData:()=>true,
    registerSyncConflict:(...a)=>{log.conflicts.push(a);c.hasPendingCloudSync=true;c.cloudStale=true},
    writeLocalNow:()=>{log.writes++;return true},pushStudentState:async()=>{log.pushes++},
    refreshCurrentView:()=>{},scheduleCloudLoadRetry:()=>{log.retries++},showSyncConflictModal:()=>{},
    $:()=>({textContent:''}),console:{warn:()=>{}},
    supabaseClient:{from:()=>({select:()=>({eq:()=>({maybeSingle:()=>{const d=deferred();requests.push(d);return d.promise}})})})}};
  vm.createContext(c);
  vm.runInContext(slice(load(),'    // Grava apenas os dados pessoais.'),c);
  return {c,requests,log};
}
const edit=(c)=>{c.db.studyEvents.push({id:'edit-during-load'});c.db.updatedAt+=1;c.hasPendingCloudSync=true;};
const remoteRow=(rev)=>({data:{studyEvents:[{id:'remote'}]},revision:rev,updated_at:'2026-01-01'});
const tick=()=>new Promise(r=>setImmediate(r));

test('R-01: edição local durante consulta remota (mesma revisão) não é revertida e é enviada',async()=>{
  const t=setup0({cached:{__estudoCache:true,pending:false,revision:4,data:{studyEvents:[{id:'stale-cache'}]}}});
  const p=t.c.loadFromCloud();await tick();edit(t.c);
  t.requests[0].resolve({data:remoteRow(4)});await p;
  assert.deepEqual(t.c.db.studyEvents.map(e=>e.id),['base','edit-during-load']);
  assert.equal(t.log.applies.length,0);assert.equal(t.log.pushes,1);assert.equal(t.c.hasPendingCloudSync,true);
});
test('R-01: edição local durante consulta remota (revisão divergente) vira conflito com o estado em memória',async()=>{
  const t=setup0({cached:{__estudoCache:true,pending:false,revision:4,data:{studyEvents:[{id:'stale-cache'}]}}});
  const p=t.c.loadFromCloud();await tick();edit(t.c);
  t.requests[0].resolve({data:remoteRow(9)});await p;
  assert.deepEqual(t.c.db.studyEvents.map(e=>e.id),['base','edit-during-load']);
  assert.equal(t.log.applies.length,0);assert.equal(t.log.conflicts.length,1);
  assert.equal(t.log.conflicts[0][1],9);assert.equal(t.log.pushes,0);
});
test('R-01: falha de rede com edição local durante a consulta não reverte para o cache antigo',async()=>{
  const t=setup0({cached:{__estudoCache:true,pending:false,revision:4,data:{studyEvents:[{id:'stale-cache'}]}}});
  const p=t.c.loadFromCloud();await tick();edit(t.c);
  t.requests[0].reject(new Error('network'));assert.equal(await p,false);
  assert.deepEqual(t.c.db.studyEvents.map(e=>e.id),['base','edit-during-load']);
  assert.equal(t.log.applies.length,0);assert.equal(t.c.hasPendingCloudSync,true);
  assert.ok(t.log.writes>=1);assert.equal(t.log.retries,1);
});
test('R-01: chamadas concorrentes para a mesma conta compartilham uma única consulta',async()=>{
  const t=setup0();
  const p1=t.c.loadFromCloud(),p2=t.c.loadFromCloud();await tick();
  assert.equal(t.requests.length,1);
  t.requests[0].resolve({data:remoteRow(4)});await Promise.all([p1,p2]);
  const p3=t.c.loadFromCloud();await tick();assert.equal(t.requests.length,2);
  t.requests[1].resolve({data:remoteRow(4)});await p3;
});
test('R-01: troca de conta durante a consulta não aplica dados à nova conta',async()=>{
  const t=setup0();
  const p=t.c.loadFromCloud();await tick();t.c.activeUser={id:'b'};
  t.requests[0].resolve({data:remoteRow(4)});assert.equal(await p,false);
  assert.equal(t.log.applies.length,0);
});
test('R-01 (regressão): sem edição local o remoto continua sendo aplicado',async()=>{
  const t=setup0();
  const p=t.c.loadFromCloud();await tick();
  t.requests[0].resolve({data:remoteRow(7)});assert.equal(await p,true);
  assert.equal(t.log.applies.length,1);assert.equal(t.c.stateRevision,7);assert.equal(t.c.hasPendingCloudSync,false);
});
