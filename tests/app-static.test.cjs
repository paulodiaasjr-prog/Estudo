const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const indexPath = path.join(__dirname, '..', 'public', 'index.html');
const html = fs.readFileSync(indexPath, 'utf8');

function getScriptBlocks(source) {
  return [...source.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)].map((match, index) => ({
    index,
    attributes: match[1] || '',
    body: match[2] || '',
    src: (match[1].match(/\bsrc=["']([^"']+)["']/i) || [])[1] || null,
    type: (match[1].match(/\btype=["']([^"']+)["']/i) || [])[1] || 'text/javascript'
  }));
}

const scriptBlocks = getScriptBlocks(html);
const inlineJavaScript = scriptBlocks.filter((block) =>
  !block.src &&
  block.body.trim() &&
  ['text/javascript', 'application/javascript', 'module'].includes(block.type.toLowerCase())
);

test('the application has an inline JavaScript bootstrap', () => {
  assert.ok(inlineJavaScript.length > 0, 'No inline JavaScript bootstrap was found in public/index.html');
});

test('all classic inline JavaScript blocks compile without syntax errors', () => {
  const classicBlocks = inlineJavaScript.filter((block) => block.type.toLowerCase() !== 'module');
  assert.ok(classicBlocks.length > 0, 'No classic inline JavaScript block was found');

  classicBlocks.forEach((block) => {
    assert.doesNotThrow(
      () => new vm.Script(block.body, { filename: 'public/index.html:inline-script-' + (block.index + 1) }),
      'Inline script ' + (block.index + 1) + ' contains a JavaScript syntax error'
    );
  });
});

test('sync-core loads before the inline application bootstrap', () => {
  const syncCoreIndex = scriptBlocks.findIndex((block) => block.src === './sync-core.js');
  const bootstrapIndex = scriptBlocks.findIndex((block) => !block.src && block.body.trim());

  assert.notEqual(syncCoreIndex, -1, 'The sync-core.js script tag is missing');
  assert.notEqual(bootstrapIndex, -1, 'The inline application bootstrap is missing');
  assert.ok(syncCoreIndex < bootstrapIndex, 'sync-core.js must load before the application bootstrap');
});
test('the two-device Playwright scenario compiles without syntax errors', () => {
  const e2ePath = path.join(__dirname, 'e2e', 'sync-conflict.spec.cjs');
  const e2eSource = fs.readFileSync(e2ePath, 'utf8');
  assert.doesNotThrow(
    () => new vm.Script(e2eSource, { filename: 'tests/e2e/sync-conflict.spec.cjs' })
  );
});

