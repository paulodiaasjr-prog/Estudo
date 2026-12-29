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
  assert(dims.time.every(e=>e.h>=52),width+' time height');assert(dims.c.every(e=>e.h>=46),width+' cert height');
  assert(dims.footer.every(e=>e.right<=width&&e.h>=46),width+' footer overflow');
  assert(dims.card<=width+1,width+' card overflow');
  assert(dims.doc<=width+1,width+' document overflow '+dims.doc);
  console.log(width,theme,'header',dims.header.map(e=>Math.round(e.y)).join('/'),'PASS');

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
 await page.locator('#btnToggleMap').click();
 if(width<=980){await page.locator('[data-jump="9"]').click();assert.equal(await page.locator('#qCounter').innerText(),'Questão 10 de 123');}
 else {assert(await page.locator('#examShell').evaluate(e=>e.classList.contains('map-collapsed')));await page.locator('#btnToggleMap').click();await page.locator('[data-jump="9"]').click();}
 await page.locator('#btnFinishExam').click();
 assert(await page.locator('#confirmModal').isVisible());
 await page.locator('#btnConfirmCancel').click();
 await page.locator('#btnInterruptExam').click();
 await page.locator('[data-resume-saved-exam]').first().click();
 assert.equal(await page.locator('#qCounter').innerText(),'Questão 10 de 123');
 assert((await page.locator('#studyLiveStats').innerText()).includes('1/123 confirmadas'));
 await page.evaluate(()=>window.testExam('prova',true));
 assert(await page.locator('#studyLivePerformance').isHidden());
 assert.equal(await page.locator('#studyLiveStats').textContent(),'');
 console.log('P6',width,'confirmed only, resume, prova isolation PASS');
 assert.equal(await page.locator('#btnPauseTimer').isVisible(),false);
 assert.equal(await page.locator('#qDiffBadge').isVisible(),false);
 assert.equal(await page.locator('#btnConfirmStudy').isVisible(),false);
 assert.deepEqual(errors,[]);
 console.log(width,'interaction PASS');
 await ctx.close();
}
}finally{await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
