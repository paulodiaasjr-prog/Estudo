const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const syncCore = require('../public/sync-core.js');
const html = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');
const slice = (a,b) => {
  const start = html.indexOf(a), end = html.indexOf(b,start);
  assert.ok(start >= 0 && end > start);
  return html.slice(start,end);
};
const full = () => ({
  schemaVersion:1, history:[], activeExam:null, activeExams:[], theme:'dark',
  uiThemeVersion:2, updatedAt:10, srs:{}, srsConfig:{preset:'default',batchLimit:15,includeUncertain:true},
  studyEvents:[], bankStudy:{favorites:{},review:{},consulted:{},errorArchive:{}}
});
const question = {enunciado:'Questão QA',alternativas:{A:'a',B:'b',C:'c',D:'d',E:'e'},gabarito:'A'};
const event = id => ({id,title:'Evento '+id,date:'2027-01-01',type:'goal',completed:false,createdAt:10,notes:''});
function setup() {
  const handlers = {}, cache = new Map([['qa-cache','old-cache']]), messages = [];
  let clicks = 0, saves = 0, confirm, quota = false;
  const ctx = {
    activeUser:{id:'qa-a'}, authGeneration:1, cloudReady:true, cloudStale:false,
    pendingSyncConflict:null, restoreOperation:null, backupImportMode:'merge', stateRevision:4, userStorageKey:'qa-cache',
    saveInFlight:false, hasPendingCloudSync:false, localDebounceTimer:null, saveDebounceTimer:null,
    db:{...full(),bank:[question],studyEvents:[event('keep')]},
    SRS_PRESETS:{default:[],intensive:[],longterm:[]}, LETTERS:['A','B','C','D','E'],
    MAX_STUDENT_STATE_BYTES:8*1024*1024, syncCore, normalizeDifficulty:()=> 'Intermediária',
    localStorage:{setItem:(key,value)=>{if(quota) throw new Error('QuotaExceededError');cache.set(key,value);}},
    $:id=>({addEventListener:(_,fn)=>{handlers[id]=fn},click:()=>clicks++}),
    showToast:msg=>messages.push(msg), showConfirmModal:()=>new Promise(r=>{confirm=r}),
    persistDb:()=>saves++, pushStudentState:()=>saves++, refreshCurrentView:()=>{}, showView:()=>{},
    applyTheme:()=>{}, updateBankBadge:()=>{}, clearTimeout:()=>{}, console
  };
  vm.createContext(ctx);
  vm.runInContext(slice('    function sanitizeQuestion(', '    function bankStudyQuestionKey(') +
    slice('    function buildLoadedStudentDb(', '    function readUserCache(') +
    slice("      const bfi = $('backupFileInput');",'      // Keyboard Shortcuts'),ctx);
  return {ctx,handlers,cache,messages,counts:()=>[clicks,saves],confirm:()=>confirm(true),failQuota:()=>{quota=true;}};
}
async function choose(t, mode='replace') {
  if (mode==='merge') return t.handlers.btnImportBackupMerge();
  const pending=t.handlers.btnImportBackupReplace();
  t.confirm(); await pending;
}
async function send(t, value) {
  await t.handlers.backupFileInput({target:{files:[{text:async()=>JSON.stringify(value)}]}});
}
test('conflict blocks import and wipe before confirmation',async()=>{
  const t=setup(); t.ctx.cloudStale=true;
  t.handlers.btnImportBackupMerge(); await t.handlers.btnImportBackupReplace(); await t.handlers.btnWipeAll();
  assert.deepEqual(t.counts(),[0,0]);
});
test('account switch during wipe confirmation preserves current account',async()=>{
  const t=setup(); const pending=t.handlers.btnWipeAll();
  t.ctx.activeUser={id:'qa-b'}; t.ctx.authGeneration++;
  t.confirm(); await pending;
  assert.equal(t.ctx.db.studyEvents[0].id,'keep');
  assert.deepEqual(t.counts(),[0,0]);
});
test('conflict during asynchronous file read prevents replacement',async()=>{
  const t=setup(); await choose(t);
  let read;
  const importing=t.handlers.backupFileInput({target:{files:[{text:()=>new Promise(r=>{read=r})}]}});
  t.ctx.cloudStale=true; read(JSON.stringify(full())); await importing;
  assert.deepEqual(t.counts(),[1,0]); assert.equal(t.cache.get('qa-cache'),'old-cache');
});
test('same identity with changed auth generation cannot apply selected backup',async()=>{
  const t=setup(); await choose(t); t.ctx.authGeneration++;
  await send(t,full());
  assert.deepEqual(t.counts(),[1,0]);
});
test('complete replacement writes pending cache first, preserves shared bank and starts sync',async()=>{
  const t=setup(); const bank=t.ctx.db.bank;
  t.ctx.pushStudentState=()=>{const cached=JSON.parse(t.cache.get('qa-cache'));assert.equal(cached.pending,true);assert.equal(cached.revision,4);assert.equal(cached.data.studyEvents[0].id,'replacement');};
  await choose(t); await send(t,{...full(),studyEvents:[event('replacement')],bank:[]});
  assert.equal(t.ctx.db.studyEvents[0].id,'replacement'); assert.equal(t.ctx.db.bank,bank);
  assert.equal(t.ctx.hasPendingCloudSync,true);
  assert.equal(JSON.parse(t.cache.get('qa-cache')).data.bank,undefined);
});
test('invalid replacement envelopes never mutate or persist',async()=>{
  for (const payload of [{},[],{history:[]},{history:[],activeExam:null},{...full(),studyEvents:{}},{...full(),schemaVersion:99},{...full(),bankStudy:{}},{...full(),history:[{}]}]) {
    const t=setup(), before=JSON.stringify(t.ctx.db); await choose(t); await send(t,payload);
    assert.deepEqual(t.counts(),[1,0]); assert.equal(JSON.stringify(t.ctx.db),before); assert.equal(t.cache.get('qa-cache'),'old-cache');
  }
});
test('failed cache write preserves current memory, previous cache and sync state',async()=>{
  const t=setup(), before=t.ctx.db; t.failQuota(); await choose(t,'merge'); await send(t,{studyEvents:[event('new')]});
  assert.equal(t.ctx.db,before); assert.equal(t.cache.get('qa-cache'),'old-cache'); assert.equal(t.ctx.hasPendingCloudSync,false);
  assert.deepEqual(t.counts(),[1,0]); assert.match(t.messages.at(-1),/Backup não aplicado/);
});
test('revision change or pending sync after replacement confirmation blocks overwrite',async()=>{
  for (const state of [{stateRevision:5},{hasPendingCloudSync:true},{saveInFlight:true}]) {
    const t=setup(); await choose(t); Object.assign(t.ctx,state); await send(t,full());
    assert.deepEqual(t.counts(),[1,0]); assert.equal(t.ctx.db.studyEvents[0].id,'keep');
  }
});
test('merge preserves archive and newer consultation counter and is idempotent for data',async()=>{
  const t=setup(); t.ctx.db.bankStudy.consulted.q={count:9,lastConsultedAt:10};
  const payload={studyEvents:[event('added')],bankStudy:{consulted:{q:{count:2,lastConsultedAt:20}},errorArchive:{q:{archived:true,archivedAt:10,lastReviewedAt:10,updatedAt:10,reason:'manual'}}}};
  await choose(t,'merge'); await send(t,payload);
  assert.equal(t.ctx.db.studyEvents.length,2); assert.equal(t.ctx.db.bankStudy.errorArchive.q.archived,true);
  assert.equal(t.ctx.db.bankStudy.consulted.q.count,9); assert.equal(t.ctx.db.bankStudy.consulted.q.lastConsultedAt,20);
  await choose(t,'merge'); await send(t,payload); assert.equal(t.ctx.db.studyEvents.length,2);
});
test('duplicate session, invalid answer and reserved key cannot partially import an event',async()=>{
  const exam={id:'s1',questions:[question],answers:{0:'A'}};
  for (const payload of [
    {history:[exam,exam],studyEvents:[event('new')]},
    {history:[{...exam,answers:{0:'<img>'}}],studyEvents:[event('new')]},
    JSON.parse('{"srs":{"__proto__":{"lastReviewedAt":2}},"studyEvents":[]}')
  ]) {
    const t=setup(), before=JSON.stringify(t.ctx.db); await choose(t,'merge'); await send(t,payload);
    assert.equal(JSON.stringify(t.ctx.db),before); assert.deepEqual(t.counts(),[1,0]); assert.equal(t.cache.get('qa-cache'),'old-cache');
  }
});
test('saved-session overflow rejects whole merge, including independent event',async()=>{
  const t=setup();
  t.ctx.db.activeExam={id:'active'};
  t.ctx.db.activeExams=Array.from({length:30},(_,i)=>({id:'saved-'+i}));
  const before=JSON.stringify(t.ctx.db);
  await choose(t,'merge'); await send(t,{activeExam:{id:'additional',questions:[question]},studyEvents:[event('new')]});
  assert.equal(JSON.stringify(t.ctx.db),before); assert.deepEqual(t.counts(),[1,0]); assert.equal(t.cache.get('qa-cache'),'old-cache');
});
test('UTF-8 size limit blocks whole candidate before cache write',async()=>{
  const t=setup(), before=t.ctx.db;
  await choose(t,'merge'); await send(t,{studyEvents:[{...event('large'),notes:'á'.repeat(4*1024*1024)}]});
  assert.equal(t.ctx.db,before); assert.equal(t.cache.get('qa-cache'),'old-cache'); assert.deepEqual(t.counts(),[1,0]);
});
test('confirmed wipe remains available',async()=>{
  const t=setup(), wipe=t.handlers.btnWipeAll(); t.confirm(); await wipe;
  assert.equal(t.ctx.db.studyEvents.length,0); assert.deepEqual(t.counts(),[0,1]);
});
test('exported nonempty current-schema backup round trips through replace with all personal modules',async()=>{
  const t=setup(), bank=t.ctx.db.bank;
  t.ctx.db.history=[t.ctx.ensureRecordSchema({id:'done',questions:[question],answers:{0:'A'},confirmed:{0:true},notes:{0:'note'},timePerQ:{0:30},finishedAt:'2027-01-01T12:00:00Z'})];
  t.ctx.db.activeExam=t.ctx.ensureRecordSchema({id:'active',questions:[question],answers:{0:'B'},eliminated:{0:{C:true}},certainty:{0:'Dúvida'}});
  t.ctx.db.activeExams=[t.ctx.ensureRecordSchema({id:'paused',questions:[question]})];
  t.ctx.db.srs.q={streak:1,mastered:false,wrongCount:1,reviewsDone:2,intervalDays:3,lastReviewedAt:10,nextReviewAt:20};
  t.ctx.db.bankStudy.favorites.q={updatedAt:10};
  t.ctx.db.bankStudy.review.q={updatedAt:10};
  t.ctx.db.bankStudy.consulted.q={count:4,lastConsultedAt:10};
  t.ctx.db.bankStudy.errorArchive.q={archived:false,archivedAt:8,lastReviewedAt:10,updatedAt:10,reason:'restored'};
  t.ctx.db.srsConfig={preset:'intensive',batchLimit:25,includeUncertain:false};
  t.ctx.db.theme='light';
  const exported=JSON.parse(JSON.stringify(t.ctx.serializeStudentState()));
  await choose(t); await send(t,exported);
  const restored=JSON.parse(t.cache.get('qa-cache')).data;
  assert.ok(restored.updatedAt>exported.updatedAt);
  assert.deepEqual({...restored,updatedAt:exported.updatedAt},exported);
  assert.equal(t.ctx.db.bank,bank); assert.deepEqual(t.counts(),[1,1]);
});
