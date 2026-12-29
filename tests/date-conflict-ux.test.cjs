const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const html = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');
const start = html.indexOf('    function formatDate(iso) {');
const end = html.indexOf('\n    }', start);
const formatDate = vm.runInNewContext('(' + html.slice(start, end + 6).trim() + ')');
test('missing or invalid dates have a safe placeholder', () => {
  for (const value of [null, undefined, '', ' ', 'invalid']) assert.equal(formatDate(value), '—');
  assert.notEqual(formatDate('2026-12-27T12:00:00Z'), '—');
});
test('conflict failure delegates modal rendering to finally', () => {
  const start = html.indexOf("console.error('Falha ao resolver conflito entre dispositivos:");
  const end = html.indexOf('async function loadVersionHistory', start);
  const tail = html.slice(start, end);
  assert.ok(start >= 0 && end > start);
  assert.equal((tail.match(/showSyncConflictModal\(/g) || []).length, 1);
  assert.match(tail, /finally\s*\{\s*if \(pendingSyncConflict\) showSyncConflictModal/);
});
