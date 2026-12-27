const test = require('node:test');
const assert = require('node:assert/strict');
const {
  stableStudentValue,
  mergeStudentRecords,
  mergeStudentMap,
  mergeIndependentStudentVersions,
  measureJsonBytes
} = require('../public/sync-core.js');

const base = {
  schemaVersion: 1,
  updatedAt: 10,
  history: [],
  activeExam: null,
  activeExams: [],
  theme: 'dark',
  srs: {},
  srsConfig: { preset: 'default', batchLimit: 15, includeUncertain: true },
  studyEvents: [],
  bankStudy: { favorites: {}, review: {}, consulted: {}, errorArchive: {} }
};

test('stableStudentValue canonicalizes object key order', () => {
  assert.equal(stableStudentValue({ b: 2, a: { z: 1, y: 0 } }), stableStudentValue({ a: { y: 0, z: 1 }, b: 2 }));
});

test('mergeStudentRecords combines independent IDs and deduplicates identical IDs', () => {
  const result = mergeStudentRecords(
    [{ id: 'local', value: 1 }, { id: 'same', value: 2 }],
    [{ id: 'cloud', value: 3 }, { id: 'same', value: 2 }],
    'id',
    'record changed'
  );
  assert.deepEqual(result.conflicts, []);
  assert.deepEqual(result.value.map(item => item.id), ['cloud', 'same', 'local']);
});

test('mergeStudentRecords rejects conflicting changes to the same ID', () => {
  const result = mergeStudentRecords(
    [{ id: 'event-1', title: 'Local' }],
    [{ id: 'event-1', title: 'Cloud' }],
    'id',
    'same calendar item changed'
  );
  assert.deepEqual(result.conflicts, ['same calendar item changed']);
});

test('mergeStudentMap selects the later SRS review timestamp', () => {
  const result = mergeStudentMap(
    { q1: { lastReviewedAt: 200, wrongCount: 2 } },
    { q1: { lastReviewedAt: 100, wrongCount: 1 } },
    'SRS tie',
    true
  );
  assert.deepEqual(result.conflicts, []);
  assert.equal(result.value.q1.lastReviewedAt, 200);
});

test('mergeStudentMap rejects ambiguous SRS values with equal timestamps', () => {
  const result = mergeStudentMap(
    { q1: { lastReviewedAt: 100, wrongCount: 2 } },
    { q1: { lastReviewedAt: 100, wrongCount: 1 } },
    'SRS tie',
    true
  );
  assert.deepEqual(result.conflicts, ['SRS tie']);
});

test('mergeIndependentStudentVersions combines independent events, history and personal markers', () => {
  const local = {
    ...base,
    history: [{ id: 'session-local', score: 1 }],
    studyEvents: [{ id: 'event-local', title: 'Local' }],
    srs: { q1: { lastReviewedAt: 200 } },
    bankStudy: { favorites: { q1: true }, review: {}, consulted: {}, errorArchive: {} }
  };
  const cloud = {
    ...base,
    history: [{ id: 'session-cloud', score: 2 }],
    studyEvents: [{ id: 'event-cloud', title: 'Cloud' }],
    srs: { q2: { lastReviewedAt: 100 } },
    bankStudy: { favorites: { q2: true }, review: {}, consulted: {}, errorArchive: {} }
  };
  const result = mergeIndependentStudentVersions(local, cloud, base);
  assert.equal(result.ok, true);
  assert.deepEqual(result.conflicts, []);
  assert.deepEqual(new Set(result.data.history.map(x => x.id)), new Set(['session-local', 'session-cloud']));
  assert.deepEqual(new Set(result.data.studyEvents.map(x => x.id)), new Set(['event-local', 'event-cloud']));
  assert.deepEqual(Object.keys(result.data.srs).sort(), ['q1', 'q2']);
  assert.deepEqual(Object.keys(result.data.bankStudy.favorites).sort(), ['q1', 'q2']);
});

test('mergeIndependentStudentVersions reports a same-event conflict', () => {
  const result = mergeIndependentStudentVersions(
    { ...base, studyEvents: [{ id: 'event-1', title: 'Local' }] },
    { ...base, studyEvents: [{ id: 'event-1', title: 'Cloud' }] }, base
  );
  assert.equal(result.ok, false);
  assert.ok(result.conflicts.includes('mesmo compromisso alterado nos dois dispositivos'));
});

test('mergeIndependentStudentVersions reports an incompatible preference', () => {
  const result = mergeIndependentStudentVersions(
    { ...base, srsConfig: { preset: 'longterm', batchLimit: 15, includeUncertain: true } },
    { ...base, srsConfig: { preset: 'intensive', batchLimit: 15, includeUncertain: true } }, base
  );
  assert.equal(result.ok, false);
  assert.ok(result.conflicts.includes('preferência SRS alterada nos dois dispositivos'));
});

test('mergeIndependentStudentVersions reports different active sessions', () => {
  const result = mergeIndependentStudentVersions(
    { ...base, activeExam: { id: 'local' } },
    { ...base, activeExam: { id: 'cloud' } }, base
  );
  assert.equal(result.ok, false);
  assert.ok(result.conflicts.includes('sessão ativa alterada nos dois dispositivos'));
});

test('mergeIndependentStudentVersions rejects more than 30 combined interrupted sessions', () => {
  const local = { ...base, activeExams: Array.from({ length: 16 }, (_, i) => ({ id: 'l' + i })) };
  const cloud = { ...base, activeExams: Array.from({ length: 15 }, (_, i) => ({ id: 'c' + i })) };
  const result = mergeIndependentStudentVersions(local, cloud, base);
  assert.equal(result.ok, false);
  assert.ok(result.conflicts.includes('limite de 30 sessões interrompidas excedido'));
});

test('measureJsonBytes measures UTF-8 bytes rather than JS character count', () => {
  assert.equal(measureJsonBytes('á'), 2);
  assert.equal(measureJsonBytes('🌱'), 4);
  assert.equal(measureJsonBytes({ x: 'á' }), Buffer.byteLength(JSON.stringify({ x: 'á' }), 'utf8'));
});

test('merge does not mutate source snapshots', () => {
  const local = { ...base, studyEvents: [{ id: 'local', title: 'L' }] };
  const cloud = { ...base, studyEvents: [{ id: 'cloud', title: 'C' }] };
  const beforeLocal = structuredClone(local);
  const beforeCloud = structuredClone(cloud);
  mergeIndependentStudentVersions(local, cloud, base);
  assert.deepEqual(local, beforeLocal);
  assert.deepEqual(cloud, beforeCloud);
});

test('mergeStudentRecords rejects divergent duplicate IDs inside the cloud snapshot', () => {
  const result = mergeStudentRecords(
    [],
    [{ id: 'event-duplicate', title: 'Cloud first' }, { id: 'event-duplicate', title: 'Cloud second' }],
    'id',
    'duplicate event ID'
  );
  assert.deepEqual(result.conflicts, ['duplicate event ID']);
  assert.equal(result.value.length, 1);
  assert.equal(result.value[0].title, 'Cloud first');
});

test('mergeStudentMap treats prototype-named keys as ordinary own data keys', () => {
  const local = JSON.parse('{"__proto__":{"flag":true},"constructor":{"flag":true},"toString":{"flag":true}}');
  const result = mergeStudentMap(local, {}, 'map conflict');

  assert.deepEqual(result.conflicts, []);
  assert.equal(Object.getPrototypeOf(result.value), Object.prototype);
  assert.equal(Object.hasOwn(result.value, '__proto__'), true);
  assert.equal(Object.hasOwn(result.value, 'constructor'), true);
  assert.equal(Object.hasOwn(result.value, 'toString'), true);
  assert.equal(result.value.__proto__.flag, true);
  assert.deepEqual(Object.keys(result.value).sort(), ['__proto__', 'constructor', 'toString']);
});

test('mergeStudentMap does not mistake inherited constructor for an existing cloud entry', () => {
  const result = mergeStudentMap(
    { constructor: { status: 'local' } },
    {},
    'constructor collision'
  );

  assert.deepEqual(result.conflicts, []);
  assert.equal(Object.hasOwn(result.value, 'constructor'), true);
  assert.deepEqual(result.value.constructor, { status: 'local' });
});


test('three-way merge preserves deletion of event, favorite, review and saved session alongside independent additions', () => {
  const before={...base,studyEvents:[{id:'removed',title:'old'}],activeExams:[{id:'paused'}],
    bankStudy:{...base.bankStudy,favorites:{q:{updatedAt:1}},review:{r:{updatedAt:1}}}};
  const local={...before,studyEvents:[],activeExams:[],bankStudy:{...before.bankStudy,favorites:{},review:{}}};
  const cloud={...before,studyEvents:[...before.studyEvents,{id:'new',title:'independent'}],
    bankStudy:{...before.bankStudy,favorites:{...before.bankStudy.favorites,x:{updatedAt:2}}}};
  const result=mergeIndependentStudentVersions(local,cloud,before);
  assert.equal(result.ok,true);
  assert.deepEqual(result.data.studyEvents,[{id:'new',title:'independent'}]);
  assert.deepEqual(result.data.activeExams,[]);
  assert.deepEqual(result.data.bankStudy.favorites,{x:{updatedAt:2}});
  assert.deepEqual(result.data.bankStudy.review,{});
  const reversed=mergeIndependentStudentVersions(cloud,local,before);
  assert.equal(reversed.ok,true);
  assert.deepEqual({...reversed.data,updatedAt:result.data.updatedAt},result.data);
});
test('delete versus concurrent modification is unresolved, not silently resurrected or deleted',()=>{
  const before={...base,studyEvents:[{id:'e',title:'original'}]};
  const local={...before,studyEvents:[]};
  const cloud={...before,studyEvents:[{id:'e',title:'edited'}]};
  const result=mergeIndependentStudentVersions(local,cloud,before);
  assert.equal(result.ok,false); assert.equal(result.data,null);
});
test('both devices delete the same record without conflict',()=>{
  const before={...base,history:[{id:'h'}]};
  const result=mergeIndependentStudentVersions({...before,history:[]},{...before,history:[]},before);
  assert.equal(result.ok,true); assert.deepEqual(result.data.history,[]);
});
test('one-sided edit and distinct SRS preferences merge without conflict',()=>{
  const before={...base,studyEvents:[{id:'e',title:'old'}]};
  const local={...before,studyEvents:[{id:'e',title:'new'}],srsConfig:{...before.srsConfig,preset:'intensive'}};
  const cloud={...before,srsConfig:{...before.srsConfig,batchLimit:20}};
  const result=mergeIndependentStudentVersions(local,cloud,before);
  assert.equal(result.ok,true); assert.equal(result.data.studyEvents[0].title,'new');
  assert.deepEqual(result.data.srsConfig,{preset:'intensive',batchLimit:20,includeUncertain:true});
});
test('missing or incompatible confirmed base always blocks auto-merge',()=>{
  const local={...base,studyEvents:[{id:'e'}]},cloud={...base};
  for(const unknown of [undefined,null,{}, {...base,bankStudy:{}}]){
    const result=mergeIndependentStudentVersions(local,cloud,unknown);
    assert.equal(result.ok,false); assert.equal(result.data,null);
  }
});
test('legacy records with missing IDs and duplicate IDs block automatic merge',()=>{
  for(const studyEvents of [[{title:'without ID'}],[{id:'x'},{id:'x'}]]){
    assert.equal(mergeIndependentStudentVersions({...base,studyEvents},base,base).ok,false);
  }
});
test('simultaneous session lifecycle moves cannot produce duplicated history and open sessions',()=>{
  const before={...base,activeExam:{id:'s'}};
  const local={...before,activeExam:null,history:[{id:'s'}]};
  const cloud={...before,activeExam:null,activeExams:[{id:'s'}]};
  assert.equal(mergeIndependentStudentVersions(local,cloud,before).ok,false);
});
test('both devices edit same SRS entry with different timestamps: do not discard either',()=>{
  const before={...base,srs:{q:{lastReviewedAt:10,wrongCount:1}}};
  const local={...before,srs:{q:{lastReviewedAt:20,wrongCount:2}}};
  const cloud={...before,srs:{q:{lastReviewedAt:30,wrongCount:1}}};
  assert.equal(mergeIndependentStudentVersions(local,cloud,before).ok,false);
});
test('map prototype-named keys remain own data with three-way merge',()=>{
  const local={...base,srs:JSON.parse('{"__proto__":{"lastReviewedAt":1}}')};
  const r=mergeIndependentStudentVersions(local,base,base);
  assert.equal(r.ok,true);
  assert.equal(Object.hasOwn(r.data.srs,'__proto__'),true);
  assert.equal(Object.getPrototypeOf(r.data.srs),Object.prototype);
});
test('finish versus delete of same active session is a real conflict across collections',()=>{
  const before={...base,activeExam:{id:'s',answers:{0:'A'}}};
  const local={...before,activeExam:null,history:[{id:'s',answers:{0:'A'}}]};
  const cloud={...before,activeExam:null};
  assert.equal(mergeIndependentStudentVersions(local,cloud,before).ok,false);
});
test('unilateral session completion preserves independent event addition, no duplicate active session',()=>{
  const before={...base,activeExam:{id:'s'}};
  const local={...before,activeExam:null,history:[{id:'s'}]};
  const cloud={...before,studyEvents:[{id:'e'}]};
  const result=mergeIndependentStudentVersions(local,cloud,before);
  assert.equal(result.ok,true); assert.equal(result.data.activeExam,null);
  assert.deepEqual(result.data.history,[{id:'s'}]); assert.deepEqual(result.data.studyEvents,[{id:'e'}]);
});
