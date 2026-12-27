// R-02: reabertura offline, postura fail-closed, reconexão não bloqueante e reset de identidade.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const html=fs.readFileSync(require('node:path').join(__dirname,'../public/index.html'),'utf8');
const slice=(a,b)=>{const s=html.indexOf(a),e=html.indexOf(b,s);assert.ok(s>=0&&e>s);return html.slice(s,e);};
const deferred=()=>{let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b});return {promise,resolve,reject};};
const tick=()=>new Promise(r=>setImmediate(r));

function makeDom(){
  const map=new Map();
  const makeClassList=()=>{
    const set=new Set();
    return {
      hidden:false,
      add(n){set.add(n);if(n==='hidden')this.hidden=true},
      remove(n){set.delete(n);if(n==='hidden')this.hidden=false},
      toggle(n,f){const on=f===undefined?!set.has(n):Boolean(f);if(on)this.add(n);else this.remove(n);return on},
      contains(n){return set.has(n)}
    };
  };
  const el=id=>map.get(id)||(map.set(id,{textContent:'',innerHTML:'',click(){},classList:makeClassList()}),map.get(id));
  const adminEls=[{classList:makeClassList()}];
  return {el,adminEls,document:{querySelector:()=>el('shell'),querySelectorAll:sel=>sel==='.admin-only'?adminEls:[]}};
}

function setup(rpc){
  const dom=makeDom();
  const c={activeUser:{id:'a'},authGeneration:1,isAdmin:true,adminStatusConfirmed:false,
    supabaseClient:{rpc},$:dom.el,document:dom.document,console:{warn(){},error(){}}};
  vm.createContext(c);
  vm.runInContext(slice('    async function loadAdminStatus(','    function renderAdminView('),c);
  return {c,adminEls:dom.adminEls,el:dom.el};
}

test('R-02: erro/exceção na consulta de admin não lança e nega privilégios (fail-closed)',async()=>{
  for(const rpc of [async()=>({data:null,error:Error('Failed to fetch')}),async()=>{throw new TypeError('Failed to fetch')}]){
    const t=setup(rpc);
    assert.equal(await t.c.loadAdminStatus({authGeneration:1}),false);
    assert.equal(t.c.isAdmin,false);assert.equal(t.c.adminStatusConfirmed,false);
    assert.equal(t.el('navAdmin').classList.hidden,true);
    assert.equal(t.adminEls[0].classList.hidden,true);
  }
});

test('R-02: só `true` explícito concede admin; outros valores negam',async()=>{
  for(const [v,exp] of [[true,true],[false,false],[null,false],['true',false],[1,false]]){
    const t=setup(async()=>({data:v,error:null}));
    assert.equal(await t.c.loadAdminStatus({authGeneration:1}),exp);assert.equal(t.c.isAdmin,exp);
    assert.equal(t.c.adminStatusConfirmed,true);
  }
});

test('R-02: resposta de identidade obsoleta é descartada sem alterar privilégios',async()=>{
  const t=setup(async()=>{t.c.activeUser={id:'b'};return {data:true,error:null}});
  t.c.isAdmin=false;t.c.adminStatusConfirmed=false;
  assert.equal(await t.c.loadAdminStatus({authGeneration:1}),false);
  assert.equal(t.c.isAdmin,false);assert.equal(t.c.adminStatusConfirmed,false);
});

test('R-02: reabertura offline abre o app com dados locais, sem exibir a tela de login',async()=>{
  const dom=makeDom();
  let gate=0,shown=[],toasts=[];
  const c={activeUser:null,userStorageKey:null,stateRevision:0,cloudReady:false,hydratedUserId:null,authMode:'login',authGeneration:1,
    saveInFlightPromise:null,hasPendingCloudSync:false,cloudStale:false,restoreOperation:null,cloudSyncFailed:true,
    isAdmin:false,adminStatusConfirmed:false,STORAGE_KEY:'estudo',localStorage:{removeItem(){}},
    resetStudentStateInMemory(){},$:dom.el,document:dom.document,setAuthFeedback(){},
    loadFromCloud:async()=>false,loadLibrary:async()=>{},applyTheme(){},updateBankBadge(){},refreshCurrentView(){},
    showView:v=>shown.push(v),showToast:m=>toasts.push(m),showAuthGate:()=>{gate++},console:{error(){},warn(){}}};
  vm.createContext(c);
  vm.runInContext(slice('    async function loadAdminStatus(','    function renderAdminView(')+
    slice('    function checkpointAuthTransition(','    async function submitAuthForm('),c);
  c.supabaseClient={rpc:async()=>{throw new TypeError('Failed to fetch')}};
  assert.equal(await c.processAuthSession({user:{id:'a',email:'x@y'}},'INITIAL_SESSION',1),true);
  assert.equal(gate,0);assert.deepEqual(shown,['home']);assert.equal(c.isAdmin,false);
  assert.equal(c.adminStatusConfirmed,false);assert.equal(c.hydratedUserId,'a');
  assert.equal(dom.el('profileRole').textContent,'Estudante');
});

// === Revisão corretiva PR #13: reconsulta não bloqueante, reset na transição de identidade e respostas tardias ===

test('R-02: reconsulta administrativa no evento online não bloqueia sincronização nem conflito pendente',async()=>{
  const dom=makeDom();
  const adminRpc=deferred();
  let onlineHandler=null,loads=0,retries=0,pushes=0,libs=0;
  const c={activeUser:{id:'a'},authGeneration:1,isAdmin:false,adminStatusConfirmed:false,
    cloudStale:false,pendingSyncConflict:null,cloudReady:false,cloudSyncFailed:true,hasPendingCloudSync:true,
    supabaseClient:{rpc:()=>adminRpc.promise},$:dom.el,document:dom.document,console:{warn(){},error(){}},
    window:{addEventListener:(ev,fn)=>{if(ev==='online')onlineHandler=fn}},
    loadFromCloud:async()=>{loads++;return true},
    loadLibrary:async()=>{libs++},
    refreshCurrentView(){},
    retryPendingSyncConflict:async()=>{retries++;return true},
    pushStudentState:async()=>{pushes++}};
  vm.createContext(c);
  vm.runInContext(
    slice('    async function loadAdminStatus(','    function renderAdminView(')+
    slice("    window.addEventListener('pagehide', flushPendingPersistence);",'    function applyTheme(')
      .replace("    window.addEventListener('pagehide', flushPendingPersistence);\n",''),
    c
  );
  assert.equal(typeof onlineHandler,'function');
  // 1) Sincronização (loadFromCloud + loadLibrary) completa mesmo com is_estudo_admin ainda pendente!
  const race1=await Promise.race([
    onlineHandler().then(()=>'done'),
    new Promise(r=>setTimeout(()=>r('blocked'),50))
  ]);
  assert.equal(race1,'done','onlineHandler não pode ficar bloqueado esperando is_estudo_admin');
  assert.equal(loads,1,'loadFromCloud não pode ficar bloqueado esperando is_estudo_admin');
  assert.equal(libs,1);
  assert.equal(c.isAdmin,false);
  // 2) Agora is_estudo_admin finalmente confirma true -> atualiza papel e UI
  adminRpc.resolve({data:true,error:null});
  await tick();await tick();
  assert.equal(c.isAdmin,true);assert.equal(c.adminStatusConfirmed,true);
  assert.equal(dom.el('profileRole').textContent,'Administrador');

  // 3) Também não bloqueia retryPendingSyncConflict quando há conflito pendente
  const adminRpc2=deferred();
  c.adminStatusConfirmed=false;c.isAdmin=false;c.cloudStale=true;c.pendingSyncConflict={manualOnly:true};
  c.supabaseClient={rpc:()=>adminRpc2.promise};
  const race2=await Promise.race([
    onlineHandler().then(()=>'done'),
    new Promise(r=>setTimeout(()=>r('blocked'),50))
  ]);
  assert.equal(race2,'done','retryPendingSyncConflict não pode ficar bloqueado esperando is_estudo_admin');
  assert.equal(retries,1,'retryPendingSyncConflict não pode ficar bloqueado esperando is_estudo_admin');
  adminRpc2.reject(new Error('offline'));await tick();await tick();
  assert.equal(c.isAdmin,false);assert.equal(c.adminStatusConfirmed,false);
});

test('R-02: transição de identidade e showAuthGate resetam isAdmin, adminStatusConfirmed e ocultam controles admin',async()=>{
  const dom=makeDom();
  const rpcCalls=[];
  const c={activeUser:{id:'admin-a'},userStorageKey:'k:admin-a',hydratedUserId:'admin-a',authMode:'login',authGeneration:1,
    saveInFlightPromise:null,hasPendingCloudSync:false,cloudStale:false,cloudReady:true,cloudSyncFailed:false,saveQueued:false,
    restoreOperation:null,conflictResolutionOperation:null,pendingSyncConflict:null,writeLocalNow(){return true},signOutUser(){},confirmedMergeBase:{},versionHistoryRequest:0,currentResultId:null,stateRevision:3,
    isAdmin:true,adminStatusConfirmed:true,STORAGE_KEY:'estudo',db:{bank:[]},
    retryTimer:null,cloudLoadRetryTimer:null,saveDebounceTimer:null,localDebounceTimer:null,
    clearTimeout(){},stopTimer(){},applyTheme(){},updateBankBadge(){},refreshCurrentView(){},showView(){},showToast(){},setAuthFeedback(){},
    localStorage:{removeItem(){}},$:dom.el,document:dom.document,console:{warn(){},error(){}},
    loadFromCloud:async()=>{
      // Durante o carregamento da nova conta B, privilégios da conta A já devem estar limpos!
      assert.equal(c.isAdmin,false,'isAdmin da conta anterior não pode vazar durante carregamento da nova conta');
      assert.equal(c.adminStatusConfirmed,false,'adminStatusConfirmed da conta anterior deve ser resetado na troca de conta');
      assert.equal(dom.el('navAdmin').classList.hidden,true);
      assert.equal(dom.adminEls[0].classList.hidden,true);
      return false;
    },
    loadLibrary:async()=>{},
    supabaseClient:{rpc:async()=>{rpcCalls.push(c.activeUser?.id);throw new Error('offline')}}
  };
  dom.el('navAdmin').classList.remove('hidden');
  dom.adminEls[0].classList.remove('hidden');
  vm.createContext(c);
  vm.runInContext(
    slice('    function resetStudentStateInMemory(','    async function initializeAuthentication(')+
    slice('    function checkpointAuthTransition(','    async function submitAuthForm(')+
    slice('    async function loadAdminStatus(','    function renderAdminView('),
    c
  );
  c.authGeneration=2;
  assert.equal(await c.processAuthSession({user:{id:'student-b',email:'b@x'}},'SIGNED_IN',2),true);
  assert.equal(c.isAdmin,false);
  assert.equal(c.adminStatusConfirmed,false);
  assert.equal(dom.el('profileRole').textContent,'Estudante');
  assert.deepEqual(rpcCalls,['student-b']);

  // showAuthGate também deve limpar adminStatusConfirmed e .admin-only
  c.isAdmin=true;c.adminStatusConfirmed=true;
  dom.el('navAdmin').classList.remove('hidden');
  dom.adminEls[0].classList.remove('hidden');
  c.showAuthGate('saiu');
  assert.equal(c.isAdmin,false);assert.equal(c.adminStatusConfirmed,false);
  assert.equal(dom.el('navAdmin').classList.hidden,true);
  assert.equal(dom.adminEls[0].classList.hidden,true);
});

test('R-02: resposta tardia de loadAdminStatus (mesma conta ou conta anterior) é descartada',async()=>{
  const dom=makeDom();
  const r1=deferred(),r2=deferred();
  let call=0;
  const c={activeUser:{id:'a'},authGeneration:1,isAdmin:false,adminStatusConfirmed:false,
    supabaseClient:{rpc:()=>(++call===1?r1.promise:r2.promise)},$:dom.el,document:dom.document,console:{warn(){},error(){}}};
  vm.createContext(c);
  vm.runInContext(slice('    async function loadAdminStatus(','    function renderAdminView('),c);
  // 1ª chamada fica lenta; 2ª chamada mais recente responde false -> 1ª resposta (true) deve ser ignorada
  const p1=c.loadAdminStatus({authGeneration:1});
  const p2=c.loadAdminStatus({authGeneration:1});
  r2.resolve({data:false,error:null});
  assert.equal(await p2,false);
  assert.equal(c.isAdmin,false);assert.equal(c.adminStatusConfirmed,true);
  r1.resolve({data:true,error:null});
  assert.equal(await p1,false);
  assert.equal(c.isAdmin,false,'resposta tardia de requisição anterior não pode conceder privilégio');
});

test('R-02: processAuthSession não afirma preservação local no toast se gravação de cache falhou',async()=>{
  const dom=makeDom();
  const toasts=[];
  const loadFromCloud=async()=>false;
  loadFromCloud.lastOfflineOutcome='cache_write_failed';
  const c={activeUser:null,userStorageKey:null,stateRevision:0,cloudReady:false,hydratedUserId:null,authMode:'login',authGeneration:1,
    saveInFlightPromise:null,hasPendingCloudSync:false,cloudStale:false,restoreOperation:null,cloudSyncFailed:true,
    isAdmin:false,adminStatusConfirmed:false,STORAGE_KEY:'estudo',localStorage:{removeItem(){}},
    resetStudentStateInMemory(){},$:dom.el,document:dom.document,setAuthFeedback(){},
    loadFromCloud,loadLibrary:async()=>{},applyTheme(){},updateBankBadge(){},refreshCurrentView(){},
    showView(){},showToast:m=>toasts.push(m),showAuthGate(){},console:{error(){},warn(){}},
    supabaseClient:{rpc:async()=>{throw new Error('offline')}}};
  vm.createContext(c);
  vm.runInContext(slice('    async function loadAdminStatus(','    function renderAdminView(')+
    slice('    function checkpointAuthTransition(','    async function submitAuthForm('),c);
  assert.equal(await c.processAuthSession({user:{id:'a',email:'x@y'}},'INITIAL_SESSION',1),true);
  assert.equal(toasts.length,1);
  assert.doesNotMatch(toasts[0],/foram preservados/i);
  assert.match(toasts[0],/cache/i);
});
