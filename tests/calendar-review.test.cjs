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
