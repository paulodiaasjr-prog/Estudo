const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const html=fs.readFileSync(require('node:path').join(__dirname,'../public/index.html'),'utf8');
const slice=(a,b)=>{
  const start=html.indexOf(a),end=html.indexOf(b,start);
  assert.ok(start>=0&&end>start);return html.slice(start,end);
};
const deferred=()=>{let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b});return {promise,resolve,reject};};
const state=()=>({schemaVersion:1,updatedAt:10,studyEvents:[{id:'original'}]});
function setup(){
  const elements={},cache=new Map(),toasts=[],requests=[],applies=[];
  let confirm, quota=false, auto=0;
  const c={activeUser:{id:'a'},authGeneration:1,cloudReady:true,cloudStale:false,hasPendingCloudSync:false,saveInFlight:false,saveInFlightPromise:null,
    pendingSyncConflict:null,restoreOperation:null,versionHistoryRequest:0,stateRevision:4,navigator:{onLine:true},db:state(),userStorageKey:'cache-a',
    currentView:'home',quotaWarned:false,localDebounceTimer:null,cloudSyncFailed:false,clearTimeout:()=>{},
    $:id=>elements[id]||(elements[id]={innerHTML:'',textContent:''}),
    localStorage:{setItem:(key,value)=>{if(quota)throw Error('quota');cache.set(key,value)}},
    supabaseClient:{rpc:(name,args)=>{const d=deferred();requests.push({name,args,...d});return d.promise;}},
    showToast:msg=>toasts.push(msg),setSyncPill:()=>{},showConfirmModal:()=>{confirm=deferred();return confirm.promise},
    serializeStudentState:()=>c.db,applyLoadedDb:s=>{applies.push(s);c.db=s},rememberConfirmedMergeBase:()=>{},
    refreshCurrentView:()=>{},showSyncConflictModal:()=>{},attemptAutomaticSyncMerge:()=>{auto++},
    summarizeStudentVersion:s=>JSON.stringify(s),escapeHtml:s=>String(s),console:{warn:()=>{}}
  };
  vm.createContext(c);
  vm.runInContext(slice('    function writeLocalNow(', '    async function loadDb(')+
    slice('    function registerSyncConflict(', '    async function retryPendingSyncConflict(')+
    slice('    async function loadVersionHistory(', '    async function loadFromCloud('),c);
  return {c,requests,cache,toasts,applies,elements,confirm:()=>confirm.resolve(true),quota:()=>{quota=true},auto:()=>auto};
}
const next=()=>new Promise(r=>setImmediate(r));
const execute=async t=>{const p=t.c.restoreStudentVersion('v');t.confirm();await next();return {p};};
const ack=({revision=5,data=state(),stale=false}={})=>({data:[{ok:!stale,stale,revision,state_data:data}]});
test('local edit during confirmation cancels restore without RPC',async()=>{
  const t=setup(),p=t.c.restoreStudentVersion('v');
  t.c.db.studyEvents.push({id:'new'});t.c.hasPendingCloudSync=true;t.confirm();await p;
  assert.equal(t.requests.length,0);assert.equal(t.c.db.studyEvents.length,2);assert.equal(t.c.restoreOperation,null);
});
test('confirmed remote save during confirmation invalidates old revision',async()=>{
  const t=setup(),p=t.c.restoreStudentVersion('v');t.c.stateRevision=5;t.confirm();await p;
  assert.equal(t.requests.length,0);
});
test('identity switch before confirmation cannot target second account',async()=>{
  const t=setup(),p=t.c.restoreStudentVersion('v');t.c.activeUser={id:'b'};t.c.authGeneration++;t.c.restoreOperation=null;t.confirm();await p;
  assert.equal(t.requests.length,0);assert.equal(t.applies.length,0);
});
test('save in flight during confirmation blocks restore even without pending flag',async()=>{
  const t=setup(),p=t.c.restoreStudentVersion('v');t.c.saveInFlight=true;t.confirm();await p;
  assert.equal(t.requests.length,0);
});
test('quota failure stops RPC; duplicate attempt cannot replace active confirmation',async()=>{
  const t=setup(),p=t.c.restoreStudentVersion('v');
  await t.c.restoreStudentVersion('other');t.quota();t.confirm();await p;
  assert.equal(t.requests.length,0);assert.equal(t.c.restoreOperation,null);
});
test('verified successful restore commits expected revision and clears durable intent',async()=>{
  const t=setup(),{p}=await execute(t);
  assert.equal(t.requests.length,1);assert.equal(t.requests[0].args.p_expected_revision,4);
  const before=JSON.parse(t.cache.get('cache-a'));assert.equal(before.restorePending,true);assert.equal(before.pending,true);
  t.requests[0].resolve(ack({data:{...state(),studyEvents:[]}}));await p;
  const after=JSON.parse(t.cache.get('cache-a'));
  assert.equal(after.revision,5);assert.equal(after.pending,false);assert.equal(after.restorePending,undefined);
  assert.equal(t.c.db.studyEvents.length,0);assert.equal(t.applies.length,1);
});
test('edit during RPC is preserved in manual conflict, not overwritten by successful restore',async()=>{
  const t=setup(),{p}=await execute(t);
  t.c.db.studyEvents.push({id:'during'});t.c.hasPendingCloudSync=true;t.c.writeLocalNow();
  t.requests[0].resolve(ack({data:{...state(),studyEvents:[]}}));await p;
  assert.equal(t.applies.length,0);assert.equal(t.c.db.studyEvents.length,2);
  assert.equal(t.c.pendingSyncConflict.remoteRevision,5);assert.equal(t.c.pendingSyncConflict.manualOnly,true);
  assert.equal(t.c.pendingSyncConflict.canResolve,true);assert.equal(t.auto(),0);
  const cached=JSON.parse(t.cache.get('cache-a'));assert.equal(cached.syncConflict.manualOnly,true);assert.equal(cached.pending,true);assert.equal(cached.restorePending,undefined);
});
test('lost RPC response keeps local progress and requires fresh remote read',async()=>{
  const t=setup(),{p}=await execute(t);
  t.requests[0].reject(Error('network'));await p;
  assert.equal(t.applies.length,0);assert.equal(t.c.pendingSyncConflict.manualOnly,true);
  assert.equal(t.c.pendingSyncConflict.canResolve,false);assert.equal(t.c.cloudReady,false);
  assert.equal(JSON.parse(t.cache.get('cache-a')).syncConflict.manualOnly,true);
});
test('server stale response does not automatically resolve requested restore',async()=>{
  const t=setup(),{p}=await execute(t);
  t.requests[0].resolve(ack({revision:6,stale:true}));await p;
  assert.equal(t.auto(),0);assert.equal(t.applies.length,0);assert.equal(t.c.pendingSyncConflict.manualOnly,true);
});
test('late restore response after account switch cannot mutate new account',async()=>{
  const t=setup(),{p}=await execute(t);
  t.c.activeUser={id:'b'};t.c.authGeneration++;t.c.restoreOperation=null;t.c.db={id:'b'};
  t.requests[0].resolve(ack());await p;
  assert.equal(t.applies.length,0);assert.equal(t.c.db.id,'b');assert.equal(t.c.pendingSyncConflict,null);
});
test('history responses cannot render data after identity switch or out of order',async()=>{
  const t=setup(),a=t.c.loadVersionHistory();
  t.c.activeUser={id:'b'};t.c.authGeneration++;
  const b=t.c.loadVersionHistory();
  t.requests[1].resolve({data:[{id:'b',source:'cloud',data:{id:'b'}}]});await b;
  const rendered=t.elements.savedVersionList.innerHTML;
  t.requests[0].resolve({data:[{id:'a',source:'cloud',data:{id:'a'}}]});await a;
  assert.equal(t.elements.savedVersionList.innerHTML,rendered);
  const first=t.c.loadVersionHistory(),second=t.c.loadVersionHistory();
  t.requests[3].resolve({data:[{id:'newer',source:'cloud',data:{}}]});await second;
  const newest=t.elements.savedVersionList.innerHTML;
  t.requests[2].resolve({error:Error('stale')});await first;
  assert.equal(t.elements.savedVersionList.innerHTML,newest);
  assert.match(t.elements.versionHistoryStatus.textContent,/1 versão/);
});
test('reopening with unresolved restore intent compares fresh remote without applying or auto-merging',async()=>{
  const t=setup();
  const cached={__estudoCache:true,pending:true,restorePending:true,revision:4,data:state()};
  Object.assign(t.c,{HAS_SUPABASE_SYNC:true,cloudLoadRetryTimer:null,readUserCache:()=>cached});
  t.c.supabaseClient.from=()=>({select:()=>({eq:()=>({maybeSingle:async()=>({data:{data:{...state(),studyEvents:[]},revision:5}})})})});
  t.c.pushStudentState=()=>{throw Error('must not push')};
  vm.runInContext(slice('    async function loadFromCloud(', '    // Grava apenas os dados pessoais.'),t.c);
  await t.c.loadFromCloud();
  assert.equal(t.c.db.studyEvents.length,1);assert.equal(t.c.pendingSyncConflict.manualOnly,true);
  assert.equal(t.c.pendingSyncConflict.remoteRevision,5);assert.equal(t.auto(),0);
});
