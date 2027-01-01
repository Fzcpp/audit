// M771 (HOT2 filters hotpath allocation/lookup reduction): equivalence and
// aliasing regression tests for the allocation-free scalar rewrites in
// src/air-composite/filters.mjs. Pure Node, no browser.
//
// Covers:
//  1. Scalar composeFilterMatrices/applyFilterMatrix/multiplyColorMatrices
//     match independent reference math (bit-for-bit for IEEE doubles).
//  2. Validation error kinds and messages are preserved for malformed inputs.
//  3. Returned results are fresh objects/arrays and never alias frozen or
//     caller-owned inputs (aliasing hazard).
//  4. parseCssFilter / buildFilterState keep exact serialized shapes and
//     repeated parses with the same string return deep-equal fresh results.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  applyFilterMatrix,
  buildFilterMatrix,
  buildFilterState,
  composeFilterMatrices,
  filterMatrixFor,
  multiplyColorMatrices,
  parseCssFilter,
  parseCssFilterChain,
} from '../../src/air-composite/filters.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

const valueCoreInstance = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(fileURLToPath(
    new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
  )))),
  {},
);
const valueCoreAdapter = createValueCoreAdapter({
  exports: valueCoreInstance.exports,
  memory: valueCoreInstance.exports.memory,
});
const priorValueCoreProvider = getValueCoreAdapterProvider();

test.before(() => {
  setValueCoreAdapterProvider(() => valueCoreAdapter);
});
test.after(() => {
  setValueCoreAdapterProvider(priorValueCoreProvider);
});

function refCompose(steps) {
  let matrix = [1, 0, 0, 0, 1, 0, 0, 0, 1];
  let offset = [0, 0, 0];
  let alpha = 1;
  for (const step of steps) {
    const s = step.matrix;
    const o = step.offset || [0, 0, 0];
    const next = new Array(9);
    for (let r = 0; r < 3; r += 1) {
      for (let c = 0; c < 3; c += 1) {
        next[r * 3 + c] = s[r * 3] * matrix[c] + s[r * 3 + 1] * matrix[3 + c] + s[r * 3 + 2] * matrix[6 + c];
      }
    }
    const nextOffset = [0, 1, 2].map(
      (r) => s[r * 3] * offset[0] + s[r * 3 + 1] * offset[1] + s[r * 3 + 2] * offset[2] + o[r],
    );
    matrix = next;
    offset = nextOffset;
    if (step.alpha !== undefined && step.alpha !== null) alpha *= step.alpha;
  }
  return { matrix, offset, alpha };
}

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);

function refApplyMatrix(matrix, offset, rgb) {
  const r = Number(rgb[0]);
  const g = Number(rgb[1]);
  const b = Number(rgb[2]);
  return [
    clamp01(matrix[0] * r + matrix[1] * g + matrix[2] * b + offset[0]),
    clamp01(matrix[3] * r + matrix[4] * g + matrix[5] * b + offset[1]),
    clamp01(matrix[6] * r + matrix[7] * g + matrix[8] * b + offset[2]),
  ];
}

const CHAINS = [
  'brightness(1.1) contrast(0.9) blur(2px)',
  'saturate(1.4) hue-rotate(35deg) invert(0.25) sepia(0.3)',
  'grayscale(50%) brightness(0.8) contrast(1.2) opacity(0.5)',
  'drop-shadow(1px 2px 3px rgba(0, 0, 0, 0.5))',
  'brightness(1.05) contrast(0.95) saturate(1.1) hue-rotate(-20deg) invert(0.1) sepia(0.2) grayscale(0.1) brightness(0.9)',
];

test('composeFilterMatrices matches independent reference math exactly', () => {
  for (const css of CHAINS) {
    const state = buildFilterState(css);
    const composed = composeFilterMatrices(state.steps);
    const ref = refCompose(state.steps);
    assert.deepEqual(composed.matrix, ref.matrix, `${css}: matrix`);
    assert.deepEqual(composed.offset, ref.offset, `${css}: offset`);
    assert.equal(composed.alpha, ref.alpha, `${css}: alpha`);
  }
  const a = { matrix: [0.5, 0.1, 0.2, 0.0, 1.2, -0.3, 0.7, 0.0, 0.9], offset: [0.1, -0.2, 0.3], alpha: 0.8 };
  const b = { matrix: [0.9, -0.1, 0.3, 0.2, 0.8, 0.1, -0.4, 0.5, 1.0], offset: [-0.05, 0.25, 0.0], alpha: 0.5 };
  assert.deepEqual(composeFilterMatrices([a, b]), refCompose([a, b]), 'arbitrary affine steps');
});

test('multiplyColorMatrices matches rowwise reference and validates messages', () => {
  const a = [0.5, 0.1, 0.2, 0.0, 1.2, -0.3, 0.7, 0.0, 0.9];
  const b = [0.9, -0.1, 0.3, 0.2, 0.8, 0.1, -0.4, 0.5, 1.0];
  const ref = new Array(9);
  for (let r = 0; r < 3; r += 1) {
    for (let c = 0; c < 3; c += 1) {
      ref[r * 3 + c] = a[r * 3] * b[c] + a[r * 3 + 1] * b[3 + c] + a[r * 3 + 2] * b[6 + c];
    }
  }
  assert.deepEqual(multiplyColorMatrices(a, b), ref, 'product');
  assert.throws(() => multiplyColorMatrices('x', b), /multiplyColorMatrices: a must be an array/, TypeError);
  assert.throws(() => multiplyColorMatrices([1, 2, 3], b), /multiplyColorMatrices: a must have 9 entries/, TypeError);
  assert.throws(() => multiplyColorMatrices(a, [1, 2, 3]), /multiplyColorMatrices: b must have 9 entries/, TypeError);
  assert.throws(() => multiplyColorMatrices([NaN, 0, 0, 0, 1, 0, 0, 0, 1], b), /multiplyColorMatrices: a\[0\] must be finite/, RangeError);
  assert.throws(() => multiplyColorMatrices(a, [1, 0, 0, 0, 1, 0, 0, 0, Infinity]), /multiplyColorMatrices: b\[8\] must be finite/, RangeError);
});

test('applyFilterMatrix matches reference per-branch math and keeps error contract', () => {
  for (const css of CHAINS) {
    const state = buildFilterState(css);
    for (const rgb of [[0.2, 0.4, 0.6], [0.5, 0.25, 0.75, 0.5], [1, 0, 1, 1]]) {
      // Reference: stepwise clamp, then premultiply by alpha.
      let r = Number(rgb[0]);
      let g = Number(rgb[1]);
      let b = Number(rgb[2]);
      for (const step of state.steps) {
        [r, g, b] = refApplyMatrix(step.matrix, step.offset, [r, g, b]);
      }
      const aOut = clamp01((rgb.length >= 4 ? clamp01(rgb[3]) : 1) * state.alpha);
      const ref = [r * aOut, g * aOut, b * aOut];
      if (rgb.length >= 4 || aOut !== 1) ref.push(aOut);
      assert.deepEqual(applyFilterMatrix(state, rgb), ref, `${css} rgb=${JSON.stringify(rgb)} descriptor`);
      if (state.steps.length === 1) {
        const single = applyFilterMatrix({ matrix: state.steps[0].matrix, offset: state.steps[0].offset, alpha: state.alpha }, rgb);
        assert.deepEqual(single, ref, `${css}: single-step object branch`);
        const arrayForm = state.steps[0].matrix.slice();
        arrayForm.offset = state.steps[0].offset;
        arrayForm.alpha = state.alpha;
        assert.deepEqual(applyFilterMatrix(arrayForm, rgb), ref, `${css}: array branch`);
      }
    }
  }
  const matrix = [1, 0, 0, 0, 1, 0, 0, 0, 1];
  assert.throws(() => applyFilterMatrix({ steps: [{ matrix: [0, 1] }] }, [1, 1, 1]), /each step needs a 9-element matrix/, TypeError);
  assert.throws(() => applyFilterMatrix({ steps: [{ matrix, offset: 'x' }] }, [1, 1, 1]), /applyFilterMatrix: step.offset must be an array/, TypeError);
  assert.throws(() => applyFilterMatrix({ steps: [{ matrix, offset: [0, 0] }] }, [1, 1, 1]), /applyFilterMatrix: step.offset must have 3 entries/, TypeError);
  assert.throws(() => applyFilterMatrix({ steps: [{ matrix, offset: [0, NaN, 0] }] }, [1, 1, 1]), /applyFilterMatrix: step.offset\[1\] must be finite/, RangeError);
  assert.throws(() => applyFilterMatrix(matrix, [1, 1, 1], 'x'), /applyFilterMatrix: offset must be a 3-element array/, TypeError);
  assert.throws(() => applyFilterMatrix(matrix, [1, 1, 1], [0, 0, 'x']), /applyFilterMatrix: offset\[2\] must be finite/, RangeError);
  assert.throws(() => applyFilterMatrix({ matrix, offset: [0, 0, 'x'] }, [0.5, 0.5, 0.5]), /applyFilterMatrix: offset\[2\] must be finite/, RangeError);
  assert.throws(() => applyFilterMatrix({ matrix, offset: 'x' }, [0.5, 0.5, 0.5]), /applyFilterMatrix: offset must be an array/, TypeError);
  assert.throws(() => applyFilterMatrix([1, 0, 0], [1, 1, 1]), /applyFilterMatrix: matrix must be a 9-element array/, TypeError);
  const withOffset = { matrix, offset: [0, 0, 0] };
  assert.deepEqual(applyFilterMatrix(withOffset, [0.5, 0.5, 0.5]), [0.5, 0.5, 0.5], 'matrix-object branch');
  assert.throws(() => applyFilterMatrix({ matrix: [1, 0, 0, 0, 1, 0, 0, 0, NaN], offset: [0, 0, 0] }, [0.5, 0.5, 0.5]), /applyFilterMatrix: matrix\[8\] must be finite/, RangeError);
});

test('composeFilterMatrices keeps error kinds/messages and never mutates or aliases inputs', () => {
  const frozen = Object.freeze({
    matrix: Object.freeze([1, 0, 0, 0, 1, 0, 0, 0, 1]),
    offset: Object.freeze([0, 0, 0]),
    alpha: 1,
  });
  const out = composeFilterMatrices([frozen, frozen]);
  assert.deepEqual(out.matrix, [1, 0, 0, 0, 1, 0, 0, 0, 1], 'frozen identity compose');
  assert.notEqual(out.matrix, frozen.matrix, 'output matrix is fresh, not aliased');
  assert.notEqual(out.offset, frozen.offset, 'output offset is fresh, not aliased');
  out.matrix[0] = 99;
  out.offset[0] = 99;
  assert.equal(frozen.matrix[0], 1, 'mutating output leaves frozen input intact');
  assert.equal(frozen.offset[0], 0, 'mutating output offset leaves frozen input intact');

  assert.throws(() => composeFilterMatrices(null), /steps must be iterable/, TypeError);
  assert.throws(() => composeFilterMatrices([{ matrix: [1, 2] }]), /each step needs a 9-element matrix/, TypeError);
  assert.throws(() => composeFilterMatrices([{ matrix: [NaN, 0, 0, 0, 1, 0, 0, 0, 1] }]), /composeFilterMatrices: step.matrix\[0\] must be finite/, RangeError);
  assert.throws(() => composeFilterMatrices([{ matrix: frozen.matrix, offset: [0, Infinity, 0] }]), /composeFilterMatrices: step.offset\[1\] must be finite/, RangeError);
  assert.throws(() => composeFilterMatrices([{ matrix: frozen.matrix, offset: [0, 0] }]), /composeFilterMatrices: step.offset must have 3 entries/, TypeError);
  assert.throws(() => composeFilterMatrices([{ matrix: frozen.matrix, offset: 'x' }]), /composeFilterMatrices: step.offset must be an array/, TypeError);
  assert.throws(() => composeFilterMatrices([{ matrix: frozen.matrix, alpha: 'x' }]), /composeFilterMatrices: step.alpha must be finite/, RangeError);
});

test('parseCssFilter/buildFilterState shapes are stable and fresh across repeated string parses', () => {
  for (const css of CHAINS) {
    const first = parseCssFilter(css);
    first.functions.push({ name: 'injected', value: 1, raw: 'injected(1)' });
    first.unsupported.push('injected');
    const second = parseCssFilter(css);
    const third = parseCssFilterChain(css);
    assert.deepEqual(third, second, `${css}: chain alias equal and unaffected by caller mutation`);
    assert.notEqual(second, third, `${css}: fresh parse result objects`);
    const stateA = buildFilterState(css);
    const stateB = buildFilterState(css);
    assert.deepEqual(stateB, stateA, `${css}: repeated buildFilterState deep-equal`);
    assert.notEqual(stateA.steps, stateB.steps, `${css}: fresh steps arrays`);
    assert.notEqual(stateA.matrix, stateB.matrix, `${css}: fresh composed matrices`);
    const snapshot = JSON.parse(JSON.stringify(stateA));
    if (stateA.steps.length > 0) stateA.steps[0].matrix[0] = 12345;
    stateA.matrix[0] = 12345;
    stateA.offset[0] = 12345;
    const stateC = buildFilterState(css);
    assert.deepEqual(stateC, snapshot, `${css}: caller mutation never poisons later builds`);
  }
  const longChain = 'brightness(1.1) contrast(0.9) saturate(1.2) hue-rotate(10deg) invert(0.1) sepia(0.2) grayscale(0.1) brightness(0.8) contrast(1.1)';
  const truncated = buildFilterState(longChain);
  assert.equal(truncated.truncated, true, 'over-budget chain truncated flag');
  assert.equal(truncated.steps.length, 8, 'matrix steps capped at FILTER_MAX_OPS');
  assert.ok(truncated.unsupported.includes('chain>8'), 'chain>8 flagged');
  const withOpacity = buildFilterState('opacity(0.5) brightness(0.8) opacity(0.5) opacity(0.5) opacity(0.5) opacity(0.5) opacity(0.5) opacity(0.5) opacity(0.5) opacity(0.5)');
  const expectedAlpha = 0.5 * 0.5 * 0.5 * 0.5 * 0.5 * 0.5 * 0.5 * 0.5 * 0.5;
  assert.ok(Math.abs(withOpacity.alpha - expectedAlpha) <= 1e-15, 'opacity folds every entry even past the step cap');
  assert.equal(withOpacity.steps.length, 1, 'only matrix steps count against the cap');
  const base = filterMatrixFor('brightness', 1.5);
  const mat = buildFilterMatrix('brightness(1.5)');
  assert.deepEqual(mat.composed.matrix, base.matrix, 'buildFilterMatrix string chain composes like filterMatrixFor');
});
