const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const html=fs.readFileSync(require('node:path').join(__dirname,'../public/index.html'),'utf8');
function extract(start,end){
  const a=html.indexOf(start), b=html.indexOf(end,a);
  assert.ok(a>=0 && b>a);
  return html.slice(a,b);
}
const ctx=()=>{
  const scope={activeUser:{id:'a'},confirmedMergeBase:null,syncCore:require('../public/sync-core'),SRS_PRESETS:{default:[]}};
  vm.createContext(scope);
  vm.runInContext(extract('    function rememberConfirmedMergeBase(', '    function showSyncConflictModal('),scope);
  return scope;
};
test('confirmed base is detached from mutable payload and matched to account and revision',()=>{
  const c=ctx(), state={studyEvents:[{id:'a',title:'before'}]};
  c.rememberConfirmedMergeBase(state,4);
  state.studyEvents[0].title='after';
  assert.equal(c.mergeBaseForRevision(4).studyEvents[0].title,'before');
  assert.equal(c.mergeBaseForRevision(5),null);
  c.activeUser={id:'b'};
  assert.equal(c.mergeBaseForRevision(4),null);
});
test('without common revision the application merge path fails closed',()=>{
  const c=ctx();
  c.rememberConfirmedMergeBase({schemaVersion:1},4);
  c.pendingSyncConflict={localRevision:3};
  assert.equal(c.mergeIndependentStudentVersions({},{}).ok,false);
  assert.match(c.mergeIndependentStudentVersions({},{}).conflicts[0],/base comum/);
});
test('already hydrated same account does not reinitialize offline or conflicted flags on Auth refresh',async()=>{
  for (const cloudStale of [true,false]){
    const conflict=cloudStale?{remoteRevision:9}:null;
    const c={activeUser:{id:'a'},hydratedUserId:'a',authMode:'login',authGeneration:3,
      stateRevision:7,cloudReady:false,cloudStale,hasPendingCloudSync:true,pendingSyncConflict:conflict,
      saveInFlightPromise:null};
    vm.createContext(c);
    vm.runInContext(extract('    async function processAuthSession(', '    async function submitAuthForm('),c);
    assert.equal(await c.processAuthSession({user:{id:'a',email:'synthetic'}},'TOKEN_REFRESHED',3),true);
    assert.equal(c.stateRevision,7); assert.equal(c.cloudStale,cloudStale);
    assert.equal(c.hasPendingCloudSync,true); assert.equal(c.pendingSyncConflict,conflict);
  }
});
test('token refresh for hydrated account cannot invalidate in-flight comparison generation',async()=>{
  const c={activeUser:{id:'a'},hydratedUserId:'a',authMode:'login',authGeneration:7,
    authPendingCount:0,authQueue:Promise.resolve(),processAuthSession:()=>{throw Error('unexpected hydration')}};
  vm.createContext(c);
  vm.runInContext(extract('    function handleAuthSession(', '    async function processAuthSession('),c);
  assert.equal(await c.handleAuthSession({user:{id:'a'}},'TOKEN_REFRESHED'),true);
  assert.equal(c.authGeneration,7); assert.equal(c.authPendingCount,0);
});
test('timer does not mutate conflicted session or trigger a competing cloud load',()=>{
  let time=1000,tick,checkpoints=0,finishes=0;
  const c={db:{activeExam:{id:'s',mode:'prova',timerType:'down',countdownSec:60,elapsedSec:40,currentIndex:0,timePerQ:{0:40}},updatedAt:0},
    timerPaused:false,restoreOperation:null,cloudStale:true,pendingSyncConflict:{},cloudReady:false,HAS_SUPABASE_SYNC:true,
    Date:{now:()=>time},stopTimer:()=>{},setInterval:fn=>{tick=fn;return 1},updateTimerDisplay:()=>{},
    timerInterval:null,lastTickTs:0,tickPersistCounter:0,timerCloudPersistCounter:0,hasPendingCloudSync:false,
    writeLocalNow:()=>checkpoints++,finishExam:()=>finishes++,showToast:()=>{},
    loadFromCloud:()=>{throw Error('timer must not load remote')}};
  vm.createContext(c);
  vm.runInContext(extract('    function startTimer(', '    function stopTimer('),c);
  c.startTimer(); time+=40000;tick();
  assert.equal(c.db.activeExam.elapsedSec,40); assert.equal(checkpoints,0); assert.equal(finishes,0);
  c.cloudStale=false; c.pendingSyncConflict=null;
  time+=1000;tick(); assert.equal(c.db.activeExam.elapsedSec,41);
  c.db.activeExam.mode='estudo'; time+=30000;tick();
  assert.equal(checkpoints,1);assert.equal(c.hasPendingCloudSync,true);
});
