const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const html = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');
const start = html.indexOf('      const validateBackup =');
const end = html.indexOf('      // Keyboard Shortcuts', start);
function setup() {
  const handlers = {};
  let clicks = 0, applies = 0, saves = 0, confirm;
  const ctx = {
    activeUser:{id:'qa-a'}, authGeneration:1, cloudReady:true, cloudStale:false,
    pendingSyncConflict:null, backupImportMode:'merge',
    db:{history:[{id:'keep'}],bank:[],theme:'dark',srsConfig:{}},
    $:id=>({addEventListener:(_,fn)=>{handlers[id]=fn},click:()=>clicks++}),
    showToast:()=>{}, showConfirmModal:()=>new Promise(r=>{confirm=r}),
    applyLoadedDb:()=>applies++, persistDb:()=>saves++, refreshCurrentView:()=>{}, showView:()=>{}
  };
  vm.runInNewContext(html.slice(start,end),ctx);
  return {ctx,handlers,counts:()=>[clicks,applies,saves],confirm:()=>confirm(true)};
}
test('conflict blocks import and wipe before confirmation',async()=>{
  const t=setup(); t.ctx.cloudStale=true;
  t.handlers.btnImportBackupMerge();
  await t.handlers.btnImportBackupReplace();
  await t.handlers.btnWipeAll();
  assert.deepEqual(t.counts(),[0,0,0]);
});
test('account switch during wipe confirmation preserves current account',async()=>{
  const t=setup(); const pending=t.handlers.btnWipeAll();
  t.ctx.activeUser={id:'qa-b'}; t.ctx.authGeneration++;
  t.confirm(); await pending;
  assert.equal(t.ctx.db.history[0].id,'keep');
  assert.deepEqual(t.counts(),[0,0,0]);
});
test('conflict during asynchronous file read prevents replacement',async()=>{
  const t=setup(); const pending=t.handlers.btnImportBackupReplace();
  t.confirm(); await pending;
  let read;
  const importing=t.handlers.backupFileInput({target:{files:[{text:()=>new Promise(r=>{read=r})}]}});
  t.ctx.cloudStale=true; read('{}'); await importing;
  assert.deepEqual(t.counts(),[1,0,0]);
});
test('same identity with changed auth generation cannot apply selected backup',async()=>{
  const t=setup(); const pending=t.handlers.btnImportBackupReplace();
  t.confirm(); await pending; t.ctx.authGeneration++;
  await t.handlers.backupFileInput({target:{files:[{text:async()=>'{}'}]}});
  assert.deepEqual(t.counts(),[1,0,0]);
});
test('valid replacement and wipe remain available',async()=>{
  const t=setup(); const pending=t.handlers.btnImportBackupReplace();
  t.confirm(); await pending;
  await t.handlers.backupFileInput({target:{files:[{text:async()=>'{"history":[],"activeExam":null}'}]}});
  assert.deepEqual(t.counts(),[1,1,1]);
  const wipe=t.handlers.btnWipeAll(); t.confirm(); await wipe;
  assert.equal(t.ctx.db.history.length,0);
  assert.deepEqual(t.counts(),[1,1,2]);
});

test('invalid replacement envelopes never apply or persist',async()=>{
  for (const payload of ['{}','[]','{"history":[]}','{"history":[],"activeExam":null,"studyEvents":{}}','{"schemaVersion":99,"history":[],"activeExam":null}']) {
    const t=setup(); const pending=t.handlers.btnImportBackupReplace();
    t.confirm(); await pending;
    await t.handlers.backupFileInput({target:{files:[{text:async()=>payload}]}});
    assert.deepEqual(t.counts(),[1,0,0]);
    assert.equal(t.ctx.db.history[0].id,'keep');
  }
});
