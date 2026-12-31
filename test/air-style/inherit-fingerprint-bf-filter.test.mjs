import test from 'node:test';
import assert from 'node:assert/strict';

import { createKernelTestHarness } from './helpers/kernel-test-harness.mjs';
import { DIRTY } from '../../src/air-contracts/vnode-contract.mjs';
import { doc, el } from './helpers.mjs';

const VP = { width: 1000, height: 800 };

function setup(rules) {
  return createKernelTestHarness(rules);
}

function near(actual, expected, label, eps = 1e-5) {
  assert.ok(
    Number.isFinite(actual) && Math.abs(actual - expected) <= eps,
    `${label}: expected ${actual} to be within ${eps} of ${expected}`,
  );
}

test('inherit-fingerprint: parent inline backdrop-filter updates child backdrop-filter:inherit through STYLE-only dirty', () => {
  const rules = [
    { selector: '.c', declarations: { 'backdrop-filter': 'inherit' } },
    { selector: '.plain', declarations: { color: 'rgb(10, 20, 30)' } },
  ];
  const child = el('div', { className: 'c' });
  const sibling = el('div', { className: 'plain' });
  const parent = el('div', { className: 'p', children: [child, sibling] });
  const root = doc([parent]);
  const harness = setup(rules);
  try {
    harness.resolveTree(root, { viewport: VP });
    assert.deepEqual(harness.getComputedBox(child).backdropFilter, []);
    assert.equal(harness.getComputedBox(sibling).relevant, false, 'sibling without box extras stays irrelevant');

    parent.style.backdropFilter = 'blur(9px)';
    harness.resolveDirty([{ node: parent, mask: DIRTY.STYLE }], { viewport: VP });
    assert.deepEqual(harness.getComputedBox(child).backdropFilter, [{ type: 'blur', value: 9 }]);

    parent.style.backdropFilter = 'blur(4px)';
    harness.resolveDirty([{ node: parent, mask: DIRTY.STYLE }], { viewport: VP });
    assert.deepEqual(harness.getComputedBox(child).backdropFilter, [{ type: 'blur', value: 4 }]);

    parent.style.backdropFilter = 'none';
    harness.resolveDirty([{ node: parent, mask: DIRTY.STYLE }], { viewport: VP });
    assert.deepEqual(harness.getComputedBox(child).backdropFilter, []);

    const fresh = setup(rules);
    try {
      fresh.resolveTree(root, { viewport: VP });
      assert.deepEqual(
        harness.getComputedBox(child).backdropFilter,
        fresh.getComputedBox(child).backdropFilter,
      );
    } finally {
      fresh.dispose();
    }
  } finally {
    harness.dispose();
  }
});

test('inherit-fingerprint: parent inline filter updates child filter:inherit through STYLE-only dirty', () => {
  const rules = [
    { selector: '.c', declarations: { filter: 'inherit' } },
  ];
  const child = el('div', { className: 'c' });
  const parent = el('div', { className: 'p', children: [child] });
  const root = doc([parent]);
  const harness = setup(rules);
  try {
    harness.resolveTree(root, { viewport: VP });
    assert.deepEqual(harness.getComputedBox(child).filter, []);

    parent.style.filter = 'blur(3px)';
    harness.resolveDirty([{ node: parent, mask: DIRTY.STYLE }], { viewport: VP });
    assert.deepEqual(harness.getComputedBox(child).filter, [{ type: 'blur', value: 3 }]);

    parent.style.filter = 'blur(6px) contrast(1.5)';
    harness.resolveDirty([{ node: parent, mask: DIRTY.STYLE }], { viewport: VP });
    const steps = harness.getComputedBox(child).filter;
    assert.equal(steps.length, 2);
    assert.equal(steps[0].type, 'blur');
    near(steps[0].value, 6, 'blur 6');
    assert.equal(steps[1].type, 'contrast');
    near(steps[1].value, 1.5, 'contrast 1.5');

    parent.style.filter = 'none';
    harness.resolveDirty([{ node: parent, mask: DIRTY.STYLE }], { viewport: VP });
    assert.deepEqual(harness.getComputedBox(child).filter, []);
  } finally {
    harness.dispose();
  }
});

test('inherit-fingerprint: text-stroke and text-shadow fingerprints do not mask each other', () => {
  const rules = [
    {
      selector: '.c',
      declarations: { 'text-shadow': 'inherit', '-webkit-text-stroke': 'inherit' },
    },
  ];
  const child = el('div', { className: 'c' });
  const parent = el('div', { className: 'p', children: [child] });
  const root = doc([parent]);
  const harness = setup(rules);
  try {
    parent.style.textShadow = '1px 2px 3px rgb(10, 20, 30)';
    parent.style.webkitTextStroke = '2px rgb(200, 10, 10)';
    harness.resolveTree(root, { viewport: VP });
    let box = harness.getComputedBox(child);
    assert.equal(box.textShadow.length, 1);
    near(box.textShadow[0].offsetX, 1, 'initial shadow offsetX');
    near(box.textStroke.width, 2, 'initial stroke width');
    near(box.textStroke.color.r, 200 / 255, 'initial stroke red');

    // Change ONLY text-shadow; text-stroke stays fixed.
    parent.style.textShadow = '4px 5px 6px rgb(30, 40, 50)';
    harness.resolveDirty([{ node: parent, mask: DIRTY.STYLE }], { viewport: VP });
    box = harness.getComputedBox(child);
    near(box.textShadow[0].offsetX, 4, 'updated shadow offsetX');
    near(box.textStroke.width, 2, 'unchanged stroke stays inherited');

    // Change ONLY text-stroke; text-shadow stays fixed.
    parent.style.webkitTextStroke = '5px rgb(0, 128, 0)';
    harness.resolveDirty([{ node: parent, mask: DIRTY.STYLE }], { viewport: VP });
    box = harness.getComputedBox(child);
    near(box.textShadow[0].offsetX, 4, 'unchanged shadow stays inherited');
    near(box.textStroke.width, 5, 'text-stroke fingerprint change reaches inherit child');
    near(box.textStroke.color.g, 128 / 255, 'stroke green');
    near(box.textStroke.color.r, 0, 'stroke red');

    const fresh = setup(rules);
    try {
      fresh.resolveTree(root, { viewport: VP });
      const freshBox = fresh.getComputedBox(child);
      assert.deepEqual(box.textShadow, freshBox.textShadow);
      assert.deepEqual(box.textStroke, freshBox.textStroke);
    } finally {
      fresh.dispose();
    }
  } finally {
    harness.dispose();
  }
});

test('inherit-fingerprint: sibling without inherit is not dirtied when parent fingerprint is unchanged', () => {
  const rules = [
    { selector: '.c', declarations: { 'backdrop-filter': 'inherit', filter: 'inherit' } },
    { selector: '.sib', declarations: { color: 'rgb(1, 2, 3)' } },
  ];
  const child = el('div', { className: 'c' });
  const sibling = el('div', { className: 'sib' });
  const parent = el('div', { className: 'p', children: [child, sibling] });
  const root = doc([parent]);
  const harness = setup(rules);
  try {
    const initial = harness.resolveTree(root, { viewport: VP });
    const siblingRecord = Array.from(initial.stylesV2.get(sibling));
    const childRecord = Array.from(initial.stylesV2.get(child));

    // Inline `width` is not part of the inherited fingerprint (no inherited
    // property changed), so children stay cache hits (same row content and not
    // listed in recomputedNodes under the kernel's diff-based dirty contract).
    parent.style.width = '50px';
    const dirty = harness.resolveDirty([{ node: parent, mask: DIRTY.STYLE }], { viewport: VP });
    assert.ok(dirty.recomputedNodes.includes(parent), 'parent itself recomputed');
    assert.deepEqual(Array.from(dirty.stylesV2.get(sibling)), siblingRecord, 'sibling without inherit keeps its row');
    assert.deepEqual(Array.from(dirty.stylesV2.get(child)), childRecord, 'inherit child keeps its row when fingerprint unchanged');
    assert.ok(!dirty.recomputedNodes.includes(sibling), 'sibling not recomputed');
    assert.ok(!dirty.recomputedNodes.includes(child), 'child not recomputed');
  } finally {
    harness.dispose();
  }
});
