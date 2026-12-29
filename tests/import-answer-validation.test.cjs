const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const html = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');
const start = html.indexOf('    function ensureRecordSchema(rec) {');
const end = html.indexOf('\n    }', start);
const normalize = vm.runInNewContext('(' + html.slice(start, end + 6).trim() + ')', { LETTERS: ['A','B','C','D','E'], sanitizeQuestion: q => q });
test('import retains valid answers and rejects invalid values and indices', () => {
  const record = normalize({ id:'qa', questions:[{}, {}, {}, {}], answers:{0:'A',1:'<invalid>',2:'E',3:null,4:'B',extra:'C','01':'D'} });
  assert.deepEqual(JSON.parse(JSON.stringify(record.answers)), {0:'A',2:'E'});
});
test('study feedback escapes imported answer and answer key', () => {
  assert.match(html, /Você marcou <strong>\$\{escapeHtml\(ans\)\}<\/strong>; o gabarito é <strong>\$\{escapeHtml\(q\.gabarito\)\}/);
});
