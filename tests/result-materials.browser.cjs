const fs = require('node:fs');
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const html = fs.readFileSync('public/index.html','utf8');
const core = fs.readFileSync('public/sync-core.js','utf8');
const init='    loadDb();\n  })();';
assert.equal(html.split(init).length,2);
const fixture = html.replace(init,`
    // Fixture: all data are synthetic; no authenticated user and no external network.
    $('authGate').classList.add('hidden');
    document.querySelector('.app-shell').classList.remove('hidden');
    const q=(extra={})=>({enunciado:'Questão de teste offline.',alternativas:{A:'Correta',B:'Errada 1',C:'Errada 2',D:'Errada 3',E:'Errada 4'},gabarito:'A',dificuldade:'Difícil',comentario:'Comentário sintético',pegadinha_fgv:'Teste',...extra});
    const longName='Material B — práticas de atuação profissional, atenção integral e organização de serviços e processos de trabalho';
    const questions=Array.from({length:123},(_,i)=>q({origin:i<50?'Material A':longName,topico:i===49?'Singleton de teste':i>=104?'Revisar conteúdo':'Tópico compartilhado'}));
    const answers={},timePerQ={};
    for(let i=0;i<123;i++){if(i!==122)answers[i]=(i<42||i>=50&&i<104)?'A':'B';timePerQ[i]=i<50?10:20;}
    const makeRecord=(id,qs,ans,times)=>ensureRecordSchema({id,title:'Simulado misto — fixture',mode:'estudo',questions:qs,answers:ans,timePerQ:times,elapsedSec:1960,startedAt:'2026-12-29T12:00:00Z',finishedAt:'2026-12-29T12:32:40Z'});
    db.history=[makeRecord('mixed',questions,answers,timePerQ),makeRecord('legacy',[q({origin:'Fonte histórica',topico:'<img src=x onerror=alert(1)>'}),q({bankId:'legacy-id',topico:'Detalhe antigo'}),q({enunciado:'Sem par no banco',topico:'Outro'})],{0:'A',1:'A'},{0:30})];
    db.bank=[q({bankId:'legacy-id',origin:'Fonte recuperada'})];
    window.resultFixtureSnapshot=()=>JSON.stringify(db.history);
    window.showResultFixture=(id)=>{currentResultId=id;showView('results');};
    window.showResultFixture('mixed');
  })();`);

(async()=>{
  const browser=await chromium.launch({...(process.env.CHROMIUM_PATH?{executablePath:process.env.CHROMIUM_PATH}:{}),headless:true,args:['--no-sandbox']});
  try {
    for(const width of [320,360,390,412,768,1280]){
      const ctx=await browser.newContext({viewport:{width,height:900}});
      const page=await ctx.newPage();const errors=[];page.on('pageerror',e=>errors.push(e.message));
      await page.route('**/*',route=>{
        const url=route.request().url();
        if(url==='http://estudo.test/')return route.fulfill({contentType:'text/html',body:fixture});
        if(url==='http://estudo.test/sync-core.js')return route.fulfill({contentType:'application/javascript',body:core});
        if(url==='http://estudo.test/config.js')return route.fulfill({contentType:'application/javascript',body:'window.ESTUDO_CONFIG={};'});
        return route.abort();
      });
      await page.goto('http://estudo.test/');
      const cards=page.locator('#res-tab-overview .res-material-card');
      await cards.first().waitFor();
      const original=await page.evaluate(()=>window.resultFixtureSnapshot());
      assert.equal(await cards.count(),2);
      assert((await page.locator('#resKpis').innerText()).includes('96 acertos • 26 erros • 1 em branco'));
      assert((await cards.first().locator('.res-material-name').innerText()).startsWith('Material B'));
      assert.equal(await cards.first().locator('.res-material-rate').innerText(),'74%');
      assert.equal(await cards.nth(1).locator('.res-material-rate').innerText(),'84%');
      assert((await cards.first().locator('.res-material-counts').innerText()).includes('73'));
      assert((await cards.first().locator('.res-material-foot').innerText()).includes('00:20'));
      assert.equal(await cards.first().locator('.res-topic-list').isVisible(),false);
      for(const theme of ['light','dark']){
        if(await page.locator('html').getAttribute('data-theme')!==theme)await page.locator('#btnTheme').click();
        assert.equal(await page.locator('html').getAttribute('data-theme'),theme);
        const summary=cards.first().locator('summary');
        await summary.focus();await page.keyboard.press('Enter');
        assert.equal(await cards.first().locator('.res-topic-list').isVisible(),true);
        assert((await cards.first().locator('.res-topic-list').innerText()).includes('Revisar conteúdo'));
        const bounds=await page.evaluate(()=>{
          const view=document.querySelector('#res-tab-overview');
          return {w:innerWidth,doc:document.documentElement.scrollWidth,viewRight:view.getBoundingClientRect().right,over:[...view.querySelectorAll('.res-material-card,.res-topic-row,.res-material-head,.res-difficulty-grid')].filter(e=>e.clientWidth>0&&(e.scrollWidth>e.clientWidth+2||e.getBoundingClientRect().right>innerWidth+1)).map(e=>e.className)};
        });
        assert(bounds.doc<=width+1, width+' '+theme+' document '+bounds.doc);assert.deepEqual(bounds.over,[],width+' '+theme+' overflow');
        assert(bounds.viewRight<=width+1);
        await summary.focus();await page.keyboard.press('Space');
        assert.equal(await cards.first().locator('.res-topic-list').isVisible(),false);
        console.log('P2',width,theme,'layout/keyboard PASS');
      }
      await page.locator('#resSubtabs [data-tab="calibration"]').click();
      const calibration=await page.locator('#res-tab-calibration').innerText();
      assert(calibration.includes('Revisar conteúdo'));assert(!calibration.includes('Singleton de teste'));
      await page.locator('#resSubtabs [data-tab="overview"]').click();
      await page.evaluate(()=>window.showResultFixture('legacy'));
      assert.equal(await cards.count(),3);
      const names=await cards.locator('.res-material-name').allTextContents();
      assert(names.includes('Fonte histórica')&&names.includes('Fonte recuperada')&&names.includes('Material sem origem'));
      const recovered=cards.filter({hasText:'Fonte recuperada'});
      assert((await recovered.locator('.res-material-foot').innerText()).includes('recuperada'));
      const historic=cards.filter({hasText:'Fonte histórica'});
      await historic.locator('summary').click();
      assert((await historic.locator('.res-topic-list').innerText()).includes('<img src=x onerror=alert(1)>'));
      assert.equal(await historic.locator('.res-topic-list img').count(),0);
      assert.equal(await page.evaluate(()=>window.resultFixtureSnapshot()),original,'history must remain intact');
      assert.deepEqual(errors,[]);
      console.log('P2',width,'mixed/legacy/calibration/history PASS');
      await ctx.close();
    }
  } finally {await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
