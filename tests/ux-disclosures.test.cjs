const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const html=fs.readFileSync('public/index.html','utf8');
function fixture(width) {
  const nodes={};
  function $(id) {
    if(!nodes[id]){
      const classes=new Set(), attrs={};
      nodes[id]={inert:false,attrs,focused:false,focus(){this.focused=true},setAttribute(k,v){attrs[k]=v},classList:{contains:k=>classes.has(k),add:k=>classes.add(k),toggle(k,force=!classes.has(k)){force?classes.add(k):classes.delete(k);return force}}};
    }
    return nodes[id];
  }
  const extract=(a,b)=>html.slice(html.indexOf('    function '+a),html.indexOf('    '+b,html.indexOf('    function '+a)));
  const ctx=vm.createContext({$,window:{innerWidth:width}});
  vm.runInContext(extract('updateMapDisclosure()', 'async function finishExam')+extract('setStudyPerformanceOpen(', 'function renderLiveStudyPerformance'),ctx);
  return {ctx,$,run:s=>vm.runInContext(s,ctx)};
}
test('desktop map force-close is idempotent and reopening updates accessibility state',()=>{
  const {run,$}=fixture(1280);
  run('updateMapDisclosure()');
  assert.equal($('btnToggleMap').attrs['aria-expanded'],'true');
  run('toggleMapDrawer(true);toggleMapDrawer(true)');
  assert.equal($('btnToggleMap').attrs['aria-expanded'],'false');
  assert($('examShell').classList.contains('map-collapsed'));
  assert($('navSidebar').inert);
  run('toggleMapDrawer()');
  assert.equal($('btnToggleMap').attrs['aria-expanded'],'true');
  assert(!$('navSidebar').inert);
});
test('mobile drawer and backdrop close together',()=>{
  const {run,$}=fixture(390);
  run('toggleMapDrawer()');
  assert($('mapBackdrop').classList.contains('open'));
  assert.equal($('btnToggleMap').attrs['aria-expanded'],'true');
  run('toggleMapDrawer(true);toggleMapDrawer(true)');
  assert(!$('mapBackdrop').classList.contains('open'));
  assert($('navSidebar').inert);
});
test('desktop performance opens only when visible, closes with focus restoration, never opens in Prova or mobile',()=>{
  const {run,$,ctx}=fixture(1280);
  run('setStudyPerformanceOpen(true)');
  assert.equal($('btnStudyPerformanceToggle').attrs['aria-expanded'],'true');
  run('setStudyPerformanceOpen(false,true)');
  assert($('btnStudyPerformanceToggle').focused);
  $('studyLivePerformance').classList.add('hidden');
  run('setStudyPerformanceOpen(true)');
  assert.equal($('btnStudyPerformanceToggle').attrs['aria-expanded'],'false');
  $('studyLivePerformance').classList.toggle('hidden',false);
  ctx.window.innerWidth=390;
  run('setStudyPerformanceOpen(true)');
  assert.equal($('btnStudyPerformanceToggle').attrs['aria-expanded'],'false');
});
