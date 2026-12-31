'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');

function relativeLuminance(hex) {
  const clean = hex.replace('#', '');
  const rgb = [0, 2, 4].map((i) => parseInt(clean.slice(i, i + 2), 16) / 255);
  const lin = rgb.map((c) => (c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)));
  return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
}

function contrastRatio(hexA, hexB) {
  const l1 = relativeLuminance(hexA);
  const l2 = relativeLuminance(hexB);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

test('A-13/A-26: all 5 modals declare role="dialog", aria-modal="true", and valid aria-labelledby references', () => {
  const modals = [
    { id: 'helpModal', titleId: 'helpModalTitle' },
    { id: 'redoModal', titleId: 'redoModalTitle' },
    { id: 'editQuestionModal', titleId: 'editQuestionTitle' },
    { id: 'syncConflictModal', titleId: 'syncConflictTitle' },
    { id: 'confirmModal', titleId: 'confirmTitle' }
  ];
  for (const { id, titleId } of modals) {
    const tagMatch = html.match(new RegExp(`<div\\s+id="${id}"[^>]*>`));
    assert.ok(tagMatch, `Modal #${id} not found`);
    const tag = tagMatch[0];
    assert.match(tag, /\brole="dialog"/, `#${id} missing role="dialog"`);
    assert.match(tag, /\baria-modal="true"/, `#${id} missing aria-modal="true"`);
    assert.match(tag, new RegExp(`\\baria-labelledby="${titleId}"`), `#${id} missing aria-labelledby="${titleId}"`);
    assert.ok(html.includes(`id="${titleId}"`), `Label element #${titleId} missing for #${id}`);
  }
});

test('A-13/A-26: modal focus manager traps Tab/Shift+Tab inside open modal and restores focus on close', () => {
  const start = html.indexOf('// ==================== ACESSIBILIDADE DE MODAIS');
  const end = html.indexOf('// ==================== MODAL DE CONFIRMAÇÃO');
  assert.ok(start > 0 && end > start, 'Modal focus manager block not found');
  const snippet = html.slice(start, end);

  let activeElement = null;
  function makeEl(id, { disabled = false, hidden = false, children = [] } = {}) {
    const classes = new Set(hidden ? ['hidden'] : []);
    const el = {
      id,
      disabled,
      hidden: false,
      isConnected: true,
      children,
      classList: {
        contains: (c) => classes.has(c),
        add: (c) => classes.add(c),
        remove: (c) => classes.delete(c)
      },
      closest: (sel) => (sel === '.hidden' && classes.has('hidden') ? el : null),
      getClientRects: () => (classes.has('hidden') ? [] : [{ width: 40, height: 40 }]),
      contains: (node) => node === el || children.includes(node),
      querySelectorAll: () => children,
      focus: () => { activeElement = el; }
    };
    return el;
  }

  const triggerBtn = makeEl('btnHelp');
  const btnFirst = makeEl('btnFirst');
  const btnLast = makeEl('btnLast');
  const btnDisabled = makeEl('btnDisabled', { disabled: true });
  const modal = makeEl('helpModal', { hidden: true, children: [btnFirst, btnDisabled, btnLast] });
  // Only non-disabled children match selector in real DOM
  modal.querySelectorAll = () => [btnFirst, btnLast];

  const byId = { helpModal: modal };
  const ctx = {
    WeakMap,
    Array,
    $: (id) => byId[id] || null,
    document: {
      body: makeEl('body'),
      get activeElement() { return activeElement; }
    }
  };
  vm.runInNewContext(
    `${snippet}\nthis.exports = { getModalFocusables, getTopOpenModal, activateModalFocus, deactivateModalFocus, handleModalTabKey };`,
    ctx
  );
  const { activateModalFocus, deactivateModalFocus, handleModalTabKey } = ctx.exports;

  // Trigger has focus before opening modal
  triggerBtn.focus();
  assert.equal(activeElement, triggerBtn);

  // Open modal -> focus moves to initial element
  modal.classList.remove('hidden');
  activateModalFocus(modal, btnFirst);
  assert.equal(activeElement, btnFirst);

  // Shift+Tab on first wraps to last
  let prevented = false;
  handleModalTabKey({ key: 'Tab', shiftKey: true, preventDefault: () => { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(activeElement, btnLast);

  // Tab on last wraps to first
  prevented = false;
  handleModalTabKey({ key: 'Tab', shiftKey: false, preventDefault: () => { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(activeElement, btnFirst);

  // Close modal -> focus returns to original trigger
  modal.classList.add('hidden');
  deactivateModalFocus(modal);
  assert.equal(activeElement, triggerBtn);
});

test('A-08/A-26: sidebar Sign Out button meets WCAG AA contrast (>= 4.5:1) in both light and dark themes', () => {
  const normalRule = html.match(/\.profile-signout\s*\{[^}]*color:\s*(#[0-9a-fA-F]{6})/);
  const hoverRule = html.match(/\.profile-signout:hover\s*\{[^}]*color:\s*(#[0-9a-fA-F]{6})/);
  assert.ok(normalRule, '.profile-signout must declare explicit high-contrast hex text color');
  assert.ok(hoverRule, '.profile-signout:hover must declare explicit high-contrast hex text color');

  // Dark sidebar (#15191a) and light-theme sidebar (#202724)
  for (const bg of ['#15191a', '#202724']) {
    const ratioNormal = contrastRatio(normalRule[1], bg);
    const ratioHover = contrastRatio(hoverRule[1], bg);
    assert.ok(ratioNormal >= 4.5, `Sign-out contrast ${ratioNormal.toFixed(2)} < 4.5 against ${bg}`);
    assert.ok(ratioHover >= 4.5, `Sign-out hover contrast ${ratioHover.toFixed(2)} < 4.5 against ${bg}`);
  }
});
