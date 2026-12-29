const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const app=fs.readFileSync('public/index.html','utf8');
const slice=(a,b)=>{const i=app.indexOf(a),j=app.indexOf(b,i);assert(i>=0&&j>i);return app.slice(i,j)};
const Q=(extra={})=>({enunciado:'Enunciado',topico:'Tópico',dificuldade:'Difícil',origin:'Material A',alternativas:{A:'A',B:'B',C:'C',D:'D',E:'E'},gabarito:'A',...extra});
const host={innerHTML:''};const selector={value:''};const materialChecks=[{checked:true,value:'Material A'}];
const c=vm.createContext({LETTERS:['A','B','C','D','E'],db:{bank:[],bankStudy:{favorites:{},review:{},consulted:{}},history:[]},bankExplorerSearch:'',bankExplorerTopic:'',bankExplorerDifficulty:'',bankExplorerBanca:'',bankExplorerPersonalFilter:'',bankManualSelection:new Set(),bankQuestionSearchCache:new WeakMap(),bankStudyQuestionKey:q=>q.bankId,shuffleArray:a=>a.slice().reverse(),loadLibrary:{lastOutcome:'remote'},$:(id)=>id==='homeRecentMaterials'?host:id==='bankSmartFilter'?{value:'all'}:selector,document:{querySelectorAll:()=>materialChecks}});
vm.runInContext(slice('    function escapeHtml(', '    function renderParagraphs(')+slice('    function normalizeKey(', '    // Resolve a origem')+slice('    function sanitizeQuestion(', '    function normalizeBankStudyState(')+slice('    function normalizeDifficulty(', '// ==================== MODAL DE CONFIRMAÇÃO')+slice('    function cloneQuestion(', '    function injectShuffleAltsControls(')+slice('    function getFilteredBankPool(', '    function updateBankPoolSummary(')+slice('    function getBankQuestionSearchText(', '    function renderBankOriginQuestions(')+slice('    function getRecentLibraryMaterials(', '    function renderHomeDashboard('),c);
const plain=x=>JSON.parse(JSON.stringify(x));
const parse=x=>c.parseAndValidateJson(JSON.stringify(x),'').questions;
test('P7 import array, root default, per-question override, authoral explicit and legacy absent',()=>{
 const rows=parse({titulo:'Lote',banca:'  fgv ',questoes:[Q(),Q({banca:'  AUTORAL '}),Q({banca:'Cebraspe'})]});
 assert.deepEqual(Array.from(rows,q=>q.banca),['fgv','Autoral','Cebraspe']);
 assert(!Object.hasOwn(parse([Q()])[0],'banca'));assert.equal(parse({bank:[Q({banca:'FCC'})]})[0].banca,'FCC');
 assert.throws(()=>parse([Q({banca:{name:'FGV'}})]),/Banca deve ser um texto/);
 assert.throws(()=>parse([Q({banca:'X'.repeat(121)})]),/120/);
});
test('P7 optional classification distinct from origin and unknown; case and accents normalized only for filtering',()=>{
 assert.equal(c.questionBancaLabel(Q({origin:'FGV',pegadinha_fgv:'FGV'})),'Sem banca informada');
 assert.equal(c.questionBancaKey(Q({banca:' FGV '})),'b:fgv');
 assert.equal(c.questionBancaKey(Q({banca:'Bânca Única'})),c.questionBancaKey(Q({banca:'BANCA UNICA'})));
 assert.equal(c.questionBancaKey(Q({banca:'Sem banca informada'})),'b:sem banca informada');
 assert.equal(c.questionBancaKey(Q()),'sem-banca');
 assert(!c.questionMatchesBanca(Q(),'b:autoral'));assert(c.questionMatchesBanca(Q({banca:'Autoral'}),'b:autoral'));
});
test('P7 options de-duplicate case/accent, escape special text, preserve unavailable selected filter',()=>{
 const out=c.bancaFilterOptions([Q({banca:'FGV'}),Q({banca:'fgv'}),Q({banca:'<img src=x>'}),Q(),Q({banca:'Autoral'})],'b:removed');
 assert.equal((out.match(/value="b:fgv"/g)||[]).length,1);assert(out.includes('&lt;img'));assert(!out.includes('<img'));assert(out.includes('value="b:removed" selected'));assert(out.includes('Sem banca informada'));
});
test('P7 clone, normalization and JSON roundtrip preserve explicit banca without modifying historical question',()=>{
 const q=Q({bankId:'q',banca:'FGV'}),before=JSON.stringify(q);
 const clone=c.cloneQuestion(q,true);assert.equal(clone.banca,'FGV');assert.equal(clone.alternativas[clone.gabarito],'A');
 const record=c.ensureRecordSchema({id:'record',questions:[clone,Q()],answers:{0:clone.gabarito}});
 const restored=c.ensureRecordSchema(JSON.parse(JSON.stringify(record)));
 assert.equal(restored.questions[0].banca,'FGV');assert(!Object.hasOwn(restored.questions[1],'banca'));assert.equal(JSON.stringify(q),before);
});
test('P7 explorer search and material/topic/difficulty/banca intersection; unknown is not Autoral',()=>{
 const rows=[Q({bankId:'1',banca:'FGV'}),Q({bankId:'2',banca:'fgv',origin:'Material B'}),Q({bankId:'3',banca:'Autoral'}),Q({bankId:'4'})];
 c.db.bank=rows;c.bankExplorerBanca='b:fgv';assert.deepEqual(Array.from(c.getBankExplorerQuestions('Material A'),q=>q.bankId),['1']);
 c.bankExplorerBanca='sem-banca';assert.deepEqual(Array.from(c.getBankExplorerQuestions(null),q=>q.bankId),['4']);
 c.bankExplorerBanca='';c.bankExplorerSearch='autoral';assert.deepEqual(Array.from(c.getBankExplorerQuestions(null),q=>q.bankId),['3']);
 c.bankExplorerSearch='';c.bankExplorerDifficulty='Cirúrgica';assert.equal(c.getBankExplorerQuestions(null).length,0);c.bankExplorerDifficulty='';
});
test('P7 builder automatic pool applies banca and origin without changing manual inclusion rule',()=>{
 const rows=[Q({bankId:'1',banca:'FGV'}),Q({bankId:'2',banca:'FGV',origin:'Material B'}),Q({bankId:'3',banca:'Autoral'}),Q({bankId:'4'})];c.db.bank=rows;
 selector.value='b:fgv';assert.deepEqual(Array.from(c.getFilteredBankPool(),q=>q.bankId),['1']);
 selector.value='sem-banca';assert.deepEqual(Array.from(c.getFilteredBankPool(),q=>q.bankId),['4']);
 selector.value='';assert.deepEqual(Array.from(c.getFilteredBankPool(),q=>q.bankId),['1','3','4']);
 assert.match(app,/const selectedManually = uniqueBankQuestions\(db\.bank\.filter\(q => bankManualSelection\.has\(bankStudyQuestionKey\(q\)\)\)\)/);
});
test('P8 recent materials aggregate lotes, count total vs new, exclude future, missing and invalid dates',()=>{
 const now=Date.parse('2026-12-29T12:00:00Z');const rows=[Q({origin:'A - Lote 1',addedAt:'2026-12-29T11:00:00Z'}),Q({origin:'A - Lote 2',addedAt:'2026-11-29T12:00:00Z'}),Q({origin:'A',addedAt:'2026-10-01T00:00:00Z'}),Q({origin:'B',addedAt:'2026-12-27T00:00:00Z'}),Q({origin:'C',addedAt:'2026-12-30T00:00:00Z'}),Q({origin:'D'}),Q({origin:'E',addedAt:'invalid'}),Q({origin:'F',addedAt:'12'})];
 const before=JSON.stringify(rows);assert.deepEqual(plain(c.getRecentLibraryMaterials(rows,now)).map(m=>[m.name,m.recent,m.total]),[['A',2,3],['B',1,1]]);assert.equal(JSON.stringify(rows),before);
});
test('P8 panel escape, max five, cache notice and empty/degraded states',()=>{
 const date=new Date(Date.now()-1000).toISOString();c.db.bank=Array.from({length:6},(_,i)=>Q({origin:i===0?'<img src=x>':'Material '+i,addedAt:date}));c.loadLibrary.lastOutcome='cache';c.renderHomeRecentMaterials();
 assert.equal((host.innerHTML.match(/data-home-recent-origin=/g)||[]).length,5);assert(host.innerHTML.includes('5 de 6'));assert(host.innerHTML.includes('cache'));assert(!host.innerHTML.includes('<img'));
 c.db.bank=[];c.loadLibrary.lastOutcome='degraded';c.renderHomeRecentMaterials();assert(host.innerHTML.includes('indisponível'));
 c.db.bank=[Q()];c.loadLibrary.lastOutcome='remote';c.renderHomeRecentMaterials();assert(host.innerHTML.includes('Nenhuma adição com data registrada'));
});
test('P8 no fabrication of addedAt from remote edit/loading time; actual publication still records date',()=>{
 const loader=slice('    async function loadLibrary(', '    async function loadAdminStatus(');
 assert(!/addedAt\s*:\s*.*new Date\(/.test(loader));assert(!/addedAt\s*:\s*.*updated_at/.test(loader));
 assert.match(app,/addedAt: raw\.addedAt \|\| new Date\(\)\.toISOString\(\)/);
 assert.match(app,/addedAt: old\.addedAt/);
});
test('P7 actual edit handler publishes banca and original alternatives, preserves addition time and prior history',async()=>{
 const q=Q({bankId:'a1',banca:'FGV',addedAt:'2026-12-28T12:00:00Z'});
 const fields={editBankId:'a1',editQBanca:'FCC',editQTopic:q.topico,editQDifficulty:q.dificuldade,editQStatement:q.enunciado,editQAltA:'A',editQAltB:'B',editQAltC:'C',editQAltD:'D',editQAltE:'E',editQAnswer:'A',editQTrap:'',editQComment:'Comentário'};
 let published,closed=false;const messages=[];
 const h=vm.createContext({db:{bank:[q],history:[{questions:[{...q}]}]},editingBankQuestionId:'a1',LETTERS:['A','B','C','D','E'],normalizeDifficulty:d=>d,$:id=>({value:fields[id]}),showToast:msg=>messages.push(msg),publishQuestionsToLibrary:async qs=>{published=plain(qs)},loadLibrary:async()=>{},closeEditQuestion:()=>{closed=true},renderBankView:()=>{},renderAdminView:()=>{}});
 vm.runInContext(slice('    function normalizeBancaName(', '    function questionBancaLabel(')+slice('    function sanitizeQuestion(', '    const PLACEHOLDER_Q')+slice('    async function saveEditedBankQuestion(', '    async function deleteEditedBankQuestion('),h);
 await h.saveEditedBankQuestion({preventDefault(){}});
 assert.equal(published[0].banca,'FCC');assert.deepEqual(published[0].alternativas,q.alternativas);assert.equal(published[0].addedAt,q.addedAt);assert.equal(h.db.history[0].questions[0].banca,'FGV');assert(closed);assert(messages.some(m=>m.includes('atualizada')));
 fields.editQBanca='';await h.saveEditedBankQuestion({preventDefault(){}});assert(!Object.hasOwn(published[0],'banca'));assert.equal(h.db.history[0].questions[0].banca,'FGV');
});
