const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const html = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');
test('recovery confirmation is set after switching to login mode', () => {
  assert.match(html, /setAuthMode\('login'\);\s*setAuthFeedback\('Senha atualizada\. Você já pode continuar no ESTUDO\.'\);/);
});
