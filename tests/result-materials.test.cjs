const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const app = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');
function slice(a,b) {
  const start=app.indexOf(a), end=app.indexOf(b,start);
  assert(start>=0 && end>start, a+' -> '+b);
  return app.slice(start,end);
}
const elements = new Map();
const context = vm.createContext({
  normalizeDifficulty: d=>d || 'Intermediária',
  $: id=>{if(!elements.has(id))elements.set(id,{innerHTML:''});return elements.get(id)}
});
vm.runInContext(
  slice('    function escapeHtml(', '    function renderParagraphs(') +
  slice('    function formatTime(', '    function formatDate(') +
  slice('    function normalizeOriginName(', '    // Resolve a origem') +
  slice('    function computeMetrics(', '    function homeActivityIcon(') +
  slice('    function renderResOverview(', '    function renderResReview('), context
);
const Q = (extra={}) => ({enunciado:'Enunciado',alternativas:{A:'Correta',B:'Errada 1',C:'Errada 2',D:'Errada 3',E:'Errada 4'},gabarito:'A',topico:'Tópico',dificuldade:'Difícil',...extra});
const record = (questions,answers={},timePerQ={}) => ({title:'Simulado misto (não é fonte)',questions,answers,timePerQ,certainty:{},errorCauses:{},elapsedSec:100});
const plain = x=>JSON.parse(JSON.stringify(x));
const counts = st=>[st.total,st.correct,st.wrong,st.blank];
const {computeResultMaterials,computeMetrics,sortedResultGroups,resultReviewPriorities,resultTimeLabel,renderResultMaterialGroups,renderResOverview,renderResCalibrationBase} = context;

test('P2: 123 questões; totais 96 acertos, 26 erros, 1 em branco, tópicos disjuntos e tempos',()=>{
  const qs=Array.from({length:123},(_,i)=>Q({origin:i<50?'Material A':'Material B',topico:i%2?'Tópico compartilhado':'Outro'}));
  const answers={}, times={};
  for(let i=0;i<123;i++){if(i!==122)answers[i]=(i<42 || i>=50 && i<104)?'A':'B';times[i]=10+(i>=50?10:0)}
  const rec=record(qs,answers,times), snapshot=JSON.stringify(rec);
  const m=computeMetrics(rec), groups=computeResultMaterials(rec);
  assert.deepEqual([m.total,m.correct,m.wrong,m.unanswered],[123,96,26,1]);
  assert.deepEqual(counts(groups.get('Material A')),[50,42,8,0]);
  assert.deepEqual(counts(groups.get('Material B')),[73,54,18,1]);
  for(const st of groups.values()){
    const sum=[...st.topics.values()].reduce((acc,ts)=>acc.map((x,i)=>x+counts(ts)[i]),[0,0,0,0]);
    assert.deepEqual(sum,counts(st));
    assert.equal([...st.topics.values()].reduce((n,t)=>n+t.timeSec,0),st.timeSec);
  }
  assert.equal(groups.get('Material A').timeSec,500);
  assert.equal(groups.get('Material B').timeSec,1460);
  assert.equal(resultTimeLabel(groups.get('Material B')),'Tempo médio: 00:20/questão');
  assert.deepEqual(plain(sortedResultGroups(groups).map(x=>x[0])),['Material B','Material A']);
  assert.equal(JSON.stringify(rec),snapshot,'record unchanged');
});

test('P2: snapshot origin precedes material and renamed/deleted/offline catalog',()=>{
  const bank=[Q({bankId:'1',origin:'Novo nome'}),Q({bankId:'2',origin:'Banco atual'})];
  const rec=record([Q({bankId:'1',origin:'Antigo nome - Lote 2',material:'Outro'}),Q({bankId:'2',material:'Material antigo'}),Q({origin:'Material excluído'})],{0:'A',1:'B'});
  const snapshot=JSON.stringify(bank);
  const online=computeResultMaterials(rec,bank), offline=computeResultMaterials(rec,[]);
  assert.deepEqual(plain([...online.entries()].map(([n,s])=>[n,counts(s),s.inferred])),plain([...offline.entries()].map(([n,s])=>[n,counts(s),s.inferred])));
  assert.deepEqual([...online.keys()],['Antigo nome','Material antigo','Material excluído']);
  assert.equal(JSON.stringify(bank),snapshot);
});

test('P2: legacy unique exact match by bankId and shuffled signature; never match title',()=>{
  const base=Q({origin:'Origem recuperada',bankId:'known'});
  const shuffled=Q({bankId:'known',alternativas:{A:'Errada 1',B:'Correta',C:'Errada 2',D:'Errada 4',E:'Errada 3'},gabarito:'B'});
  const legacy=Q();
  const unknown=Q({enunciado:'Não consta'});
  const groups=computeResultMaterials(record([shuffled,legacy,unknown],{0:'B',1:'A'}),[base]);
  assert.deepEqual(counts(groups.get('Origem recuperada')),[2,2,0,0]);
  assert.equal(groups.get('Origem recuperada').inferred,2);
  assert.deepEqual(counts(groups.get(null)),[1,0,0,1]);
  assert(!groups.has('Simulado misto (não é fonte)'));
});

test('P2: ambiguous content, missing/deleted ID, edited content, duplicate ID and unknown origin fail closed',()=>{
  const bank=[Q({origin:'Origem A',bankId:'same'}),Q({origin:'Origem B',bankId:'duplicate'}),Q({origin:'Origem B',bankId:'duplicate'}),Q({enunciado:'Outra',origin:'Origem C',bankId:'edit'})];
  const rec=record([Q(),Q({bankId:'deleted'}),Q({bankId:'duplicate'}),Q({bankId:'edit'}),Q({enunciado:'Não consta'})]);
  const groups=computeResultMaterials(rec,bank);
  assert.deepEqual([...groups.keys()],[null]);
  assert.equal(groups.get(null).total,5);
  // Another identical row without a source makes legacy recovery ambiguous.
  assert.deepEqual([...computeResultMaterials(record([Q()]),[Q({origin:'A'}),Q()]).keys()],[null]);
});

test('P2: timing only valid observations, explicit zero, missing and malformed values',()=>{
  const rec=record(Array.from({length:6},()=>Q({origin:'A'})),{}, {0:0,1:30,2:'3',3:-2,4:1e300});
  const st=computeResultMaterials(rec).get('A');
  assert.equal(st.timed,2);assert.equal(st.timeSec,30);
  assert.equal(resultTimeLabel(st),'Tempo médio: 00:15 (2/6 com tempo registrado)');
  assert.equal(resultTimeLabel(computeResultMaterials(record([Q({origin:'A'})])).get('A')),'Tempo médio: —');
});

test('P2: no recommendation from 0/1, unknown source, generic topic or unanswered-only sample',()=>{
  const qs=[Q({origin:'Singleton'}),...Array.from({length:4},()=>Q({origin:'A',topico:'Tema A'})),...Array.from({length:3},()=>Q({origin:'B',topico:'Geral'})),...Array.from({length:3},()=>Q({origin:'Em branco'})),...Array.from({length:3},()=>Q())];
  const answers={0:'B',1:'A',2:'B',3:'B',5:'B',6:'B',7:'B',11:'B',12:'B',13:'B'};
  const rec=record(qs,answers), groups=computeResultMaterials(rec), m=computeMetrics(rec);
  const pr=resultReviewPriorities(groups);
  assert.deepEqual(plain(pr.materials.map(x=>x[0])),['B','A']);
  assert.deepEqual(plain(pr.topics.map(x=>[x.material,x.topic])),[['A','Tema A']]);
  renderResCalibrationBase(rec,m,groups);
  const out=elements.get('res-tab-calibration').innerHTML;
  assert(out.includes('Tema A'));assert(out.includes('Questões em branco'));assert(!out.includes('Singleton'));assert(!out.includes('domínio geral'));
});

test('P2: topic identical across materials, missing topic, special keys, safe rendering and no duplicate cards',()=>{
  const rec=record([Q({origin:'__proto__',topico:'__proto__'}),Q({origin:'<img src=x onerror=alert(1)>',topico:'<script>bad</script>'}),Q({origin:'__proto__',topico:''}),Q({origin:'Outro',topico:'__proto__'})],{0:'A',1:'B',3:'A'});
  const m=computeMetrics(rec), groups=computeResultMaterials(rec);
  assert.equal(m.correct,2);
  assert.equal(groups.get('__proto__').topics.size,2);
  assert.equal(groups.get('__proto__').topics.get(null).blank,1);
  const rendered=renderResultMaterialGroups(groups);
  assert.equal((rendered.match(/<details class="res-material-card">/g)||[]).length,3);
  assert(rendered.includes('Sem tópico informado'));assert(rendered.includes('&lt;img'));assert(rendered.includes('&lt;script&gt;'));assert(!rendered.includes('<img'));assert(!rendered.includes('<script>'));
  renderResOverview(rec,m,groups);
  assert(elements.get('res-tab-overview').innerHTML.includes('Desempenho por Nível de Dificuldade'));
  assert.equal(renderResultMaterialGroups(computeResultMaterials(record([]))).includes('Nenhuma questão'),true);
});

test('P2: low sample recommendations do not assert consolidated mastery, including 100% singleton',()=>{
  const rec=record([Q({origin:'Somente uma'})],{0:'A'}), groups=computeResultMaterials(rec);
  renderResCalibrationBase(rec,computeMetrics(rec),groups);
  const out=elements.get('res-tab-calibration').innerHTML;
  assert(out.includes('não comprova domínio'));
  assert(renderResultMaterialGroups(groups).includes('Amostra pequena'));
});
