// R-02: reabertura offline não pode ser bloqueada pela consulta de permissões administrativas.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const html=fs.readFileSync(require('node:path').join(__dirname,'../public/index.html'),'utf8');
const slice=(a,b)=>{const s=html.indexOf(a),e=html.indexOf(b,s);assert.ok(s>=0&&e>s);return html.slice(s,e);};
function setup(rpc){
  const classes=new Map(),el=id=>classes.get(id)||(classes.set(id,{textContent:'',classList:{toggle(n,f){this.hidden=f},add(){this.hidden=true},remove(){this.hidden=false}}}),classes.get(id));
  const adminEls=[{classList:{toggle(n,f){this.hidden=f}}}];
  const c={activeUser:{id:'a'},authGeneration:1,isAdmin:true,adminStatusConfirmed:false,
    supabaseClient:{rpc},$:el,document:{querySelectorAll:()=>adminEls,querySelector:()=>el('shell')},console:{warn(){},error(){}}};
  vm.createContext(c);
  vm.runInContext(slice('    async function loadAdminStatus(','    function renderAdminView('),c);
  return {c,adminEls,el};
}
test('R-02: erro/exceção na consulta de admin não lança e nega privilégios (fail-closed)',async()=>{
  for(const rpc of [async()=>({data:null,error:Error('Failed to fetch')}),async()=>{throw new TypeError('Failed to fetch')}]){
    const t=setup(rpc);
    assert.equal(await t.c.loadAdminStatus({authGeneration:1}),false);
    assert.equal(t.c.isAdmin,false);assert.equal(t.el('navAdmin').classList.hidden,true);
    assert.equal(t.adminEls[0].classList.hidden,true);
  }
});
test('R-02: só `true` explícito concede admin; outros valores negam',async()=>{
  for(const [v,exp] of [[true,true],[false,false],[null,false],['true',false],[1,false]]){
    const t=setup(async()=>({data:v,error:null}));
    assert.equal(await t.c.loadAdminStatus({authGeneration:1}),exp);assert.equal(t.c.isAdmin,exp);
  }
});
test('R-02: resposta de identidade obsoleta é descartada sem alterar privilégios',async()=>{
  const t=setup(async()=>{t.c.activeUser={id:'b'};return {data:true,error:null}});
  t.c.isAdmin=false;
  assert.equal(await t.c.loadAdminStatus({authGeneration:1}),false);assert.equal(t.c.isAdmin,false);
});
test('R-02: reabertura offline abre o app com dados locais, sem exibir a tela de login',async()=>{
  const el=new Map(),g=id=>el.get(id)||(el.set(id,{textContent:'',classList:{add(){},remove(){},toggle(){}}}),el.get(id));
  let gate=0,shown=[];
  const c={activeUser:null,userStorageKey:null,stateRevision:0,cloudReady:false,hydratedUserId:null,authMode:'login',authGeneration:1,saveInFlightPromise:null,hasPendingCloudSync:false,cloudStale:false,
    restoreOperation:null,cloudSyncFailed:true,isAdmin:false,STORAGE_KEY:'estudo',localStorage:{removeItem(){}},
    resetStudentStateInMemory(){},$:g,document:{querySelector:()=>g('shell'),querySelectorAll:()=>[]},setAuthFeedback(){},
    loadFromCloud:async()=>false,loadLibrary:async()=>{},applyTheme(){},updateBankBadge(){},refreshCurrentView(){},
    showView:v=>shown.push(v),showToast(){},showAuthGate:()=>{gate++},console:{error(){},warn(){}}};
  vm.createContext(c);
  vm.runInContext(slice('    async function loadAdminStatus(','    function renderAdminView(')+slice('    async function processAuthSession(','    async function submitAuthForm('),c);
  c.supabaseClient={rpc:async()=>{throw new TypeError('Failed to fetch')}};
  assert.equal(await c.processAuthSession({user:{id:'a',email:'x@y'}},'INITIAL_SESSION',1),true);
  assert.equal(gate,0);assert.deepEqual(shown,['home']);assert.equal(c.isAdmin,false);assert.equal(c.hydratedUserId,'a');
});
