const fs=require('node:fs');
const assert=require('node:assert/strict');
const {chromium}=require('playwright');
const html=fs.readFileSync('public/index.html','utf8'),core=fs.readFileSync('public/sync-core.js','utf8');
const init='    loadDb();\n  })();';
assert.equal(html.split(init).length,2);
const fixture=html.replace(init,`
    $('authGate').classList.add('hidden');
    document.querySelector('.app-shell').classList.remove('hidden');
    const today=startOfLocalDay(Date.now());
    const tomorrow=new Date(today);tomorrow.setDate(tomorrow.getDate()+1);
    const statement='Questão sintética <img src=x onerror="window.calendarAttack=1"> ' + 'Texto longo e detalhado. '.repeat(20)+' FIM-DO-ENUNCIADO';
    const make=(id,origin,banca,enunciado)=>({bankId:id,id,origin,banca,topico:'Tema & teste',dificuldade:'Difícil',enunciado,alternativas:{A:'A <scr'+'ipt>window.calendarAttack=1</scr'+'ipt>',B:'Resposta B',C:'Resposta C',D:'Resposta D',E:'Resposta E'},gabarito:'B',comentario:'Comentário integral <img src=x onerror=window.calendarAttack=1>',pegadinha_fgv:'Atenção & referência',refs:['Fonte 1','Fonte 2']});
    db.bank=[make('a','Material A','FGV',statement),make('b','Material A','Autoral','Questão vencida'),make('c','__proto__','','Questão futura'),make('d','Material B','Autoral','Outra questão de hoje')];
    db.srs={};
    db.bank.forEach((q,i)=>{db.srs[normalizeKey(q.enunciado)]={nextReviewAt:i===2?tomorrow.getTime():today-i*86400000,mastered:false,wrongCount:i+1,reviewsDone:0,streak:0};});
    window.calendarState=()=>JSON.parse(JSON.stringify({srs:db.srs,bankStudy:db.bankStudy,studyEvents:db.studyEvents,history:db.history,activeExam:db.activeExam}));
    window.calendarDates={today:localDateKey(today),tomorrow:localDateKey(tomorrow.getTime())};
    showView('plan');bindCalendarEvents();
  })();`);
(async()=>{
 const browser=await chromium.launch({...(process.env.CHROMIUM_PATH?{executablePath:process.env.CHROMIUM_PATH}:{}),headless:true,args:['--no-sandbox']});
 try {
 for(const width of [320,390,768,1024,1280,1920]){
  const ctx=await browser.newContext({viewport:{width,height:900}});
  const page=await ctx.newPage();
  const errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.route('**/*',route=>{const url=route.request().url();if(url==='http://estudo.test/')return route.fulfill({contentType:'text/html',body:fixture});if(url==='http://estudo.test/sync-core.js')return route.fulfill({contentType:'application/javascript',body:core});if(url==='http://estudo.test/config.js')return route.fulfill({contentType:'application/javascript',body:'window.ESTUDO_CONFIG={};'});return route.abort();});
  await page.goto('http://estudo.test/');
  const dates=await page.evaluate(()=>window.calendarDates);
  const before=await page.evaluate(()=>window.calendarState());
  const cards=page.locator('.calendar-review-card');
  assert.equal(await cards.count(),3);
  const groups=page.locator('.calendar-review-group');
  assert.equal(await groups.count(),2);
  assert.equal(await groups.locator('[open]').count(),0);
  assert.equal(await page.locator('.calendar-review-group[open]').count(),0);
  const groupA=page.locator('.calendar-review-group[data-material="Material A"]');
  const groupB=page.locator('.calendar-review-group[data-material="Material B"]');
  assert(await groupA.locator('.calendar-review-card').first().isHidden());
  await groupA.locator(':scope > summary').focus();await page.keyboard.press('Enter');
  assert(await groupA.locator('.calendar-review-card').first().isVisible());
  await groupB.locator(':scope > summary').click();
  assert.equal(await page.locator('.calendar-review-group[open]').count(),2);
  assert(await groupB.locator('.calendar-review-card').first().isVisible());
  const long=cards.filter({hasText:'FGV'});
  const summary=long.locator(':scope > summary'),body=long.locator('.bank-explorer-question-body'),answer=long.locator('.calendar-review-answer');
  assert(await body.isHidden());
  await summary.focus();await page.keyboard.press('Enter');
  assert(await body.isVisible());
  assert((await body.locator('.bank-explorer-statement').innerText()).includes('FIM-DO-ENUNCIADO'));
  assert.equal(await body.locator('.bank-explorer-option').count(),5);
  assert(await answer.locator('.bank-explorer-feedback').isHidden());
  await answer.locator('summary').focus();await page.keyboard.press('Space');
  assert(await answer.locator('.bank-explorer-feedback').isVisible());
  assert((await answer.locator('.bank-explorer-feedback').innerText()).includes('Gabarito: B'));
  assert((await answer.locator('.bank-explorer-feedback').innerText()).includes('Fonte 1 · Fonte 2'));
  assert.equal(await body.locator('script,img').count(),0);
  assert.equal(await page.evaluate(()=>window.calendarAttack),undefined);
  for(const theme of ['light','dark']){
   if(await page.locator('html').getAttribute('data-theme')!==theme)await page.locator('#btnTheme').click();
   const dims=await long.evaluate(e=>({r:e.getBoundingClientRect().right,l:e.getBoundingClientRect().left,w:innerWidth,scroll:e.scrollWidth,client:e.clientWidth}));
   assert(dims.r<=dims.w+1&&dims.l>=0&&dims.scroll<=dims.client+1,width+' '+theme+' calendar card overflow '+JSON.stringify(dims));
  }
  await answer.locator('summary').click();assert(await answer.locator('.bank-explorer-feedback').isHidden());
  await summary.click();assert(await body.isHidden());
  await groupA.locator(':scope > summary').click();
  assert(await groupA.locator('.calendar-review-card').first().isHidden());
  assert(await groupB.locator('.calendar-review-card').first().isVisible());
  await page.locator('[data-calendar-day="'+dates.tomorrow+'"]').click();
  assert.equal(await cards.count(),1);
  assert.equal(await page.locator('.calendar-review-group[open]').count(),0);
  assert((await page.locator('.calendar-review-group').innerText()).includes('__proto__'));
  assert.equal(await page.locator('#btnCalendarReviewNow').count(),0);
  await page.locator('[data-calendar-nav="today"]').click();
  assert.equal(await cards.count(),3);
  assert.equal(await page.locator('.calendar-review-group[open]').count(),0);
  assert(await page.locator('#btnCalendarReviewNow').isVisible());
  assert.deepEqual(await page.evaluate(()=>window.calendarState()),before);
  // Existing calendar action still starts only today's due batch.
  await page.locator('#btnCalendarReviewNow').click();
  const state=await page.evaluate(()=>window.calendarState());
  assert.equal(state.activeExam.questions.length,3);
  assert.equal(state.activeExam.mode,'estudo');
  assert.deepEqual(state.srs,before.srs);
  assert.deepEqual(errors,[]);
  console.log('UX-014/015',width,'independent material disclosure, keyboard, full text, hidden answer, safe HTML, day grouping, no SRS mutation, review action PASS');
  await ctx.close();
 }
 }finally{await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});

