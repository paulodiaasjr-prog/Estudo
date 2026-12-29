const fs=require('node:fs');
const assert=require('node:assert/strict');
const {chromium}=require('playwright');
const html=fs.readFileSync('public/index.html','utf8');
const core=fs.readFileSync('public/sync-core.js','utf8');
const init='    loadDb();\n  })();';
assert.equal(html.split(init).length,2);
const fixture=html.replace(init,`
    // Synthetic identity and local cache only. No auth, client, credentials or remote requests.
    $('authGate').classList.add('hidden');
    document.querySelector('.app-shell').classList.remove('hidden');
    activeUser={id:'p3-fixture-only'}; userStorageKey=STORAGE_KEY+':'+activeUser.id; hydratedUserId=activeUser.id;
    const q=i=>({enunciado:'IDQ-'+String(i+1).padStart(3,'0')+' '+('Texto de questão sintética. '.repeat(18))+'<img src=x onerror=alert(1)>',alternativas:{A:'Resposta correta',B:'Alternativa errada',C:'C',D:'D',E:'E'},gabarito:'A',dificuldade:i%3===0?'Cirúrgica':'Difícil',topico:'Tema '+('muito longo '.repeat(12)),origin:i===122?undefined:i<60?'Material A':'Material B',comentario:'Comentário integral <script>teste</scr'+'ipt>',pegadinha_fgv:'Pegadinha sintética'});
    const questions=Array.from({length:123},(_,i)=>q(i));
    const answers={},certainty={},timePerQ={},flagged={};
    for(let i=0;i<123;i++){if(i!==122)answers[i]=i%4===0?'B':'A';certainty[i]=i%5===1?'Dúvida':i%5===2?'Chute':'Certeza';if(i%7===0)flagged[i]=true;if(i!==122)timePerQ[i]=i;}
    const fresh=ensureRecordSchema({id:'p3-mixed',title:'Revisão sintética',mode:'estudo',questions,answers,certainty,flagged,timePerQ,notes:{0:'\\nNota anterior'},startedAt:'2026-12-29T12:00:00Z',finishedAt:'2026-12-29T12:30:00Z',elapsedSec:1800});
    const saved=readUserCache();
    if(saved?.data)applyLoadedDb(saved.data);else db.history=[fresh];
    db.bank=[];
    window.print=()=>{};
    window.reviewFixtureState=()=>JSON.parse(JSON.stringify(db.history[0]));
    window.reviewFixtureCache=()=>readUserCache()?.data?.history?.[0];
    window.reviewFixtureActive=()=>db.activeExam?.questions?.map(q=>q.enunciado.slice(0,7));
    window.showReviewFixture=()=>{currentResultId='p3-mixed';showView('results');};
    window.showReviewFixture();
  })();`);
const expectedAll=Array.from({length:123},(_,i)=>i);
const expectedCombined=expectedAll.filter(i=>i===122||i%4===0||i%5===1||i%5===2);
const expectedWrong=expectedAll.filter(i=>i===122||i%4===0);
const idFor=i=>'IDQ-'+String(i+1).padStart(3,'0');

(async()=>{
 const browser=await chromium.launch({...(process.env.CHROMIUM_PATH?{executablePath:process.env.CHROMIUM_PATH}:{}),headless:true,args:['--no-sandbox']});
 try{
 for(const width of [320,360,390,412,768,1280]){
  const ctx=await browser.newContext({viewport:{width,height:900},acceptDownloads:true});
  // All requests resolved locally or blocked, including CDN and any accidental API endpoint.
  await ctx.route('**/*',route=>{const url=route.request().url();
   if(url==='http://estudo.test/')return route.fulfill({contentType:'text/html',body:fixture});
   if(url==='http://estudo.test/sync-core.js')return route.fulfill({contentType:'application/javascript',body:core});
   if(url==='http://estudo.test/config.js')return route.fulfill({contentType:'application/javascript',body:'window.ESTUDO_CONFIG={};'});
   return route.abort();});
  const page=await ctx.newPage(),errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.goto('http://estudo.test/');
  assert.deepEqual(errors,[], 'fixture initialization');
  assert.equal(await page.evaluate(()=>typeof window.reviewFixtureState),'function');
  const tab=page.locator('#resSubtabs [data-tab="review"]');
  const cards=page.locator('#revList .rev-card');
  await tab.click();await cards.first().waitFor();
  const original=await page.evaluate(()=>window.reviewFixtureState());
  assert.equal(await cards.count(),10);
  assert.equal(await page.locator('#revList details[open]').count(),0);
  assert.equal(await page.locator('#revList textarea').count(),0);
  assert((await page.locator('#revStatus').innerText()).includes('123 de 123'));
  for(const theme of ['light','dark']){
   if(await page.locator('html').getAttribute('data-theme')!==theme)await page.locator('#btnTheme').click();
   assert.equal(await page.locator('html').getAttribute('data-theme'),theme);
   const sum=cards.first().locator('summary');await sum.focus();await page.keyboard.press('Enter');
   const note=cards.first().locator('textarea');await note.waitFor({state:'visible'});
   assert.equal(await note.inputValue(),'\nNota anterior');assert((await cards.first().locator('.rev-detail').innerText()).includes('Gabarito: A'));
   assert.equal(await cards.first().locator('.rev-detail img,.rev-detail script').count(),0);
   const dims=await page.evaluate(()=>({doc:document.documentElement.scrollWidth,overs:[...document.querySelectorAll('#res-tab-review .rev-card,#res-tab-review .rev-fields,#res-tab-review .rev-detail,#res-tab-review .rev-head,#res-tab-review .rev-filter-group')].filter(e=>e.clientWidth>0&&(e.scrollWidth>e.clientWidth+2||e.getBoundingClientRect().right>innerWidth+1)).map(e=>e.className)}));
   assert(dims.doc<=width+1,width+' '+theme+' overflow '+dims.doc);assert.deepEqual(dims.overs,[],width+' '+theme);
   await sum.focus();await page.keyboard.press('Space');assert.equal(await note.isVisible(),false);
   console.log('P3',width,theme,'layout/keyboard PASS');
  }
  await page.locator('#resSubtabs [data-tab="export"]').click();
  for(const theme of ['light','dark']){
   if(await page.locator('html').getAttribute('data-theme')!==theme)await page.locator('#btnTheme').click();
   assert.equal(await page.locator('#btnPrintPdf').count(),1);
   assert.equal(await page.locator('#btnExportAnki').count(),1);
   assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
   console.log('P4',width,theme,'unified export layout PASS');
  }
  await page.locator('#resSubtabs [data-tab="review"]').click();
  const gather=async filter=>{
   await page.locator('#revFilter').selectOption(filter);
   const found=[];
   while(true){
    assert.equal(await page.locator('#revList details[open]').count(),0);
    found.push(...await cards.evaluateAll(els=>els.map(el=>Number(el.dataset.reviewIndex))));
    if(!await page.locator('#revNext').isVisible()||await page.locator('#revNext').isDisabled())break;
    await page.locator('#revNext').click();
    assert.equal(await page.locator('#revStatus').evaluate(e=>e===document.activeElement),true);
   }
   return found;
  };
  // Exhaustive full/combined/wrong pages at desktop, plus paging/filter reset at every width.
  if(width===1280){assert.deepEqual(await gather('all'),expectedAll);assert.deepEqual(await gather('wrong_guess'),expectedCombined);assert.deepEqual(await gather('wrong'),expectedWrong);}
  await page.locator('#revFilter').selectOption('all');
  await page.locator('#revNext').click();
  assert.equal(await cards.first().getAttribute('data-review-index'),'10');
  await page.locator('#revFilter').selectOption('wrong_guess');
  assert.equal(await cards.first().getAttribute('data-review-index'),String(expectedCombined[0]));
  assert((await page.locator('#revStatus').innerText()).includes(expectedCombined.length+' de 123'));
  await page.locator('#revFilter').selectOption('Intermediária');
  assert.equal(await cards.count(),0);assert(await page.locator('#revPagination').isHidden());assert((await page.locator('#revStatus').innerText()).includes('Nenhuma questão'));
  await page.locator('#revFilter').selectOption('all');
  // Real input/change handlers and writeLocalNow/readUserCache in offline synthetic context.
  await ctx.setOffline(true);
  const noteText='\nRevisar <evento> e alternativas — '+width;
  await cards.first().locator('summary').click();
  await cards.first().locator('textarea').fill(noteText);
  await cards.first().locator('select.rev-cause').selectOption('Leitura/Atenção');
  await page.locator('#revNext').click();
  await page.locator('#revPrev').click();
  await cards.first().locator('summary').click();
  assert.equal(await cards.first().locator('textarea').inputValue(),noteText);
  assert.equal(await cards.first().locator('select.rev-cause').inputValue(),'Leitura/Atenção');
  await page.locator('#revFilter').selectOption('wrong_guess');
  await cards.first().locator('summary').click();assert.equal(await cards.first().locator('textarea').inputValue(),noteText);
  await page.waitForFunction(note=>window.reviewFixtureCache()?.notes?.[0]===note,noteText);
  const updated=await page.evaluate(()=>window.reviewFixtureState());
  assert.deepEqual(updated.questions,original.questions);assert.deepEqual(updated.answers,original.answers);
  assert.deepEqual(updated.certainty,original.certainty);assert.deepEqual(updated.flagged,original.flagged);
  assert.deepEqual(updated.notes,{0:noteText});assert.deepEqual(updated.errorCauses,{0:'Leitura/Atenção'});
  // Re-create page with genuine persisted synthetic cache. Close old page before reconnecting.
  await page.close();await ctx.setOffline(false);
  const reload=await ctx.newPage();reload.on('pageerror',e=>errors.push(e.message));await reload.goto('http://estudo.test/');
  await reload.locator('#resSubtabs [data-tab="review"]').click();
  await reload.locator('#revList .rev-card').first().locator('summary').click();
  assert.equal(await reload.locator('#revNote-0').inputValue(),noteText);assert.equal(await reload.locator('#revCause-0').inputValue(),'Leitura/Atenção');
  assert.deepEqual(await reload.evaluate(()=>window.reviewFixtureState()),updated);
  if(width===1280){
   await reload.locator('#revFilter').selectOption('wrong_guess');
   while(await reload.locator('#revNext').isVisible()&&!await reload.locator('#revNext').isDisabled())await reload.locator('#revNext').click();
   const blank=reload.locator('[data-review-index="122"]');assert((await blank.locator('summary').innerText()).includes('Em branco'));assert((await blank.locator('summary').innerText()).includes('Tempo: —'));
   await blank.locator('summary').click();await blank.locator('textarea').waitFor({state:'visible'});assert((await blank.locator('.rev-detail').innerText()).includes('Sua resposta: Em branco · Gabarito: A'));
   await reload.locator('#resSubtabs [data-tab="export"]').click();
   for(const preset of ['full','compact']){
    await reload.locator('#pdfPreset').selectOption(preset);
    await reload.locator('#pdfFilter').selectOption('wrong_guess');await reload.locator('#btnPrintPdf').click();
    const nums=await reload.locator('#printArea .print-q .print-meta').allTextContents();
    assert.deepEqual(nums.map(x=>Number(x.match(/Questão (\d+)/)[1])-1),expectedCombined);
    assert(nums.at(-1).includes('Em branco'));
    assert.equal(await reload.locator('#printArea .print-summary').count(),preset==='full'?1:0);
    assert.equal(await reload.locator('#printArea .print-box').filter({hasText:'Comentário:'}).count(),preset==='full'?expectedCombined.length:0);
    assert.equal(await reload.locator('#printArea .print-box').filter({hasText:'Pegadinha FGV:'}).count(),expectedCombined.length);
    assert.equal(await reload.locator('#printArea img,#printArea script').count(),0);
   }
   await reload.locator('#pdfIncTrap').uncheck();assert.equal(await reload.locator('#pdfPreset').inputValue(),'custom');
   await reload.locator('#pdfIncComments').check();await reload.locator('#pdfIncLines').check();await reload.locator('#btnPrintPdf').click();
   assert.equal(await reload.locator('#printArea .print-box').filter({hasText:'Pegadinha FGV:'}).count(),0);
   assert.equal(await reload.locator('#printArea .print-box').filter({hasText:'Comentário:'}).count(),expectedCombined.length);
   assert.equal(await reload.locator('#printArea .print-line').count(),expectedCombined.length*3);
   // Actual Chromium PDF rendering, not only HTML selection.
   const pdf=await reload.pdf({format:'A4',printBackground:true});
   assert(pdf.subarray(0,5).toString()==='%PDF-');
   assert([...pdf.toString('latin1').matchAll(/\/Type\s*\/Page\b/g)].length>1);
   console.log('P4 generated multipage PDF',pdf.length,'bytes PASS');
   await reload.locator('#ankiFilter').selectOption('wrong_guess');const dl=reload.waitForEvent('download');
   await reload.locator('#btnExportAnki').click();const file=await dl;const csv=fs.readFileSync(await file.path(),'utf8');
   assert.deepEqual([...csv.matchAll(/IDQ-\d{3}/g)].map(x=>x[0]),expectedCombined.map(idFor));
   await reload.locator('#btnOpenRedoModal').click();await reload.locator('#btnConfirmRedo').click();
   assert.deepEqual((await reload.evaluate(()=>window.reviewFixtureActive())).sort(),expectedCombined.map(idFor).sort());
   console.log('P3',width,'full pagination, export PDF/CSV and redo equivalence PASS');
  }
  assert.deepEqual(errors,[]);console.log('P3',width,'filter, original indexes, offline local cache and reopen PASS');
  await ctx.close();
 }
 }finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1});
