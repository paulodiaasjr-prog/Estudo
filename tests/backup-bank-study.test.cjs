const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const html = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');
const start = html.indexOf('    function mergeBackupBankStudy(');
const end = html.indexOf('\n    }', start);
const merge = vm.runInNewContext('(' + html.slice(start,end+6).trim() + ')');
test('backup preserves independent archive entries and newer restoration decisions',()=>{
  const local={errorArchive:{a:{updatedAt:20,archived:false},b:{updatedAt:10,archived:true}},consulted:{a:{lastConsultedAt:20,count:5}}};
  const backup={errorArchive:{a:{updatedAt:10,archived:true},c:{updatedAt:30,archived:true}},consulted:{a:{lastConsultedAt:10,count:2}}};
  const result=merge(local,backup);
  assert.equal(result.errorArchive.a.archived,false);
  assert.equal(result.errorArchive.b.archived,true);
  assert.equal(result.errorArchive.c.archived,true);
  assert.equal(result.consulted.a.count,5);
  assert.equal(JSON.stringify(merge(result,backup)),JSON.stringify(result));
});
test('newer backup archive entry wins; unsafe keys are ignored',()=>{
  const result=merge({errorArchive:{a:{updatedAt:10,archived:true}}},{errorArchive:JSON.parse('{"a":{"updatedAt":20,"archived":false},"__proto__":{"updatedAt":30}}')});
  assert.equal(result.errorArchive.a.archived,false);
  assert.equal(Object.hasOwn(result.errorArchive,'__proto__'),false);
});
