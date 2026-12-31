import test from 'node:test';
import assert from 'node:assert/strict';

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { createKernelTestHarness } from './helpers/kernel-test-harness.mjs';
import { createValueCoreAdapter } from '../../src/air-style/value-core-adapter.mjs';
import { doc, el } from './helpers.mjs';

const VP = { width: 1000, height: 800 };
const CORE_WASM_PATH = fileURLToPath(
  new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url),
);
const coreExports = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(CORE_WASM_PATH))),
  {},
).exports;
const valueAdapter = createValueCoreAdapter({ exports: coreExports, memory: coreExports.memory });

function resolveAll(rules, nodes) {
  const harness = createKernelTestHarness(rules);
  const res = harness.resolveTree(doc(nodes), { viewport: VP });
  return { harness, res };
}

// M712 (M696 MEDIUM gap #3): brick-breaker title geometry.
// .title-slash declares `transform: skewX(-18deg) translateY(.05em)` and no
// transform-origin longhand. CSS default origin is 50% 50% (box center), but the
// resolver used to return a null box-extras record for a transform-only element,
// so every side-record consumer fell back to the box top-left (0, 0) and the
// skewed slash painted ~13px left of Chrome. The record must now carry the
// explicit default token whenever a non-none transform is effective.
test('M712: skewX without transform-origin emits the CSS-default center origin side record', () => {
  const slash = el('span', { className: 'title-slash' });
  const plain = el('div');
  const noneT = el('div', { style: { transform: 'none' } });
  const explicit = el('span', { className: 'org-lt' });
  const { harness, res } = resolveAll([
    { selector: '.title-slash', declarations: { transform: 'skewX(-18deg) translateY(.05em)', fontSize: '100px' } },
    { selector: '.org-lt', declarations: { transform: 'skewX(-18deg)', transformOrigin: 'left top' } },
  ], [slash, plain, noneT, explicit]);
  try {
    const slashBox = harness.getComputedBox(slash);
    assert.equal(slashBox.relevant, true, 'transform-only element must produce a computed box record');
    assert.deepEqual(slashBox.transformOrigin, { x: '50%', y: '50%', z: null });
    // The transform itself still interns the skew matrix (tan(-18deg)).
    const matrices = res.sideTablesV2.transforms.map((row) => row.matrix);
    assert.ok(matrices.length >= 1);
    const tan = Math.tan((-18 * Math.PI) / 180);
    assert.ok(matrices.some((m) => Math.abs(m[2] - tan) < 1e-5 && m[0] === 1 && m[3] === 1),
      `expected skew matrix in ${JSON.stringify(matrices)}`);
    // Mutation teeth: kernel parseTransform of the slash value keeps the skewX term.
    const parsed = valueAdapter.parseTransform('skewX(-18deg) translateY(.05em)', {
      parentFontSize: 100, rootFontSize: 16, viewport: VP,
    });
    assert.ok(Math.abs(parsed[2] - tan) < 1e-5);
    assert.ok(Math.abs(parsed[5] - 5) < 1e-5);

    // Untransformed and transform:none elements stay record-free (relevant false).
    assert.equal(harness.getComputedBox(plain).relevant, false);
    assert.equal(harness.getComputedBox(noneT).relevant, false);
    // An explicit origin longhand still wins over the emitted default.
    assert.deepEqual(harness.getComputedBox(explicit).transformOrigin, { x: '0%', y: '0%', z: null });
  } finally {
    harness.dispose();
  }
});

test('M712: brick title trio resolves stroke width/alpha and slash default origin together', () => {
  const outline = el('span', { className: 'title-outline' });
  const slash = el('span', { className: 'title-slash' });
  const solid = el('span', { className: 'title-solid' });
  const { harness } = resolveAll([
    { selector: '.title-outline', declarations: { color: 'transparent', '-webkit-text-stroke': '1.6px rgba(237, 245, 250, .75)' } },
    { selector: '.title-slash', declarations: { transform: 'skewX(-18deg) translateY(.05em)', fontSize: '100px' } },
    { selector: '.title-solid', declarations: { color: '#ffb03a' } },
  ], [outline, slash, solid]);
  try {
    const stroke = harness.getComputedBox(outline).textStroke;
    assert.ok(Math.abs(stroke.width - 1.6) < 1e-6, `stroke width ${stroke.width}`);
    assert.ok(Math.abs(stroke.color.a - 0.75) < 1e-6, 'stroke alpha .75 must survive verbatim');
    assert.ok(Math.abs(stroke.color.r - 237 / 255) < 1e-6);
    assert.ok(Math.abs(stroke.color.g - 245 / 255) < 1e-6);
    assert.ok(Math.abs(stroke.color.b - 250 / 255) < 1e-6);
    assert.deepEqual(harness.getComputedBox(slash).transformOrigin, { x: '50%', y: '50%', z: null });
    assert.equal(harness.getComputedBox(solid).relevant, false);
  } finally {
    harness.dispose();
  }
});
