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
  const result = mergeIndependentStudentVersions(local, cloud);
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
    { ...base, studyEvents: [{ id: 'event-1', title: 'Cloud' }] }
  );
  assert.equal(result.ok, false);
  assert.ok(result.conflicts.includes('the same calendar item changed on both devices'));
});

test('mergeIndependentStudentVersions reports an incompatible preference', () => {
  const result = mergeIndependentStudentVersions(
    { ...base, srsConfig: { preset: 'longterm', batchLimit: 15, includeUncertain: true } },
    { ...base, srsConfig: { preset: 'default', batchLimit: 15, includeUncertain: true } }
  );
  assert.equal(result.ok, false);
  assert.ok(result.conflicts.includes('the srsConfig preference changed'));
});

test('mergeIndependentStudentVersions reports different active sessions', () => {
  const result = mergeIndependentStudentVersions(
    { ...base, activeExam: { id: 'local' } },
    { ...base, activeExam: { id: 'cloud' } }
  );
  assert.equal(result.ok, false);
  assert.ok(result.conflicts.includes('an active simulation changed on both devices'));
});

test('mergeIndependentStudentVersions rejects more than 30 combined interrupted sessions', () => {
  const local = { ...base, activeExams: Array.from({ length: 16 }, (_, i) => ({ id: 'l' + i })) };
  const cloud = { ...base, activeExams: Array.from({ length: 15 }, (_, i) => ({ id: 'c' + i })) };
  const result = mergeIndependentStudentVersions(local, cloud);
  assert.equal(result.ok, false);
  assert.ok(result.conflicts.includes('the combined saved sessions exceed the limit of 30'));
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
  mergeIndependentStudentVersions(local, cloud);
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

