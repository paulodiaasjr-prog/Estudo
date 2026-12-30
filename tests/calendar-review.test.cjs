const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const html = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');
const start = html.indexOf("        if (e.target.closest('#btnCalendarReviewNow')) {");
const end = html.indexOf('\n        }', start);
assert.ok(start >= 0 && end > start);
const handler = html.slice(start, end + '\n        }'.length);
function run(selected, items, limit) {
  const calls = [];
  const today = '2026-12-27';
  vm.runInNewContext('(function () {\n' + handler + '\n})()', {
    e: { target: { closest: () => true } },
    Date: { now: () => 123 },
    calendarSelectedKey: selected,
    localDateKey: () => today,
    startOfLocalDay: () => 100,
    buildSrsCalendarIndex: (day) => { assert.equal(day, 100); return { todayDue: items }; },
    db: { srsConfig: { batchLimit: limit } },
    startExam: (...args) => calls.push(args)
  });
  return calls;
}
test('calendar starts the displayed due queue, respecting batch limit', () => {
  const calls = run('2026-12-27', [{q:'overdue'}, {q:'today'}, {q:'extra'}], 2);
  assert.equal(calls.length, 1);
  assert.equal(JSON.stringify(calls[0][1]), JSON.stringify(['overdue','today']));
});
test('calendar does not start a future or empty queue', () => {
  assert.equal(run('2026-12-28', [{q:'future'}], 2).length, 0);
  assert.equal(run('2026-12-27', [], 2).length, 0);
});

test('calendar card contains complete question and separate disclosure without mutating source', () => {
  const start=html.indexOf('    function renderCalendarReviewCard(');
  const end=html.indexOf('\n    function renderStudyCalendar()',start);
  assert(start>=0&&end>start);
  const src=html.slice(start,end);
  const escapeHtml=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const render=vm.runInNewContext(src+'\nrenderCalendarReviewCard',{
    LETTERS:['A','B','C','D','E'],escapeHtml,
    srsStatus:()=>({cls:'badge-warning',txt:'Revisar hoje'}),
    questionBancaLabel:q=>q.banca||'Sem banca informada',
    resultReviewPreview:s=>s.slice(0,220)+'…'
  });
  const q={enunciado:'Texto '.repeat(90)+'<img src=x> FIM',topico:'Tema & teste',dificuldade:'Difícil',banca:'FGV',alternativas:{A:'<script>bad()</script>',B:'B'},gabarito:'B',comentario:'<img src=x>',refs:['Fonte A','Fonte B']};
  const item={q,e:{nextReviewAt:100,mastered:false}},before=JSON.stringify(item);
  const out=render(item,0);
  assert.equal(JSON.stringify(item),before);
  assert.match(out, /<details class="calendar-review-card">/);
  assert.match(out, /<details class="calendar-review-answer">/);
  assert.match(out, /&lt;img src=x&gt; FIM/);
  assert.match(out, /&lt;script&gt;bad\(\)&lt;\/script&gt;/);
  assert.match(out, /Banca: FGV/);
  assert.match(out, /Fonte A · Fonte B/);
  assert.equal((out.match(/class="bank-explorer-option"/g)||[]).length,2);
  assert.doesNotMatch(out, /<img|<script|<details[^>]*\bopen\b/);
});
