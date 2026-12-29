const fs=require('node:fs');
const assert=require('node:assert/strict');
const {chromium}=require('playwright');
const html=fs.readFileSync('public/index.html','utf8'),core=fs.readFileSync('public/sync-core.js','utf8');
const init='    loadDb();\n  })();';assert.equal(html.split(init).length,2);
const fixture=html.replace(init,`
    // Synthetic RPC only: no real authentication, account, project URL or database writes.
    $('authGate').classList.add('hidden');document.querySelector('.app-shell').classList.remove('hidden');
    activeUser={id:'p78-fixture'};userStorageKey=STORAGE_KEY+':'+activeUser.id;hydratedUserId=activeUser.id;
    isAdmin=true;adminStatusConfirmed=true;$('navAdmin').classList.remove('hidden');
    const date=days=>new Date(Date.now()-days*86400000).toISOString();
    const q=(id,origin,banca,addedAt)=>({bankId:id,origin,...(banca?{banca}:{}),...(addedAt?{addedAt}:{}),enunciado:'Questão sintética '+id,topico:'Tema de teste',dificuldade:'Difícil',alternativas:{A:'Correta',B:'B',C:'C',D:'D',E:'E'},gabarito:'A',comentario:'Comentário',pegadinha_fgv:'Atenção'});
    const bank=[q('a1','Material A','FGV',date(1)),q('a2','Material A','Autoral',date(2)),q('a3','Material A',null,date(45)),q('b1','Material B','fgv',date(3)),q('c1','Material C','Cebraspe',date(4)),q('d1','Material D','FCC',date(5)),q('e1','Material E','FGV',date(6)),q('f1','Material F','Autoral',date(7)),q('legacy','Sem data',null,null),q('old','Material antigo','FGV',date(60)),q('future','Material futuro','FGV',date(-1))];
    let rows=bank.map(question=>({id:question.bankId,origin:question.origin,question:JSON.parse(JSON.stringify(question)),updated_at:date(0)}));
    let lastPublished=[],cacheMode=false;
    supabaseClient={rpc:async(name,args)=>{
      if(name==='get_estudo_questions'){if(cacheMode)return {error:new Error('fixture offline')};return {data:JSON.parse(JSON.stringify(rows.slice(args.p_offset,args.p_offset+args.p_limit)))};}
      if(name==='publish_estudo_questions'){lastPublished=JSON.parse(JSON.stringify(args.p_questions));for(const question of lastPublished){const row={id:question.bankId,origin:question.origin,question,updated_at:date(0)};const ix=rows.findIndex(r=>r.id===row.id);if(ix<0)rows.push(row);else rows[ix]=row;}return {data:lastPublished.length};}
      throw new Error('RPC não autorizada na fixture: '+name);
    }};
    db.history=[ensureRecordSchema({id:'snapshot',title:'Histórico sintético',questions:[bank[0]],answers:{0:'A'},startedAt:date(2),finishedAt:date(1)})];
    window.p78State=()=>JSON.parse(JSON.stringify({bank:db.bank,history:db.history,active:db.activeExam,published:lastPublished}));
    window.p78Pool=()=>getFilteredBankPool().map(q=>q.bankId);
    window.p5Large=()=>{
      db.activeExam=null;stopTimer();bankManualSelection.clear();
      db.bank=Array.from({length:474},(_,i)=>({...q('large-'+i,'Volume teste',i%2?'FGV':'FCC',date(1)),dificuldade:i%3?'Difícil':'Cirúrgica'}));
      showView('solve');renderBankView();
    };
    window.p5Manual=()=>{bankManualSelection.add('large-0');bankManualSelection.add('large-1');updateBankPoolSummary();};
    window.p78Cache=async()=>{cacheMode=true;await loadLibrary({allowDegraded:true});showView('home');cacheMode=false;};
    window.p78Result=()=>{currentResultId='snapshot';showView('results');};
    window.print=()=>{};
    loadLibrary().then(()=>{showView('home');window.p78Ready=true;});
  })();`);
(async()=>{
 const browser=await chromium.launch({...(process.env.CHROMIUM_PATH?{executablePath:process.env.CHROMIUM_PATH}:{}),headless:true,args:['--no-sandbox']});
 try{
  for(const width of [320,360,390,412,768,1280]){
   const ctx=await browser.newContext({viewport:{width,height:900},acceptDownloads:true});
   await ctx.route('**/*',r=>{const u=r.request().url();if(u==='http://estudo.test/')return r.fulfill({contentType:'text/html',body:fixture});if(u==='http://estudo.test/sync-core.js')return r.fulfill({contentType:'application/javascript',body:core});if(u==='http://estudo.test/config.js')return r.fulfill({contentType:'application/javascript',body:'window.ESTUDO_CONFIG={};'});return r.abort();});
   const page=await ctx.newPage(),errors=[];page.on('pageerror',e=>errors.push(e.message));
   await page.goto('http://estudo.test/');assert.deepEqual(errors,[]);await page.waitForFunction(()=>window.p78Ready);
   const recent=page.locator('#homeRecentMaterials .home-recent-row');
   assert.equal(await recent.count(),5);assert((await page.locator('#homeRecentMaterials').innerText()).includes('5 de 6 materiais recentes'));
   assert((await recent.first().innerText()).includes('Material A'));assert((await recent.first().innerText()).includes('2 adicionada(s) · 3 no material'));
   assert(!(await page.locator('#homeRecentMaterials').innerText()).includes('Sem data'));
   const initial=await page.evaluate(()=>window.p78State());
   assert(!Object.hasOwn(initial.bank.find(q=>q.bankId==='legacy'),'addedAt'));
   for(const theme of ['light','dark']){
    if(await page.locator('html').getAttribute('data-theme')!==theme)await page.locator('#btnTheme').click();
    const overflow=await page.evaluate(()=>[...document.querySelectorAll('#homeRecentMaterials,.home-recent-row,.home-recent-name')].filter(e=>e.clientWidth>0&&(e.scrollWidth>e.clientWidth+2||e.getBoundingClientRect().right>innerWidth+1)).map(e=>e.className));
    assert.deepEqual(overflow,[],width+' '+theme+' material layout');
    console.log('P8',width,theme,'recent material layout PASS');
   }
   await page.locator('[data-home-recent-origin="Material A"]').click();
   assert.equal(await page.locator('#bankExplorerOrigin').inputValue(),'Material A');
   assert.equal(await page.locator('#bankOriginQuestionsList .bank-explorer-question-row').count(),3);
   await page.locator('#bankExplorerBanca').selectOption('b:fgv');
   assert.equal(await page.locator('#bankOriginQuestionsList .bank-explorer-question-row').count(),1);
   assert((await page.locator('#bankOriginQuestionsList .bank-explorer-question-row').innerText()).includes('Banca: FGV'));
   await page.locator('#bankExplorerBanca').selectOption('sem-banca');
   assert.equal(await page.locator('#bankOriginQuestionsList .bank-explorer-question-row').count(),1);
   assert((await page.locator('#bankOriginQuestionsList .bank-explorer-question-row').innerText()).includes('Sem banca informada'));
   await page.locator('#bankExplorerBanca').selectOption('');
   await page.locator('#bankExplorerSearch').fill('autoral');
   await page.waitForFunction(()=>document.querySelectorAll('#bankOriginQuestionsList .bank-explorer-question-row').length===1);
   assert((await page.locator('#bankOriginQuestionsList .bank-explorer-question-row').innerText()).includes('Banca: Autoral'));
   for(const theme of ['light','dark']){
    if(await page.locator('html').getAttribute('data-theme')!==theme)await page.locator('#btnTheme').click();
    const over=await page.evaluate(()=>[...document.querySelectorAll('.bank-explorer-toolbar,.bank-explorer-toolbar .form-group,.bank-explorer-question-row')].filter(e=>e.clientWidth>0&&(e.scrollWidth>e.clientWidth+2||e.getBoundingClientRect().right>innerWidth+1)).map(e=>e.className));
    assert.deepEqual(over,[],width+' '+theme+' banca filter layout');
    console.log('P7',width,theme,'banca search/filter layout PASS');
   }
   await page.locator('#bankBuilderBanca').selectOption('b:fgv');
   const pool=await page.evaluate(()=>window.p78Pool());assert.deepEqual(pool.sort(),['a1','b1','e1','future','old'].sort());
   await page.locator('#bankAllQty').check();
   assert(await page.locator('#bankTotalQty').isDisabled());
   assert((await page.locator('#bankAllQtyLabel').innerText()).includes('(5)'));
   await page.locator('.bank-diff-cb[value="Difícil"]').uncheck();
   assert((await page.locator('#bankAllQtyLabel').innerText()).includes('(0)'));
   await page.locator('.bank-diff-cb[value="Difícil"]').check();
   await page.locator('#bankAllQty').uncheck();
   assert(!(await page.locator('#bankTotalQty').isDisabled()));
   console.log('P5',width,'dynamic all and difficulty PASS');
   assert.deepEqual((await page.evaluate(()=>window.p78State())).history,initial.history);
   await page.evaluate(()=>window.p78Cache());
   assert((await page.locator('#homeRecentMaterials').innerText()).includes('Biblioteca em cache'));
   assert.equal(await recent.count(),5);
   console.log('P7/P8',width,'navigation, filters, pool, cache PASS');
   if(width===1280){
    await page.locator('#navAdmin').click();
    await page.locator('#adminOriginInput').fill('Material publicado');
    await page.locator('#adminBancaInput').fill('Autoral');
    const newQuestion=(s,banca)=>({enunciado:'Publicação sintética '+s,topico:'Tópico',dificuldade:'Difícil',alternativas:{A:'A',B:'B',C:'C',D:'D',E:'E'},gabarito:'A',...(banca?{banca}:{})});
    await page.locator('#adminJsonTextarea').fill(JSON.stringify([newQuestion('um'),newQuestion('dois','FGV')]));
    await page.locator('#btnAdminPublish').click();
    await page.waitForFunction(()=>window.p78State().published.length===2 && document.getElementById('adminPublishStatus').textContent.includes('publicadas'));
    let state=await page.evaluate(()=>window.p78State());assert.deepEqual(state.published.map(q=>q.banca),['Autoral','FGV']);
    assert(state.published.every(q=>q.origin==='Material publicado'&&q.addedAt));assert.equal(await page.locator('#adminBancaInput').inputValue(),'');
    const dl=page.waitForEvent('download');await page.locator('#btnAdminExport').click();const file=await dl;const exported=JSON.parse(fs.readFileSync(await file.path(),'utf8'));
    assert.deepEqual(exported.questoes.filter(q=>q.origin==='Material publicado').map(q=>q.banca),['Autoral','FGV']);
    await page.locator('#brandHome').click();assert((await recent.first().innerText()).includes('Material publicado'));
    await page.locator('[data-home-recent-origin="Material A"]').click();
    await page.locator('[data-explorer-toggle="a1"]').click();
    await page.locator('[data-edit-bank="a1"]').click();
    assert.equal(await page.locator('#editQBanca').inputValue(),'FGV');await page.locator('#editQBanca').fill('FCC');
    // Move focus out of the native datalist popup before activating the form submit button.
    const submit=page.locator('#editQuestionForm button[type="submit"]');
    await submit.focus();assert.equal(await page.locator('#editQBanca').inputValue(),'FCC');
    assert.equal(await page.locator('#editQuestionForm').evaluate(form=>form.checkValidity()),true);
    await submit.press('Enter');
    try {
      await page.waitForFunction(()=>window.p78State().bank.find(q=>q.bankId==='a1')?.banca==='FCC'&&document.getElementById('editQuestionModal').classList.contains('hidden'),null,{timeout:8000});
    } catch(err) {
      console.error('P7 synthetic edit diagnostics',await page.evaluate(()=>({value:document.getElementById('editQBanca').value,modalClosed:document.getElementById('editQuestionModal').classList.contains('hidden'),toast:document.getElementById('toast').textContent,published:window.p78State().published.map(q=>({id:q.bankId,banca:q.banca})),bankBanca:window.p78State().bank.find(q=>q.bankId==='a1')?.banca})),errors);
      throw err;
    }
    state=await page.evaluate(()=>window.p78State());assert.equal(state.bank.find(q=>q.bankId==='a1').addedAt,initial.bank.find(q=>q.bankId==='a1').addedAt);assert.deepEqual(state.history,initial.history);
    await page.evaluate(()=>window.p78Result());await page.locator('#resSubtabs [data-tab="review"]').click();
    assert((await page.locator('#revList .rev-card').first().innerText()).includes('Banca: FGV'));
    await page.locator('#resSubtabs [data-tab="export"]').click();
    await page.locator('#btnPrintPdf').click();assert((await page.locator('#printArea .print-meta').allTextContents()).some(t=>t.includes('Banca: FGV')));
    await page.locator('#pdfFilter').selectOption('flagged');assert(await page.locator('#btnPrintPdf').isDisabled());assert((await page.locator('#pdfSelectionCount').innerText()).includes('0 de 1'));
    await page.locator('#pdfPreset').selectOption('compact');await page.locator('#pdfFilter').selectOption('all');await page.locator('#btnPrintPdf').click();assert((await page.locator('#printArea .print-meta').allTextContents()).some(t=>t.includes('Banca: FGV')));
    await page.locator('#ankiFilter').selectOption('all');const csvDownload=page.waitForEvent('download');await page.locator('#btnExportAnki').click();assert(fs.readFileSync(await (await csvDownload).path(),'utf8').includes('Banca: FGV'));
    await page.locator('#brandHome').click();await page.locator('[data-home-recent-origin="Material A"]').click();await page.locator('#bankExplorerBanca').selectOption('b:autoral');
    await page.locator('[data-explorer-start-material="Material A"]').click();state=await page.evaluate(()=>window.p78State());assert.deepEqual(state.active.questions.map(q=>q.banca),['Autoral']);assert((await page.locator('#qTopicBadge').innerText()).includes('Banca: Autoral'));
    console.log('P7/P8 desktop publication RPC mock, export JSON/PDF/CSV, edition, immutable history, session PASS');
    await page.evaluate(()=>window.p5Large());
    await page.locator('#btnBankAllOrigins').click();
    await page.locator('#bankBuilderBanca').selectOption('');
    await page.locator('#bankSmartFilter').selectOption('all');
    await page.locator('#bankDistMode').selectOption('free');
    await page.locator('#bankAllQty').check();
    await page.evaluate(()=>window.p5Manual());
    await page.locator('#bankBuilderBanca').selectOption('b:fgv');
    assert((await page.locator('#bankAllQtyLabel').innerText()).includes('(238)'));
    await page.locator('#btnGenerateFromBank').click();
    const mixed=(await page.evaluate(()=>window.p78State())).active;
    assert.equal(mixed.questions.length,238);assert.equal(new Set(mixed.questions.map(q=>q.bankId)).size,238);
    assert(mixed.questions.some(q=>q.bankId==='large-0'));assert(mixed.questions.some(q=>q.bankId==='large-1'));
    await page.evaluate(()=>window.p5Large());await page.locator('#btnBankAllOrigins').click();
    await page.locator('#bankBuilderBanca').selectOption('');
    await page.locator('#bankAllQty').check();
    assert((await page.locator('#bankAllQtyLabel').innerText()).includes('(474)'));
    await page.locator('#btnGenerateFromBank').click();
    const large=(await page.evaluate(()=>window.p78State())).active;
    assert.equal(large.questions.length,474);assert.equal(new Set(large.questions.map(q=>q.bankId)).size,474);
    console.log('P5 desktop all 474 unique questions PASS');
   }
   assert.deepEqual(errors,[]);await ctx.close();
  }
 }finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
