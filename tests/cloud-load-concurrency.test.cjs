// R-01 + proteção A-14: carregamento remoto concorrente, preservação de memória e mensagens honestas de cache.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const html=fs.readFileSync(require('node:path').join(__dirname,'../public/index.html'),'utf8');
const slice=(a,b)=>{const s=html.indexOf(a),e=html.indexOf(b,s);assert.ok(s>=0&&e>s);return html.slice(s,e);};
const deferred=()=>{let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b});return {promise,resolve,reject};};

function setup({cached=null,writeOk=true,hasPending=false,hydratedUserId=undefined,pendingSyncConflict=null,stateRevision=4,db=null,useRealRegisterConflict=false}={}){
  const requests=[],log={applies:[],conflicts:[],pushes:0,writes:0,retries:0,pills:[],modals:[],autoMerges:0,toasts:[]};
  const elements=new Map(),el=id=>elements.get(id)||(elements.set(id,{textContent:'',classList:{add(){},remove(){},toggle(){}}}),elements.get(id));
  const c={HAS_SUPABASE_SYNC:true,activeUser:{id:'a'},authGeneration:1,restoreOperation:null,cloudLoadRetryTimer:null,
    cloudReady:true,cloudStale:Boolean(pendingSyncConflict),cloudSyncFailed:false,hasPendingCloudSync:hasPending,pendingSyncConflict,
    stateRevision,hydratedUserId,navigator:{onLine:true},
    db:db||{updatedAt:100,studyEvents:[{id:'base'}]},clearTimeout:()=>{},
    setSyncPill:(st,txt)=>{log.pills.push({st,txt})},
    readUserCache:()=>cached,
    applyLoadedDb:s=>{log.applies.push(s);c.db=JSON.parse(JSON.stringify(s))},
    rememberConfirmedMergeBase:()=>{},serializeStudentState:()=>c.db,buildLoadedStudentDb:()=>({}),hasStudentData:()=>true,
    writeLocalNow:()=>{log.writes++;return writeOk},pushStudentState:async()=>{log.pushes++},
    refreshCurrentView:()=>{},scheduleCloudLoadRetry:()=>{log.retries++},
    showSyncConflictModal:(canResolve)=>{log.modals.push(canResolve)},
    attemptAutomaticSyncMerge:()=>{log.autoMerges++},
    showToast:(msg)=>{log.toasts.push(msg)},
    $:el,console:{warn:()=>{}},
    supabaseClient:{from:()=>({select:()=>({eq:()=>({maybeSingle:()=>{const d=deferred();requests.push(d);return d.promise}})})})}};
  if(!useRealRegisterConflict){
    c.registerSyncConflict=(...a)=>{log.conflicts.push(a);c.hasPendingCloudSync=true;c.cloudStale=true;c.pendingSyncConflict={remoteRevision:a[1],localRevision:a[3],canResolve:a[4],manualOnly:Boolean(a[5])}};
  }
  vm.createContext(c);
  const code=(useRealRegisterConflict?slice('    function registerSyncConflict(','    async function retryPendingSyncConflict('):'')+
    slice('    async function loadFromCloud(','    // Grava apenas os dados pessoais.');
  vm.runInContext(code,c);
  return {c,requests,log,el};
}
const edit=(c,id='edit-during-load')=>{c.db.studyEvents.push({id});c.db.updatedAt+=1;c.hasPendingCloudSync=true;};
const remoteRow=(rev,id='remote')=>({data:{studyEvents:[{id}]},revision:rev,updated_at:'2026-01-01'});
const tick=()=>new Promise(r=>setImmediate(r));

test('R-01: edição local durante consulta remota (mesma revisão) não é revertida e é enviada',async()=>{
  const t=setup({cached:{__estudoCache:true,pending:false,revision:4,data:{updatedAt:100,studyEvents:[{id:'stale-cache'}]}}});
  const p=t.c.loadFromCloud();await tick();edit(t.c);
  t.requests[0].resolve({data:remoteRow(4)});await p;
  assert.deepEqual(t.c.db.studyEvents.map(e=>e.id),['base','edit-during-load']);
  assert.equal(t.log.applies.length,0);assert.equal(t.log.pushes,1);assert.equal(t.c.hasPendingCloudSync,true);
});
test('R-01: edição local durante consulta remota (revisão divergente) vira conflito com o estado em memória',async()=>{
  const t=setup({cached:{__estudoCache:true,pending:false,revision:4,data:{updatedAt:100,studyEvents:[{id:'stale-cache'}]}}});
  const p=t.c.loadFromCloud();await tick();edit(t.c);
  t.requests[0].resolve({data:remoteRow(9)});await p;
  assert.deepEqual(t.c.db.studyEvents.map(e=>e.id),['base','edit-during-load']);
  assert.equal(t.log.applies.length,0);assert.equal(t.log.conflicts.length,1);
  assert.equal(t.log.conflicts[0][1],9);assert.equal(t.log.pushes,0);
});
test('R-01: falha de rede com edição local durante a consulta não reverte para o cache antigo',async()=>{
  const t=setup({cached:{__estudoCache:true,pending:false,revision:4,data:{updatedAt:100,studyEvents:[{id:'stale-cache'}]}}});
  const p=t.c.loadFromCloud();await tick();edit(t.c);
  t.requests[0].reject(new Error('network'));assert.equal(await p,false);
  assert.deepEqual(t.c.db.studyEvents.map(e=>e.id),['base','edit-during-load']);
  assert.equal(t.log.applies.length,0);assert.equal(t.c.hasPendingCloudSync,true);
  assert.ok(t.log.writes>=1);assert.equal(t.log.retries,1);
});
test('R-01: chamadas concorrentes para a mesma conta compartilham uma única consulta',async()=>{
  const t=setup();
  const p1=t.c.loadFromCloud(),p2=t.c.loadFromCloud();await tick();
  assert.equal(t.requests.length,1);
  t.requests[0].resolve({data:remoteRow(4)});await Promise.all([p1,p2]);
  const p3=t.c.loadFromCloud();await tick();assert.equal(t.requests.length,2);
  t.requests[1].resolve({data:remoteRow(4)});await p3;
});
test('R-01: troca de conta durante a consulta não aplica dados à nova conta',async()=>{
  const t=setup();
  const p=t.c.loadFromCloud();await tick();t.c.activeUser={id:'b'};
  t.requests[0].resolve({data:remoteRow(4)});assert.equal(await p,false);
  assert.equal(t.log.applies.length,0);
});
test('R-01 (regressão): sem edição local o remoto continua sendo aplicado',async()=>{
  const t=setup();
  const p=t.c.loadFromCloud();await tick();
  t.requests[0].resolve({data:remoteRow(7)});assert.equal(await p,true);
  assert.equal(t.log.applies.length,1);assert.equal(t.c.stateRevision,7);assert.equal(t.c.hasPendingCloudSync,false);
});

// === Revisão corretiva PR #13: A-14 (restorePending/manualOnly), edição prévia ao GET e falha de cache ===

test('A-14 + R-01: restorePending com edição durante GET e revisão remota IGUAL exige conflito manual e não faz push',async()=>{
  const t=setup({
    cached:{__estudoCache:true,pending:true,restorePending:true,revision:4,data:{updatedAt:100,studyEvents:[{id:'old-cache'}]}},
    useRealRegisterConflict:true
  });
  const p=t.c.loadFromCloud();await tick();edit(t.c);
  t.requests[0].resolve({data:remoteRow(4)});await p;
  assert.deepEqual(t.c.db.studyEvents.map(e=>e.id),['base','edit-during-load']);
  assert.equal(t.log.applies.length,0,'não deve reverter memória para cache antigo nem remoto');
  assert.equal(t.log.pushes,0,'não pode chamar pushStudentState com restauração incerta');
  assert.equal(t.log.autoMerges,0,'não pode disparar mesclagem automática com manualOnly');
  assert.equal(t.c.pendingSyncConflict?.manualOnly,true);
  assert.equal(t.c.pendingSyncConflict?.remoteRevision,4);
  assert.equal(t.c.pendingSyncConflict?.localRevision,4);
  assert.equal(t.c.pendingSyncConflict?.canResolve,true);
  assert.equal(t.c.cloudStale,true);
});

test('A-14 + R-01: restorePending com edição durante GET e revisão remota DIFERENTE exige conflito manual (manualOnly=true)',async()=>{
  const t=setup({
    cached:{__estudoCache:true,pending:true,restorePending:true,revision:4,data:{updatedAt:100,studyEvents:[{id:'old-cache'}]}},
    useRealRegisterConflict:true
  });
  const p=t.c.loadFromCloud();await tick();edit(t.c);
  t.requests[0].resolve({data:remoteRow(5)});await p;
  assert.deepEqual(t.c.db.studyEvents.map(e=>e.id),['base','edit-during-load']);
  assert.equal(t.log.applies.length,0,'não deve reverter memória para cache antigo nem remoto');
  assert.equal(t.log.pushes,0,'não pode chamar pushStudentState com restauração incerta');
  assert.equal(t.log.autoMerges,0,'não pode disparar mesclagem automática com manualOnly');
  assert.equal(t.c.pendingSyncConflict?.manualOnly,true);
  assert.equal(t.c.pendingSyncConflict?.remoteRevision,5);
  assert.equal(t.c.pendingSyncConflict?.localRevision,4);
  assert.equal(t.c.cloudStale,true);
});

test('A-14 + R-01: syncConflict.manualOnly com edição durante GET preserva memória e mantém escolha manual (com ou sem remoto)',async()=>{
  for(const remote of [remoteRow(4),remoteRow(6),null]){
    const t=setup({
      cached:{__estudoCache:true,pending:true,revision:4,syncConflict:{remoteRevision:4,manualOnly:true},data:{updatedAt:100,studyEvents:[{id:'old-cache'}]}},
      useRealRegisterConflict:true
    });
    const p=t.c.loadFromCloud();await tick();edit(t.c);
    t.requests[0].resolve({data:remote});await p;
    assert.deepEqual(t.c.db.studyEvents.map(e=>e.id),['base','edit-during-load']);
    assert.equal(t.log.applies.length,0);assert.equal(t.log.pushes,0);assert.equal(t.log.autoMerges,0);
    assert.equal(t.c.pendingSyncConflict?.manualOnly,true);
    assert.equal(t.c.pendingSyncConflict?.canResolve,Boolean(remote));
  }
});

test('A-14 + R-01: falha de rede durante GET com restorePending e edição preserva memória e mantém conflito manual',async()=>{
  const t=setup({
    cached:{__estudoCache:true,pending:true,restorePending:true,revision:4,data:{updatedAt:100,studyEvents:[{id:'old-cache'}]}}
  });
  const p=t.c.loadFromCloud();await tick();edit(t.c);
  t.requests[0].reject(new Error('offline'));assert.equal(await p,false);
  assert.deepEqual(t.c.db.studyEvents.map(e=>e.id),['base','edit-during-load']);
  assert.equal(t.log.applies.length,0);
  assert.equal(t.c.pendingSyncConflict?.manualOnly,true);
  assert.equal(t.c.pendingSyncConflict?.canResolve,false);
  assert.equal(t.c.cloudStale,true);
  assert.equal(t.log.modals.at(-1),false);
});

test('R-01: edição local ANTERIOR ao GET com cache desatualizado por falha de quota não é sobrescrita (sucesso e erro)',async()=>{
  // Mesma revisão: envia memória em vez de aplicar remoto/cache antigo
  const same=setup({
    hasPending:true,hydratedUserId:'a',
    db:{updatedAt:250,studyEvents:[{id:'base'},{id:'pre-get-edit'}]},
    cached:{__estudoCache:true,pending:false,revision:4,data:{updatedAt:100,studyEvents:[{id:'stale-cache'}]}}
  });
  const p1=same.c.loadFromCloud();await tick();
  same.requests[0].resolve({data:remoteRow(4)});await p1;
  assert.deepEqual(same.c.db.studyEvents.map(e=>e.id),['base','pre-get-edit']);
  assert.equal(same.log.applies.length,0);assert.equal(same.log.pushes,1);

  // Revisão divergente: registra conflito com a memória sem reverter para o cache antigo
  const diff=setup({
    hasPending:true,hydratedUserId:'a',
    db:{updatedAt:250,studyEvents:[{id:'base'},{id:'pre-get-edit'}]},
    cached:null
  });
  const p2=diff.c.loadFromCloud();await tick();
  diff.requests[0].resolve({data:remoteRow(8)});await p2;
  assert.deepEqual(diff.c.db.studyEvents.map(e=>e.id),['base','pre-get-edit']);
  assert.equal(diff.log.applies.length,0);assert.equal(diff.log.conflicts.length,1);assert.equal(diff.log.pushes,0);

  // Falha de rede: não reverte memória para o cache antigo
  const fail=setup({
    hasPending:true,hydratedUserId:'a',
    db:{updatedAt:250,studyEvents:[{id:'base'},{id:'pre-get-edit'}]},
    cached:{__estudoCache:true,pending:false,revision:4,data:{updatedAt:100,studyEvents:[{id:'stale-cache'}]}}
  });
  const p3=fail.c.loadFromCloud();await tick();
  fail.requests[0].reject(new Error('offline'));assert.equal(await p3,false);
  assert.deepEqual(fail.c.db.studyEvents.map(e=>e.id),['base','pre-get-edit']);
  assert.equal(fail.log.applies.length,0);assert.equal(fail.c.hasPendingCloudSync,true);
});

test('R-01: falha ao gravar cache (writeLocalNow=false) não exibe mensagem afirmando que dados foram salvos/preservados',async()=>{
  // 1) Falha de rede em loadFromCloud com writeLocalNow() === false
  const t1=setup({writeOk:false,hasPending:true,hydratedUserId:'a',db:{updatedAt:250,studyEvents:[{id:'unsaved'}]}});
  const p1=t1.c.loadFromCloud();await tick();
  t1.requests[0].reject(new Error('offline'));assert.equal(await p1,false);
  const lastPill1=t1.log.pills.at(-1)?.txt||'';
  assert.doesNotMatch(lastPill1,/salvas neste dispositivo|preservad/i);
  assert.match(lastPill1,/cache/i);

  // 2) Falha de rede em loadFromCloud com restorePending + writeLocalNow() === false
  const t2=setup({
    writeOk:false,
    cached:{__estudoCache:true,pending:true,restorePending:true,revision:4,data:{updatedAt:100,studyEvents:[{id:'old'}]}}
  });
  const p2=t2.c.loadFromCloud();await tick();edit(t2.c);
  t2.requests[0].reject(new Error('offline'));assert.equal(await p2,false);
  assert.doesNotMatch(t2.el('syncConflictDescription').textContent,/progresso local foi preservado/i);
  assert.match(t2.el('syncConflictDescription').textContent,/cache/i);
  assert.match(t2.log.pills.at(-1)?.txt||'',/cache/i);

  // 3) registerSyncConflict(manualOnly=true) com writeLocalNow() === false
  const t3=setup({
    writeOk:false,useRealRegisterConflict:true,
    cached:{__estudoCache:true,pending:true,restorePending:true,revision:4,data:{updatedAt:100,studyEvents:[{id:'old'}]}}
  });
  const p3=t3.c.loadFromCloud();await tick();edit(t3.c);
  t3.requests[0].resolve({data:remoteRow(5)});await p3;
  assert.doesNotMatch(t3.el('syncConflictDescription').textContent,/progresso local foi preservado/i);
  assert.match(t3.el('syncConflictDescription').textContent,/cache/i);
  assert.match(t3.log.pills.at(-1)?.txt||'',/cache/i);
});
