const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const html = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');
const start = html.indexOf("      document.addEventListener('keydown', (e) => {",html.indexOf('// Keyboard Shortcuts'));
const end = html.indexOf('\n      });',start);
function run(open,key,ctrlKey=false) {
  let handler, actions=0;
  const el = id => ({classList:{contains:()=>id!==open}});
  vm.runInNewContext(html.slice(start,end+9), {document:{addEventListener:(_,fn)=>handler=fn},$:el,showView:()=>actions++,currentView:'exam',db:{activeExam:{}},LETTERS:['A','B','C','D','E'],selectAlternative:()=>actions++});
  handler({key,ctrlKey,preventDefault:()=>{},target:{tagName:'BODY'}});
  return actions;
}
test('auth and conflict gates suppress exam and search shortcuts',()=>{
  for(const id of ['authGate','syncConflictModal','confirmModal','helpModal','redoModal','editQuestionModal']) {
    assert.equal(run(id,'a'),0);
    assert.equal(run(id,'k',true),0);
  }
  assert.equal(run(null,'a'),1);
});
