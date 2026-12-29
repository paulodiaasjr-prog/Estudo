const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const html = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');
test('mobile sidebar does not hide account controls', () => {
  assert.doesNotMatch(html, /\.sidebar-label\s*,\s*\.sidebar-note\s*,\s*\.sidebar-spacer\s*,\s*\.profile\s*\{\s*display\s*:\s*none/);
  assert.match(html, /\.app-sidebar \.profile\s*\{\s*display:flex/);
  assert.match(html, /\.app-sidebar \.profile-signout\s*\{\s*min-height:44px;\s*min-width:44px/);
  assert.match(html, /id="btnSignOut"[^>]*aria-label="Sair da conta"/);
});
