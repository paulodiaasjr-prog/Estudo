const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const app=fs.readFileSync('public/index.html','utf8');
const slice=(a,b)=>{const i=app.indexOf(a),j=app.indexOf(b,i);assert(i>=0&&j>i);return app.slice(i,j)};
const ctx=vm.createContext({LETTERS:['A','B','C','D','E'],normalizeDifficulty:d=>d});
vm.runInContext(slice('    function escapeHtml(', '    function formatDate(')+slice('    function normalizeOriginName(', '    // Resolve a origem')+slice('    function resultMaterialName(', '    function resultStats(')+slice('    function resultQuestionStatus(', '    function renderResReview('),ctx);
const {resultQuestionStatus,resultQuestionMatches,filterQuestionsForExport,resultReviewPage,resultReviewPreview,renderResultReviewCard,renderResultReviewDetail,buildResultMaterialLookup}=ctx;
const Q=(extra={})=>({enunciado:'Questão',gabarito:'A',alternativas:{A:'A',B:'B',C:'C',D:'D',E:'E'},dificuldade:'Difícil',topico:'Tópico',origin:'Material A',comentario:'Comentário',pegadinha_fgv:'Pegadinha',...extra});
const rec=(questions,extra={})=>({questions,answers:{},certainty:{},flagged:{},timePerQ:{},notes:{},errorCauses:{},...extra});
const indices=items=>Array.from(items,x=>x.idx);
test('P3: all 12 combinations of correct/wrong/blank and certainty; combined union matches redo',()=>{
 const r=rec([]);const expected=[],wrong=[],uncertain=[];
 for(const answer of ['A','B',undefined])for(const cert of ['Certeza','Dúvida','Chute',undefined]){
   const i=r.questions.length;r.questions.push(Q());if(answer!==undefined)r.answers[i]=answer;if(cert!==undefined)r.certainty[i]=cert;
   if(answer!=='A')wrong.push(i);if(cert==='Dúvida'||cert==='Chute')uncertain.push(i);
   if(answer!=='A'||cert==='Dúvida'||cert==='Chute')expected.push(i);
 }
 const snap=JSON.stringify(r);
 assert.deepEqual(indices(filterQuestionsForExport(r,'wrong_guess')),expected);
 assert.deepEqual(indices(filterQuestionsForExport(r,'wrong')),wrong);
 assert.deepEqual(indices(filterQuestionsForExport(r,'uncertain')),uncertain);
 assert.deepEqual(r.questions.map((q,i)=>i).filter(i=>resultQuestionMatches(r,r.questions[i],i,'wrong')||resultQuestionMatches(r,r.questions[i],i,'uncertain')),expected);
 assert.equal(new Set(expected).size,expected.length);assert.equal(JSON.stringify(r),snap);
});
test('P3: statuses separate actual errors from unanswered, including invalid legacy answer',()=>{
 const r=rec([Q(),Q(),Q(),Q()],{answers:{0:'A',1:'B',3:'invalid'}});
 assert.deepEqual(Array.from(r.questions,(q,i)=>{const st=resultQuestionStatus(r,q,i);return [st.answered,st.correct]}),[[true,true],[true,false],[false,false],[false,false]]);
});
test('P3: all legacy filters and individual difficulty share stable index selection',()=>{
 const r=rec([Q(),Q({dificuldade:'Cirúrgica'}),Q({dificuldade:'Intermediária'}),Q()],{flagged:{1:true,3:true}});
 for(const [key,expected] of Object.entries({all:[0,1,2,3],flagged:[1,3],hard_cir:[0,1,3],'Difícil':[0,3],'Cirúrgica':[1],'Intermediária':[2]}))assert.deepEqual(indices(filterQuestionsForExport(r,key)),expected);
});
test('P3: paginate 123, all original indices exactly once; clamp and empty',()=>{
 const r=rec(Array.from({length:123},()=>Q()));const items=filterQuestionsForExport(r,'all');
 const seen=[];for(let p=1;p<=13;p++){const result=resultReviewPage(items,p);assert.equal(result.pages,13);assert.equal(result.page,p);assert(result.items.length<=10);seen.push(...indices(result.items))}
 assert.deepEqual(seen,Array.from({length:123},(_,i)=>i));
 assert.deepEqual(indices(resultReviewPage(items,99).items),[120,121,122]);assert.equal(resultReviewPage(items,-1).page,1);
 const none=resultReviewPage([],99);assert.equal(none.page,1);assert.equal(none.pages,1);assert.equal(none.start,0);assert.equal(none.end,0);assert.equal(none.items.length,0);
});
test('P3: compact preview bounds Unicode and collapses whitespace without editing snapshot',()=>{
 const text='  abc\n\t'+ '😀'.repeat(250);const result=resultReviewPreview(text);
 assert(result.startsWith('abc '));assert(result.endsWith('…'));assert.equal(Array.from(result).length,221);assert(!result.includes('�'));
});
test('P3: compact card lazily omits full alternatives, gabarito, commentary, inputs; escape and blank time',()=>{
 const q=Q({origin:'<script>origin</script>',topico:'<img src=x>',enunciado:'<b>preview</b>',comentario:'ONLY_FULL_COMMENT',alternativas:{A:'ONLY_ANSWER',B:'B',C:'C',D:'D',E:'E'}});
 const r=rec([q]);const out=renderResultReviewCard(r,q,0,null);
 assert(out.includes('data-review-index="0"'));assert(out.includes('Em branco'));assert(out.includes('Tempo: —'));
 assert(out.includes('&lt;script&gt;origin'));assert(out.includes('&lt;img'));assert(!out.includes('<img'));assert(!out.includes('ONLY_FULL_COMMENT'));assert(!out.includes('ONLY_ANSWER'));assert(!out.includes('<textarea'));assert(!out.includes('<details open'));
});
test('P3: historic origin and recovered origin follow P2; explicit zero time',()=>{
 const q=Q({origin:undefined,bankId:'a'}),r=rec([q],{timePerQ:{0:0}});
 const out=renderResultReviewCard(r,q,0,buildResultMaterialLookup([Q({bankId:'a',origin:'Fonte recuperada'})]));
 assert(out.includes('Fonte recuperada (origem recuperada)'));assert(out.includes('Tempo: 00:00'));assert(renderResultReviewCard(r,q,0,null).includes('Material sem origem'));
});
test('P3: full detail preserves notes and custom legacy cause safely, original index and blank distinction',()=>{
 const q=Q({comentario:'<script>comment</script>',pegadinha_fgv:'<i>trap</i>'});const r=rec([q],{notes:{0:'\n</textarea><script>note</script>'},errorCauses:{0:'"><script>cause</script>'}});
 const before=JSON.stringify(r);const out=renderResultReviewDetail(r,q,0);
 assert(out.includes('Sua resposta: Em branco · Gabarito: A'));assert(out.includes('Motivo da questão em branco'));
 assert(out.includes('for="revNote-0"'));assert(out.includes('&lt;/textarea&gt;'));assert(out.includes('&lt;script&gt;cause'));assert(out.includes('&lt;script&gt;comment'));assert(out.includes('&lt;i&gt;trap'));assert(!out.includes('<script>'));
 assert.equal(JSON.stringify(r),before);
 r.answers[0]='A';const correct=renderResultReviewDetail(r,q,0);assert(!correct.includes('rev-cause'));assert(correct.includes('(Gabarito) (Sua resposta)'));
});
test('P3: all export options explicitly describe combined filter and use a single predicate, redo uses same contract',()=>{
 const review=slice('    function renderResReview(', '    function renderResExport('),exports=slice('    function renderResExport(', '    // ==================== ANALYTICS & COMPARISON');
 assert.match(review,/value="wrong_guess">Erradas \+ chutes\/dúvidas \+ em branco/);
 assert.equal((exports.match(/value="wrong_guess">Erradas \+ chutes\/dúvidas \+ em branco/g)||[]).length,2);
 assert.equal((exports.match(/filterQuestionsForExport\(rec, /g)||[]).length,3);
 assert.match(app,/incWrong && resultQuestionMatches\(rec, q, idx, 'wrong'\)/);
 assert.match(app,/incGuess && resultQuestionMatches\(rec, q, idx, 'uncertain'\)/);
});
