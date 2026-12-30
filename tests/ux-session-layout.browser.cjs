const fs=require('node:fs');
const assert=require('node:assert/strict');
const {chromium}=require('playwright');
const html=fs.readFileSync('public/index.html','utf8');
const core=fs.readFileSync('public/sync-core.js','utf8');
const init='    loadDb();\n  })();';
assert.equal(html.split(init).length,2);
const fixture=html.replace(init,`
    // Test-only offline fixture: no user, no remote auth or writes.
    $('authGate').classList.add('hidden');
    document.querySelector('.app-shell').classList.remove('hidden');
    const qs=Array.from({length:123},(_,i)=>({id:i+1,topico:'Reforma psiquiátrica, PTS, marcadores sociais e direitos humanos',dificuldade:'Difícil',enunciado:'Questão de teste local. Selecione a alternativa correta.',alternativas:{A:'Alternativa A',B:'Alternativa B',C:'Alternativa C',D:'Alternativa D',E:'Alternativa E'},gabarito:'B',comentario:'Comentário de teste.',pegadinha_fgv:'Teste'}));
    window.testExam=(mode='estudo',hideDifficulty=false)=>{
      db.activeExam=null;
      startExam('Simulado Aleatório do Banco',qs,{mode,hideDifficulty,timerType:mode==='prova'?'down':'up'});
      db.activeExam.currentIndex=7;
      db.activeExam.elapsedSec=710;
      for(let i=0;i<7;i++)db.activeExam.answers[i]='B';
      renderExamQuestion();
    };
    window.p9Prepare=()=>{
      activeUser={id:'p9-fixture-only'};userStorageKey=STORAGE_KEY+':'+activeUser.id;hydratedUserId=activeUser.id;
      window.print=()=>{};
    };
    window.p9State=()=>JSON.parse(JSON.stringify(db.activeExam));
    window.p9Cached=()=>readUserCache()?.data?.activeExam;
    window.p9Reload=()=>{const saved=readUserCache();if(!saved?.data)throw Error('missing synthetic cache');applyLoadedDb(saved.data);showView('exam');startTimer();};
    window.p9History=()=>JSON.parse(JSON.stringify(db.history));
    window.testExam();
  })();`);
(async()=>{
const browser=await chromium.launch({...(process.env.CHROMIUM_PATH?{executablePath:process.env.CHROMIUM_PATH}:{}),headless:true,args:['--no-sandbox']});
try{
for(const width of [320,360,390,412,768,1280]){
 const ctx=await browser.newContext({viewport:{width,height:900}});
 const page=await ctx.newPage();
 const errors=[];page.on('pageerror',e=>errors.push(e.message));
 await page.route('**/*',route=>{const url=route.request().url();if(url==='http://estudo.test/')return route.fulfill({contentType:'text/html',body:fixture});if(url==='http://estudo.test/sync-core.js')return route.fulfill({contentType:'application/javascript',body:core});if(url==='http://estudo.test/config.js')return route.fulfill({contentType:'application/javascript',body:'window.ESTUDO_CONFIG={};'});return route.abort();});
 await page.goto('http://estudo.test/');
 await page.locator('#qCounter').waitFor();
 for(const theme of ['light','dark']){
  await page.locator('#btnTheme').click();
  assert.equal(await page.locator('html').getAttribute('data-theme'),theme);
  const dims=await page.evaluate(()=>{
    const r=id=>{const e=document.getElementById(id),b=e.getBoundingClientRect();return {x:b.x,y:b.y,w:b.width,h:b.height,right:b.right,scroll:e.scrollWidth,client:e.clientWidth}};
    const c=[...document.querySelectorAll('.exam-certainty-segments .cert-btn')].map(e=>({y:e.getBoundingClientRect().y,h:e.getBoundingClientRect().height,w:e.getBoundingClientRect().width}));
    return {doc:document.documentElement.scrollWidth,w:innerWidth,time:['examTimer','btnPauseTimer','btnToggleMap'].map(r),footer:['btnPrevQ','btnConfirmStudy','btnNextQ'].map(r),header:['qCounter','qDiffBadge','btnFlagQ'].map(r),card:document.querySelector('.exam-question-card').getBoundingClientRect().right,c};
  });
  const aligned=group=>group.every(e=>Math.abs(e.y-group[0].y)<1);
  assert(aligned(dims.time),width+' timer');assert(aligned(dims.footer),width+' footer');assert(aligned(dims.c),width+' certainty');
  assert(dims.time.every(e=>e.h>=(width<=980?52:36)),width+' time height');assert(dims.c.every(e=>e.h>=(width<=980?46:36)),width+' cert height');
  assert(dims.footer.every(e=>e.right<=width&&e.h>=(width<=980?46:36)),width+' footer overflow');
  assert(dims.card<=width+1,width+' card overflow');
  assert(dims.doc<=width+1,width+' document overflow '+dims.doc);
  const layout=await page.evaluate(()=>({
    top:getComputedStyle(document.querySelector('.exam-topbar')).gridTemplateAreas,
    header:getComputedStyle(document.querySelector('.exam-question-header')).display,
    certainty:getComputedStyle(document.querySelector('.certainty-bar')).display,
    bar:getComputedStyle(document.querySelector('#view-exam')).backgroundColor,
    card:document.querySelector('.exam-question-card').getBoundingClientRect().right,
    footerRight:document.querySelector('#btnNextQ').getBoundingClientRect().right,
    headHeight:document.querySelector('.exam-topbar').getBoundingClientRect().height
  }));
  if(width>980){assert(layout.top.includes('status progress performance'));assert(layout.headHeight<115,'compact desktop header '+layout.headHeight);assert(await page.locator('#btnStudyPerformanceToggle').isVisible());assert(await page.locator('#studyLivePerformance').isHidden());assert.equal(layout.header,'contents');assert.equal(layout.certainty,'flex');assert.equal(layout.bar,'rgba(0, 0, 0, 0)');}
  else {assert.equal(layout.header,'flex');assert.equal(layout.certainty,'grid');assert(await page.locator('#btnStudyPerformanceToggle').isHidden());assert(await page.locator('#studyLivePerformance').isVisible());}
  assert(layout.footerRight<=layout.card+1,width+' footer extends card');
  console.log(width,theme,'header',dims.header.map(e=>Math.round(e.y)).join('/'),'PASS');

 }
 // UX-017: desktop metrics open without expanding the document, close with Escape.
 if(width>980){
   const toggle=page.locator('#btnStudyPerformanceToggle');
   const before=(await page.locator('.exam-question-card').boundingBox()).y;
   await toggle.focus();await page.keyboard.press('Enter');
   assert.equal(await toggle.getAttribute('aria-expanded'),'true');
   assert(await page.locator('#studyLivePerformance').isVisible());
   assert(Math.abs((await page.locator('.exam-question-card').boundingBox()).y-before)<1);
   await page.keyboard.press('Escape');
   assert.equal(await toggle.getAttribute('aria-expanded'),'false');
   assert(await page.locator('#studyLivePerformance').isHidden());
   assert(await toggle.evaluate(e=>document.activeElement===e));
 }
 // Actual handlers, synthetic data only; no auth or network.
 await page.locator('#btnPauseTimer').click();assert.equal(await page.locator('#btnPauseTimer').getAttribute('aria-pressed'),'true');
 await page.locator('[data-alt="B"]').click();await page.keyboard.press('x');
 assert.equal(await page.locator('[data-cert="Dúvida"]').getAttribute('aria-pressed'),'true');
 assert.equal(await page.locator('#examProgress').evaluate(e=>e.value),8);
 await page.locator('#btnFlagQ').click();assert.equal(await page.locator('#btnFlagQ').getAttribute('aria-pressed'),'true');
 assert((await page.locator('#studyLiveStats').innerText()).includes('0/123 confirmadas'));
 await page.locator('#btnConfirmStudy').click();assert((await page.locator('#studyResultBanner').innerText()).includes('Resposta correta'));
 assert((await page.locator('#studyLiveStats').innerText()).includes('100% de acerto'));
 assert((await page.locator('#studyLiveStats').innerText()).includes('1/123 confirmadas'));
 assert((await page.locator('#studyLiveStats').innerText()).includes('1 acertos com chute/dúvida'));
 await page.locator('#btnNextQ').click();assert.equal(await page.locator('#qCounter').innerText(),'Questão 9 de 123');
 await page.locator('#btnPrevQ').click();assert.equal(await page.locator('#btnFlagQ').getAttribute('aria-pressed'),'true');
 // UX-016: explicit close, expanded reading area, keyboard reopening, then navigation.
 const mapToggle=page.locator('#btnToggleMap');
 if(width<=980)await mapToggle.click();
 assert.equal(await mapToggle.getAttribute('aria-expanded'),'true');
 const cardWidth=(await page.locator('.exam-question-card').boundingBox()).width;
 await page.locator('#btnCloseMap').focus();await page.keyboard.press('Enter');
 assert.equal(await mapToggle.getAttribute('aria-expanded'),'false');
 assert(await mapToggle.evaluate(e=>document.activeElement===e));
 assert(await page.locator('#navSidebar').evaluate(e=>e.inert));
 if(width>980){assert(await page.locator('#examShell').evaluate(e=>e.classList.contains('map-collapsed')));assert((await page.locator('.exam-question-card').boundingBox()).width>cardWidth);}
 else assert(await page.locator('#mapBackdrop').isHidden());
 await page.keyboard.press('m');
 assert.equal(await mapToggle.getAttribute('aria-expanded'),'true');
 assert(!await page.locator('#navSidebar').evaluate(e=>e.inert));
 await page.locator('[data-jump="9"]').click();
 assert.equal(await page.locator('#qCounter').innerText(),'Questão 10 de 123');
 await page.locator('#btnFinishExam').click();
 assert(await page.locator('#confirmModal').isVisible());
 await page.locator('#btnConfirmCancel').click();
 await page.locator('#btnInterruptExam').click();
 await page.locator('[data-resume-saved-exam]').first().click();
 assert.equal(await page.locator('#qCounter').innerText(),'Questão 10 de 123');
 assert((await page.locator('#studyLiveStats').innerText()).includes('1/123 confirmadas'));
 await page.evaluate(()=>window.testExam('prova',true));
 assert(await page.locator('#studyLivePerformance').isHidden());
 assert(await page.locator('#btnStudyPerformanceToggle').isHidden());
 assert.equal(await page.locator('#studyPerformancePercent').textContent(),'');
 assert.equal(await page.locator('#studyLiveStats').textContent(),'');
 assert.equal(await page.locator('#btnPauseTimer').isVisible(),false);
 assert.equal(await page.locator('#qDiffBadge').isVisible(),false);
 assert.equal(await page.locator('#btnConfirmStudy').isVisible(),false);
 console.log('P6',width,'confirmed only, resume, prova isolation PASS');
 // P9 actual modal/handlers with exclusive synthetic identity and no external transport.
 await page.evaluate(()=>window.p9Prepare());
 const before=await page.evaluate(()=>window.p9State());
 await page.locator('#btnSwitchExamMode').click();
 assert((await page.locator('#confirmMessage').innerText()).includes('mista'));
 await page.locator('#btnConfirmCancel').click();
 assert.equal(await page.locator('#btnSwitchExamMode').evaluate(e=>document.activeElement===e),true);
 const cancelled=await page.evaluate(()=>window.p9State());
 assert.equal(cancelled.mode,'prova');assert(!Object.hasOwn(cancelled,'modeTransitions'));assert.deepEqual(cancelled.answers,before.answers);
 await page.locator('#btnSwitchExamMode').click();await page.locator('#btnConfirmOk').click();
 assert((await page.locator('#examModeLabel').innerText()).includes('Sessão mista · Modo Estudo'));
 assert((await page.locator('#studyLiveStats').innerText()).includes('0/123 confirmadas'));
 assert(await page.locator('#btnPauseTimer').isVisible());assert.equal(await page.locator('#studyResultBanner').textContent(),'');
 await page.locator('[data-alt="B"]').click();await page.locator('#btnConfirmStudy').click();
 await page.locator('#studyPersonalNote').fill('Nota sintética de alternância');
 assert((await page.locator('#studyLiveStats').innerText()).includes('1/123 confirmadas'));
 const confirmed=await page.evaluate(()=>window.p9State());
 await page.locator('#btnPauseTimer').click();assert.equal(await page.locator('#btnPauseTimer').getAttribute('aria-pressed'),'true');
 await page.locator('#btnSwitchExamMode').click();await page.locator('#btnConfirmOk').click();
 assert((await page.locator('#examModeLabel').innerText()).includes('Sessão mista · Modo Prova'));
 assert(await page.locator('#studyLivePerformance').isHidden());assert.equal(await page.locator('#studyLiveStats').textContent(),'');
 assert.equal(await page.locator('#studyResultBanner').textContent(),'');assert.equal(await page.locator('#studyComment').textContent(),'');
 assert(await page.locator('#studyLockedNotice').isVisible());assert(await page.locator('[data-alt="B"]').isDisabled());
 assert.equal(await page.locator('#qAlts .correct,#qAlts .wrong').count(),0);
 await page.keyboard.press('A');await page.keyboard.press('V');
 const mixed=await page.evaluate(()=>window.p9State());assert.equal(mixed.modeTransitions.length,2);
 assert.deepEqual(mixed.answers,confirmed.answers);assert.deepEqual(mixed.notes,confirmed.notes);assert.deepEqual(mixed.certainty,confirmed.certainty);
 assert(mixed.elapsedSec>=confirmed.elapsedSec);
 assert(await page.locator('#mapFilter option[value="wrong"]').isDisabled());assert(await page.locator('#mapFilter option[value="Difícil"]').isDisabled());
 const cached=await page.evaluate(()=>window.p9Cached());assert.deepEqual(cached.modeTransitions,mixed.modeTransitions);
 await page.evaluate(()=>window.p9Reload());assert((await page.locator('#examModeLabel').innerText()).includes('Sessão mista · Modo Prova'));
 await page.locator('#btnInterruptExam').click();await page.locator('[data-resume-saved-exam]').first().click();
 assert((await page.locator('#examModeLabel').innerText()).includes('Sessão mista · Modo Prova'));
 assert(await page.locator('[data-alt="B"]').isDisabled());
 await page.locator('#btnSwitchExamMode').click();await page.locator('#btnConfirmOk').click();
 assert.equal(await page.locator('#studyPersonalNote').inputValue(),'Nota sintética de alternância');
 assert((await page.locator('#studyLiveStats').innerText()).includes('1/123 confirmadas'));
 for(const theme of ['light','dark']){
   if(await page.locator('html').getAttribute('data-theme')!==theme)await page.locator('#btnTheme').click();
   assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
   assert((await page.locator('#btnSwitchExamMode').boundingBox()).height>=(width<=980?44:32));
 }
 if(width===1280){
   // Resize with the drawer open: no trapped backdrop or lost answer/position.
   const beforeResize=await page.evaluate(()=>window.p9State());
   await page.setViewportSize({width:390,height:900});
   await page.locator('#btnToggleMap').click();
   assert(await page.locator('#mapBackdrop').isVisible());
   await page.setViewportSize({width:1280,height:900});
   await page.waitForFunction(()=>!document.getElementById('mapBackdrop').classList.contains('open'));
   assert(await page.locator('#mapBackdrop').isHidden());
   for(const w of [981,1024,1200,1440,1920,1280]){
     await page.setViewportSize({width:w,height:900});
     const d=await page.evaluate(()=>{
       const card=document.querySelector('.exam-question-card').getBoundingClientRect();
       const controls=[...document.querySelectorAll('.exam-footer-controls .btn:not(.hidden)')].map(e=>e.getBoundingClientRect().right);
       return {card:card.right,controls,doc:document.documentElement.scrollWidth,width:innerWidth,header:getComputedStyle(document.querySelector('.exam-question-header')).display};
     });
     assert.equal(d.header,'contents');assert(d.doc<=d.width+1,'desktop resize document '+w);
     assert(await page.locator('#btnStudyPerformanceToggle').isVisible());
     assert(d.controls.every(right=>right<=d.card+1),'desktop resize footer '+w);
   }
   const afterResize=await page.evaluate(()=>window.p9State());
   for(const key of ['answers','notes','currentIndex','mode','modeTransitions'])assert.deepEqual(afterResize[key],beforeResize[key]);
   await page.locator('#btnFinishExam').click();await page.locator('#btnConfirmOk').click();
   assert((await page.locator('#resMeta').innerText()).includes('Sessão mista'));
   await page.locator('#resModeHistory summary').click();assert.equal(await page.locator('#resModeHistoryDetail li').count(),3);
   await page.locator('#resSubtabs [data-tab="export"]').click();await page.locator('#btnPrintPdf').click();
   assert((await page.locator('#printArea').textContent()).includes('Sessão mista'));
   const history=await page.evaluate(()=>window.p9History());assert.equal(history.at(-1).modeTransitions.length,3);
 }
 console.log('UX-016/017',width,'map close/reopen, performance disclosure and mode isolation PASS');
 console.log('P9',width,'cancel, bidirectional switch, locked response, cache, resume, layout and mixed label PASS');
 assert.deepEqual(errors,[]);
 console.log(width,'interaction PASS');
 await ctx.close();
}
}finally{await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
