import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { createValueCoreAdapter } from '../../src/air-style/value-core-adapter.mjs';
import { resolveTransformPercentMatrix } from '../../src/air-style/transform-percent.mjs';
import { createKernelTestHarness } from './helpers/kernel-test-harness.mjs';
import { STYLE_V2_SIDE_REF } from '../../src/air-contracts/style-record-v2.mjs';
import { doc, el } from './helpers.mjs';

// M922: percentage translates resolve against the element's OWN border box
// (CSS Transforms L1 §5.2), never the viewport. parseTransform therefore
// returns a { matrix, pctW, pctH } record for %-bearing lists (matrix =
// fully composed list with % terms zeroed; pctW/pctH = translation-column
// coefficient vectors in percent units, already weighted by the linear
// prefix preceding each translate) and internTransform stores that record
// shape behind TRANSFORM_REF. resolveTransformPercentMatrix folds a record
// (or a plain matrix) back to a 6-number matrix for a concrete border box.
//
// parseTransform is the real value kernel (unified dist core bound through
// value-core-adapter); the retired JS value parser is not used as an oracle.

const VP = { width: 1000, height: 900 };

const CORE_WASM_URL = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);
const coreInstance = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(fileURLToPath(CORE_WASM_URL)))),
  {},
);
const valueAdapter = createValueCoreAdapter({
  exports: coreInstance.exports,
  memory: coreInstance.exports.memory,
});

const parseTransform = (text, options) => valueAdapter.parseTransform(text, options);

function nearMatrix(actual, expected, eps = 1e-9) {
  assert.ok(Array.isArray(actual), 'matrix present');
  assert.equal(actual.length, 6);
  for (let i = 0; i < 6; i += 1) {
    assert.ok(Math.abs(actual[i] - expected[i]) < eps, `matrix[${i}] ${actual[i]} != ${expected[i]}`);
  }
}

test('m922 translateX(-50%) defers the percentage against the border-box width', () => {
  const parsed = parseTransform('translateX(-50%)', { viewport: VP });
  assert.ok(!Array.isArray(parsed), 'percent list returns a record, not a bare matrix');
  nearMatrix(parsed.matrix, [1, 0, 0, 1, 0, 0]);
  assert.deepEqual(parsed.pctW, [-50, 0]);
  assert.deepEqual(parsed.pctH, [0, 0]);
  // 200px-wide element in a 1000px viewport: -50% of the ELEMENT is -100px,
  // not -50% of the viewport (-500px).
  nearMatrix(resolveTransformPercentMatrix(parsed, 200, 80), [1, 0, 0, 1, -100, 0]);
  // Resizing the element (or the viewport) must not change the coefficient,
  // only the folded translation.
  nearMatrix(resolveTransformPercentMatrix(parsed, 400, 80), [1, 0, 0, 1, -200, 0]);
});

test('m922 translateY(-50%) defers against the border-box height', () => {
  const parsed = parseTransform('translateY(-50%)', { viewport: VP });
  assert.deepEqual(parsed.pctW, [0, 0]);
  assert.deepEqual(parsed.pctH, [0, -50]);
  nearMatrix(resolveTransformPercentMatrix(parsed, 200, 80), [1, 0, 0, 1, 0, -40]);
});

test('m922 mixed translate(50%, 10px) keeps px parts absolute and % parts deferred', () => {
  const parsed = parseTransform('translate(50%, 10px)', { viewport: VP });
  nearMatrix(parsed.matrix, [1, 0, 0, 1, 0, 10]);
  assert.deepEqual(parsed.pctW, [50, 0]);
  assert.deepEqual(parsed.pctH, [0, 0]);
  nearMatrix(resolveTransformPercentMatrix(parsed, 200, 80), [1, 0, 0, 1, 100, 10]);
});

test('m922 translate3d percentages defer like translate', () => {
  const parsed = parseTransform('translate3d(25%, -10%, 5px)', { viewport: VP });
  assert.ok(!Array.isArray(parsed));
  assert.deepEqual(parsed.pctW, [25, 0]);
  assert.deepEqual(parsed.pctH, [0, -10]);
  nearMatrix(resolveTransformPercentMatrix(parsed, 200, 80), [1, 0, 0, 1, 50, -8]);
});

test('m922 nested percentage translates accumulate in list order', () => {
  const parsed = parseTransform('translateX(50%) translateX(10%) translateY(25%)', { viewport: VP });
  assert.deepEqual(parsed.pctW, [60, 0]);
  assert.deepEqual(parsed.pctH, [0, 25]);
  nearMatrix(resolveTransformPercentMatrix(parsed, 200, 80), [1, 0, 0, 1, 120, 20]);
});

test('m922 percentage after a linear prefix inherits the prefix weighting', () => {
  // scale(2) before the translate: the % term is used as a point offset by
  // the whole list product, so it lands doubled — same as resolving the
  // percentage to px first and then composing.
  const scaled = parseTransform('scale(2) translateX(50%)', { viewport: VP });
  nearMatrix(resolveTransformPercentMatrix(scaled, 200, 80), [2, 0, 0, 2, 200, 0]);
  // A following scale must NOT double the earlier percentage translation.
  const scaledAfter = parseTransform('translateX(50%) scale(2)', { viewport: VP });
  nearMatrix(resolveTransformPercentMatrix(scaledAfter, 200, 80), [2, 0, 0, 2, 100, 0]);
  // rotate(90deg) maps +x onto +y: translateX(50%) of a 200px box -> +100 ty.
  const rotated = parseTransform('rotate(90deg) translateX(50%)', { viewport: VP });
  nearMatrix(resolveTransformPercentMatrix(rotated, 200, 80), [0, 1, -1, 0, 0, 100], 1e-6);
});

test('m922 calc() percentages split into absolute + coefficient parts', () => {
  const parsed = parseTransform('translateX(calc(50% - 10px))', { viewport: VP });
  nearMatrix(parsed.matrix, [1, 0, 0, 1, -10, 0]);
  assert.deepEqual(parsed.pctW, [50, 0]);
  nearMatrix(resolveTransformPercentMatrix(parsed, 200, 80), [1, 0, 0, 1, 90, 0]);
  const scaledCalc = parseTransform('translateX(calc(50% * 2))', { viewport: VP });
  assert.deepEqual(scaledCalc.pctW, [100, 0]);
  nearMatrix(resolveTransformPercentMatrix(scaledCalc, 200, 80), [1, 0, 0, 1, 200, 0]);
});

test('m922 nonlinear percentage expressions are invalid transforms', () => {
  // clamp() branches on the base: no single coefficient can represent it.
  assert.equal(parseTransform('translateX(clamp(10px, 50%, 120px))', { viewport: VP }), null);
  assert.equal(parseTransform('translateX(min(50%, 120px))', { viewport: VP }), null);
  // % under a division is nonlinear in the base as well.
  assert.equal(parseTransform('translateX(calc(100px / (1% + 1%)))', { viewport: VP }), null);
});

test('m922 non-% transforms are unchanged plain matrices', () => {
  const plain = parseTransform('translate(10px, 20px) scale(2)', { viewport: VP });
  assert.ok(Array.isArray(plain));
  nearMatrix(plain, [2, 0, 0, 2, 10, 20]);
  // Zero coefficient vectors ride along non-enumerably: iteration, spread
  // and JSON still see exactly six numbers.
  assert.deepEqual(plain.pctW, [0, 0]);
  assert.deepEqual(plain.pctH, [0, 0]);
  assert.deepEqual(Object.keys(plain), ['0', '1', '2', '3', '4', '5']);
  assert.deepEqual([...plain], [...plain]);
  assert.equal(JSON.stringify(plain), '[2,0,0,2,10,20]');
  nearMatrix(resolveTransformPercentMatrix(plain, 200, 80), [2, 0, 0, 2, 10, 20]);
  // vw/vh/em lengths stay absolute fractions of their own bases.
  nearMatrix(parseTransform('translateX(50vw)', { viewport: VP }), [1, 0, 0, 1, 500, 0]);
  nearMatrix(parseTransform('translateY(2em)', { viewport: VP, parentFontSize: 20 }), [1, 0, 0, 1, 0, 40]);
});

test('m922 matrix() parameters stay unitless numbers (no percent translate)', () => {
  // Per spec matrix() takes <number>s; a % there is a number percentage,
  // never a border-box-relative translate. Existing behavior is kept.
  const parsed = parseTransform('matrix(1, 0, 0, 1, 50%, 0)', { viewport: VP });
  assert.ok(Array.isArray(parsed));
  nearMatrix(parsed, [1, 0, 0, 1, 0.5, 0]);
  nearMatrix(resolveTransformPercentMatrix(parsed, 200, 80), [1, 0, 0, 1, 0.5, 0]);
});

test('m922 resolveTransformPercentMatrix returns null on malformed shapes and propagates hostile getters', () => {
  assert.equal(resolveTransformPercentMatrix(null, 200, 80), null);
  assert.equal(resolveTransformPercentMatrix(undefined, 200, 80), null);
  assert.equal(resolveTransformPercentMatrix('translateX(50%)', 200, 80), null);
  assert.equal(resolveTransformPercentMatrix([1, 0, 0], 200, 80), null);
  assert.equal(resolveTransformPercentMatrix([1, 0, 0, 1, NaN, 0], 200, 80), null);
  assert.equal(resolveTransformPercentMatrix({ matrix: [1, 0, 0, 1, 0, Infinity] }, 200, 80), null);
  const hostile = {};
  Object.defineProperty(hostile, 'pctW', {
    enumerable: true,
    get() { throw new Error('boom'); },
  });
  hostile.matrix = [1, 0, 0, 1, 5, 6];
  assert.throws(
    () => resolveTransformPercentMatrix(hostile, 200, 80),
    (err) => err instanceof Error && err.message === 'boom',
  );
  // Non-finite box sizes count as 0, mirroring air-input's % fallback.
  const parsed = parseTransform('translateX(-50%)', { viewport: VP });
  nearMatrix(resolveTransformPercentMatrix(parsed, NaN, undefined), [1, 0, 0, 1, 0, 0]);
  // Legacy { pctX, pctY } pairs still resolve.
  nearMatrix(
    resolveTransformPercentMatrix({ matrix: [1, 0, 0, 1, 0, 0], pctX: -50, pctY: 25 }, 200, 80),
    [1, 0, 0, 1, -100, 20],
  );
});

test('m922 percent translates intern as records behind TRANSFORM_REF', () => {
  const centered = el('div', { style: { transform: 'translateX(-50%)' } });
  const shifted = el('div', { style: { transform: 'translate(10px, 20px)' } });
  const again = el('div', { style: { transform: 'translateX(-50%)' } });
  const root = doc([centered, shifted, again]);
  const h = createKernelTestHarness([]);
  try {
    h.resolveTree(root, { viewport: VP });
    const refCentered = h.getStyleRecordV2(centered)[STYLE_V2_SIDE_REF.transformTableId];
    const refAgain = h.getStyleRecordV2(again)[STYLE_V2_SIDE_REF.transformTableId];
    const refShifted = h.getStyleRecordV2(shifted)[STYLE_V2_SIDE_REF.transformTableId];
    assert.ok(refCentered > 0, 'percent translate has a transforms side row ref');
    assert.equal(refCentered, refAgain, 'identical percent lists dedupe to one handle');
    assert.notEqual(refCentered, refShifted);
    const transforms = h.getStyleRecordV2SideTables().transforms;
    const entry = transforms[refCentered - 1];
    assert.ok(entry && typeof entry === 'object' && !Array.isArray(entry));
    nearMatrix(entry.matrix, [1, 0, 0, 1, 0, 0]);
    assert.equal(entry.translatePercentX, -50);
    assert.equal(entry.translatePercentY, 0);
    assert.equal(entry.translatePercentCrossX, 0);
    assert.equal(entry.translatePercentCrossY, 0);
    const shiftedEntry = transforms[refShifted - 1];
    nearMatrix(shiftedEntry.matrix, [1, 0, 0, 1, 10, 20]);
    assert.equal(shiftedEntry.translatePercentX, 0);
    assert.equal(shiftedEntry.translatePercentY, 0);
    assert.equal(transforms.length, 2);
    // The record folds against the element box: -50% of 200px is -100px even
    // though the viewport is 1000px wide.
    nearMatrix(
      resolveTransformPercentMatrix(
        { ...entry, pctW: [entry.translatePercentX, 0], pctH: [entry.translatePercentY, 0] },
        200,
        80,
      ),
      [1, 0, 0, 1, -100, 0],
    );
  } finally {
    h.dispose();
  }
});

test('m922 viewport resize does not change the deferred coefficient', () => {
  const wide = parseTransform('translateX(-50%)', { viewport: { width: 1000, height: 900 } });
  const narrow = parseTransform('translateX(-50%)', { viewport: { width: 400, height: 300 } });
  assert.deepEqual(wide.pctW, narrow.pctW);
  assert.deepEqual(wide.pctH, narrow.pctH);
  nearMatrix(wide.matrix, narrow.matrix);
});
