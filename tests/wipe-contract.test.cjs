const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const html = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');
test('wipe warning and confirmation describe preserved settings', () => {
  assert.equal(html.split('O tema, a configuração do SRS e a biblioteca compartilhada serão preservados.').length - 1, 2);
  const handler = html.slice(html.indexOf("$('btnWipeAll').addEventListener"));
  assert.match(handler, /db = \{[^\n]*theme: db.theme[^\n]*srsConfig: db.srsConfig/);
});
