// M1305: CSS filter matrix spec accuracy (brightness / saturate / contrast /
// grayscale / invert / opacity / hue-rotate), pure Node, no browser.
//
// Representation (read from filters.mjs): matrices are row-major 3x3 for
// column vectors (v' = M*v + offset) over NON-premultiplied sRGB [0,1]
// samples, matching blur.mjs GROUP_LAYER_FRAGMENT / filter-exec.mjs shader
// consumption (`plain = texel premul / a; out = chain(plain) * a`). Luma is
// Rec.709 (0.2126, 0.7152, 0.0722) — the CSS Filter Effects 1 §6.1 weights
// (SVG feColorMatrix saturate uses 0.213/0.715/0.072; the module documents
// and exports 0.2126/0.7152/0.0722 and the tests below pin that choice so a
// coefficient swap would go red). `applyFilterMatrix` evaluates steps with a
// [0,1] clamp after every step, then returns PREMULTIPLIED output
// [c*aOut, aOut] with aOut = clamp01(aIn * filterAlpha). `opacity()` folds
// into filterAlpha (never a matrix step); per-step `alpha` is preserved by
// buildFilterMatrix/composeFilterMatrices but not re-applied by
// applyFilterMatrix (m718 contract below).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { approxEqual, approxArray, srcModuleUrl } from './helpers.mjs';
import {
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

const CORE_WASM_URL = new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url);
const coreExports = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(CORE_WASM_URL))),
  {},
).exports;
const CORE_VALUE_BINDING = { exports: coreExports, memory: coreExports.memory };

let priorValueProvider = null;
test.before(() => {
  priorValueProvider = getValueCoreAdapterProvider();
  setValueCoreAdapterProvider(CORE_VALUE_BINDING);
});
test.after(() => {
  setValueCoreAdapterProvider(priorValueProvider);
});

const {
  filterMatrixFor,
  applyFilterMatrix,
  buildFilterMatrix,
  buildFilterState,
  parseCssFilter,
  composeFilterMatrices,
  isIdentityFilterDescriptor,
  FILTER_LUMA_WEIGHTS,
  IDENTITY_COLOR_MATRIX,
  IDENTITY_COLOR_OFFSET,
} = await import(srcModuleUrl('filters.mjs'));

// Unclamped matrix evaluation: exposes exactly what the matrix+offset encode
// (no [0,1] clamp, no premultiply) — used to pin intercepts that the
// stepwise public API clamps away.
function applyRaw(result, rgb) {
  const m = result.matrix;
  const o = result.offset;
  return [
    m[0] * rgb[0] + m[1] * rgb[1] + m[2] * rgb[2] + o[0],
    m[3] * rgb[0] + m[4] * rgb[1] + m[5] * rgb[2] + o[1],
    m[6] * rgb[0] + m[7] * rgb[1] + m[8] * rgb[2] + o[2],
  ];
}

const EPS = 1e-12;
const I3 = [1, 0, 0, 0, 1, 0, 0, 0, 1];

test('M1305 luma export: FILTER_LUMA_WEIGHTS is the Rec.709 triplet, frozen, identity constants available', () => {
  assert.deepEqual(Array.from(FILTER_LUMA_WEIGHTS), [0.2126, 0.7152, 0.0722]);
  approxEqual(FILTER_LUMA_WEIGHTS[0] + FILTER_LUMA_WEIGHTS[1] + FILTER_LUMA_WEIGHTS[2], 1, EPS, 'weights sum to 1 (grey invariant basis)');
  assert.deepEqual(Array.from(IDENTITY_COLOR_MATRIX), I3);
  assert.deepEqual(Array.from(IDENTITY_COLOR_OFFSET), [0, 0, 0]);
});

test('M1305 §6.1 brightness: pure scale; brightness(0) maps any colour to black with alpha preserved', () => {
  const b = filterMatrixFor('brightness', 2);
  approxArray(b.matrix, [2, 0, 0, 0, 2, 0, 0, 0, 2], EPS, 'brightness(2)');
  approxArray(b.offset, [0, 0, 0], EPS, 'brightness has no offset');
  approxArray(applyRaw(b, [0.8, 0.3, 0.1]), [1.6, 0.6, 0.2], EPS, 'raw matrix exceeds 1 (clamp is per step, not in-matrix)');
  approxArray(applyFilterMatrix(b, [0.8, 0.3, 0.1]), [1, 0.6, 0.2], EPS, 'public API clamps after the step');

  const zero = filterMatrixFor('brightness', 0);
  approxArray(zero.matrix, [0, 0, 0, 0, 0, 0, 0, 0, 0], EPS, 'brightness(0) zero matrix');
  approxArray(applyRaw(zero, [0.9, 0.5, 0.2]), [0, 0, 0], EPS, 'black from any colour');
  // Alpha is untouched by a colour step: premultiplied output keeps aIn.
  approxArray(applyFilterMatrix(zero, [0.9, 0.5, 0.2, 0.7]), [0, 0, 0, 0.7], EPS, 'black rgb, alpha 0.7 preserved (premultiplied form)');
  assert.equal(zero.alpha, 1, 'a colour step carries alpha 1');
  approxArray(applyFilterMatrix(zero, [1, 1, 1]), [0, 0, 0], EPS, 'white -> black at brightness(0)');
});

test('M1305 §6.1 grayscale(1): pure red -> Rec.709 luma grey with R==G==B and alpha preserved', () => {
  const g = filterMatrixFor('grayscale', 1);
  for (let row = 0; row < 3; row += 1) {
    approxArray(g.matrix.slice(row * 3, row * 3 + 3), [0.2126, 0.7152, 0.0722], EPS, `grayscale(1) row ${row} = luma (not 0.213/0.715/0.072)`);
  }
  approxArray(applyRaw(g, [1, 0, 0]), [0.2126, 0.2126, 0.2126], EPS, 'pure red luma');
  approxArray(applyRaw(g, [0, 1, 0]), [0.7152, 0.7152, 0.7152], EPS, 'pure green luma dominates');
  approxArray(applyRaw(g, [0, 0, 1]), [0.0722, 0.0722, 0.0722], EPS, 'pure blue luma');
  const mixed = applyRaw(g, [1, 0.4, 0.2]);
  approxArray(mixed, [0.51312, 0.51312, 0.51312], EPS, 'luma of [1,.4,.2]: .2126 + .4*.7152 + .2*.0722 = .51312');
  assert.ok(mixed[0] === mixed[1] && mixed[1] === mixed[2], 'R==G==B exactly at grayscale(1)');
  // Alpha preserved through the public premultiplying API (0.2126*0.6 = 0.12756).
  approxArray(applyFilterMatrix(g, [1, 0, 0, 0.6]), [0.12756, 0.12756, 0.12756, 0.6], EPS, 'grey premultiplied by original alpha');
});

test('M1305 §6.1 saturate: saturate(0) matrix === grayscale(1) matrix; both collapse to the same luma', () => {
  const s0 = filterMatrixFor('saturate', 0);
  const g1 = filterMatrixFor('grayscale', 1);
  approxArray(s0.matrix, g1.matrix, EPS, 'saturate(0) === grayscale(1) elementwise');
  assert.deepEqual(s0.matrix, g1.matrix, 'identical matrices, not merely close (same luma triplets)');
  approxArray(s0.offset, g1.offset, EPS, 'identical offsets');
  for (const rgb of [[1, 0, 0], [0.2, 0.7, 0.4], [1, 1, 1], [0, 0, 0]]) {
    approxArray(applyRaw(s0, rgb), applyRaw(g1, rgb), EPS, `saturate(0) === grayscale(1) on ${rgb}`);
  }
  // Spec form: rows are (1-s)*luma + s*e_i.
  approxArray(filterMatrixFor('saturate', 1).matrix, I3, EPS, 'saturate(1) is identity');
  approxArray(filterMatrixFor('saturate', 2).matrix, [
    1.7874, -0.7152, -0.0722,
    -0.2126, 1.2848, -0.0722,
    -0.2126, -0.7152, 1.9278,
  ], EPS, 'saturate(2) extrapolated');
  approxArray(filterMatrixFor('saturate', 0).matrix.slice(0, 3), [0.2126, 0.7152, 0.0722], EPS, 'saturate(0) row = Rec.709 luma, NOT SVG 0.213/0.715/0.072');
});

test('M1305 §6.1 contrast: slope c with intercept 0.5 - 0.5*c; contrast(0) maps every colour to mid-grey 0.5', () => {
  const two = filterMatrixFor('contrast', 2);
  approxArray(two.matrix, [2, 0, 0, 0, 2, 0, 0, 0, 2], EPS, 'contrast(2) slope');
  approxArray(two.offset, [-0.5, -0.5, -0.5], EPS, 'intercept 0.5 - 0.5*2 = -0.5 (sign-flip guard)');
  approxArray(applyRaw(two, [0, 0, 0]), [-0.5, -0.5, -0.5], EPS, '0 -> -0.5 raw (clamped to 0 by public API)');
  approxArray(applyRaw(two, [1, 1, 1]), [1.5, 1.5, 1.5], EPS, '1 -> 1.5 raw');
  approxArray(applyRaw(two, [0.5, 0.5, 0.5]), [0.5, 0.5, 0.5], EPS, '0.5 is the fixed point at any contrast');

  const zero = filterMatrixFor('contrast', 0);
  approxArray(zero.matrix, [0, 0, 0, 0, 0, 0, 0, 0, 0], EPS, 'contrast(0) zero slope');
  approxArray(zero.offset, [0.5, 0.5, 0.5], EPS, 'contrast(0) intercept 0.5');
  for (const rgb of [[0.9, 0.1, 0.3], [0, 0, 0], [1, 1, 1], [0.25, 0.6, 0.05]]) {
    approxArray(applyRaw(zero, rgb), [0.5, 0.5, 0.5], EPS, `contrast(0) flat mid-grey on ${rgb}`);
    approxArray(applyFilterMatrix(zero, rgb), [0.5, 0.5, 0.5], EPS, 'public API agrees (within range)');
  }
  approxArray(filterMatrixFor('contrast', 0.5).offset, [0.25, 0.25, 0.25], EPS, 'contrast(0.5) intercept 0.5 - 0.25');
  approxArray(filterMatrixFor('contrast', 1).offset, [0, 0, 0], EPS, 'contrast(1) intercept 0');
});

test('M1305 §6.1 invert: invert(1) white<->black; invert(0.5) collapses everything to 0.5 grey', () => {
  const full = filterMatrixFor('invert', 1);
  approxArray(full.matrix, [-1, 0, 0, 0, -1, 0, 0, 0, -1], EPS, 'invert(1) diagonal -1');
  approxArray(full.offset, [1, 1, 1], EPS, 'invert(1) offset 1');
  approxArray(applyRaw(full, [1, 1, 1]), [0, 0, 0], EPS, 'white -> black');
  approxArray(applyRaw(full, [0, 0, 0]), [1, 1, 1], EPS, 'black -> white');
  approxArray(applyRaw(full, [0.2, 0.7, 0.9]), [0.8, 0.3, 0.1], EPS, 'channelwise 1-c');
  approxArray(applyFilterMatrix(full, [1, 1, 1]), [0, 0, 0], EPS, 'public API white -> black');

  const mid = filterMatrixFor('invert', 0.5);
  approxArray(mid.matrix, [0, 0, 0, 0, 0, 0, 0, 0, 0], EPS, 'invert(0.5) zero matrix');
  approxArray(mid.offset, [0.5, 0.5, 0.5], EPS, 'invert(0.5) offset');
  approxArray(applyRaw(mid, [0.1, 0.9, 0.42]), [0.5, 0.5, 0.5], EPS, 'any colour -> mid-grey');
  // invert(1) twice composes to identity pointwise (summary fold
  // a+b-2ab = 0), but the identity predicate is stepwise-exact: a -I step
  // is not an identity step, so the chain stays non-identity (conservative
  // fail-closed — the composed result is still correct via build/compose).
  // NOTE: this corrects the candidate assertion "invert twice is identity
  // descriptor -> true" — the module's documented exact-step semantics win.
  assert.equal(parseCssFilter('invert(1) invert(1)').invert, 0, 'invert summary folds to 0');
  const invTwice = composeFilterMatrices([filterMatrixFor('invert', 1), filterMatrixFor('invert', 1)]);
  approxArray(invTwice.matrix, I3, EPS, 'invert(1) composed twice is identity matrix');
  approxArray(invTwice.offset, [0, 0, 0], EPS, 'invert(1) composed twice has zero offset');
  approxArray(applyFilterMatrix(buildFilterMatrix('invert(1) invert(1)'), [0.2, 0.7, 0.9]), [0.2, 0.7, 0.9], EPS, 'stepwise invert(1) twice returns the colour');
  assert.equal(isIdentityFilterDescriptor('invert(1) invert(1)'), false, 'stepwise-exact predicate: -I steps are never identity steps');
});

test('M1305 §6.1 opacity: matrix is identity and alpha scales; premultiplied rgb follows aIn * filterAlpha', () => {
  const op = filterMatrixFor('opacity', 0.5);
  approxArray(op.matrix, I3, EPS, 'opacity matrix is identity (no colour step)');
  approxArray(op.offset, [0, 0, 0], EPS, 'opacity offset zero');
  assert.equal(op.alpha, 0.5, 'opacity factor lives in .alpha');
  // Module convention: input is non-premultiplied; output is premultiplied by
  // aOut = clamp01(aIn * filterAlpha). Verified against shader expectation.
  approxArray(applyFilterMatrix(op, [1, 0.5, 0.25]), [0.5, 0.25, 0.125, 0.5], EPS, 'aIn=1: rgb premultiplied by 0.5, alpha appended');
  approxArray(applyFilterMatrix(op, [1, 0.5, 0.25, 0.8]), [0.4, 0.2, 0.1, 0.4], EPS, 'aIn=0.8: rgb premultiplied by 0.4, alpha 0.4');
  approxArray(applyFilterMatrix(op, [1, 0.5, 0.25, 1]), [0.5, 0.25, 0.125, 0.5], EPS, 'aIn=1 explicit: same as implicit');

  // Chained path: opacity() folds into filterAlpha, never a matrix step.
  const st = buildFilterState('opacity(0.5) contrast(0.5)');
  assert.equal(st.alpha, 0.5, 'filterAlpha carries opacity');
  approxArray(applyFilterMatrix(st, [0, 0, 0]), [0.125, 0.125, 0.125, 0.5], EPS, 'contrast(0.5) on black = 0.25, premultiplied by 0.5');
  const built = buildFilterMatrix('opacity(0.5)');
  assert.equal(built.steps.length, 0, 'opacity alone produces no colour steps');
  assert.equal(built.alpha, 0.5);
  approxArray(applyFilterMatrix(built, [1, 0.5, 0.25, 0.8]), [0.4, 0.2, 0.1, 0.4], EPS, 'chained opacity agrees with single-step form');

  // Clamping at the API boundary (chain parser rejects, direct API clamps).
  assert.equal(filterMatrixFor('opacity', 2).alpha, 1, 'opacity(2) clamps to 1');
  assert.equal(filterMatrixFor('opacity', -0.25).alpha, 0, 'opacity(-0.25) clamps to 0');
});

test('M1305 §6.1 hue-rotate(0): leaves every colour unchanged; 360deg returns to identity within sin/cos tolerance', () => {
  const h0 = filterMatrixFor('hue-rotate', 0);
  approxArray(h0.matrix, I3, EPS, 'hue-rotate(0) is exactly identity');
  approxArray(h0.offset, [0, 0, 0], EPS, 'hue-rotate offset zero');
  for (const rgb of [[0.3, 0.6, 0.9], [1, 0, 0], [0, 0, 0], [1, 1, 1], [0.123, 0.456, 0.789]]) {
    approxArray(applyRaw(h0, rgb), rgb, EPS, `hue-rotate(0) leaves ${rgb} unchanged`);
    approxArray(applyFilterMatrix(h0, rgb), rgb, EPS, 'public API unchanged');
  }
  const h360 = filterMatrixFor('hue-rotate', 360);
  let maxDev = 0;
  for (let i = 0; i < 9; i += 1) maxDev = Math.max(maxDev, Math.abs(h360.matrix[i] - I3[i]));
  assert.ok(maxDev <= 1e-12, `hue-rotate(360) within sin/cos residue (max dev ${maxDev})`);
  approxArray(applyFilterMatrix(h360, [0.3, 0.6, 0.9]), [0.3, 0.6, 0.9], 1e-12, '360deg returns colour to itself');
  // Stored angle is not normalised (W3C: animations beyond 360deg observable).
  assert.equal(parseCssFilter('hue-rotate(750deg)').hueRotateDeg, 750);
});

test('M1305 §6.1 luma internal consistency: every saturate/grayscale/hue row sums to 1 (grey invariant)', () => {
  const samples = [0.4, 0.4, 0.4];
  for (const v of [0, 0.25, 0.5, 0.75, 1, 1.5, 2, 3]) {
    for (const [name, val] of [['grayscale', v], ['saturate', Math.max(0, v)]]) {
      const m = filterMatrixFor(name, val).matrix;
      const out = applyRaw(filterMatrixFor(name, val), samples);
      approxArray(out, samples, 1e-12, `${name}(${val}) leaves mid-grey invariant (rows sum to 1)`);
      for (let r = 0; r < 3; r += 1) {
        approxEqual(m[r * 3] + m[r * 3 + 1] + m[r * 3 + 2], 1, 1e-12, `${name}(${val}) row ${r} sum`);
      }
    }
  }
  for (const deg of [-90, -37, 37, 90, 180, 270, 750]) {
    const m = filterMatrixFor('hue-rotate', deg);
    approxArray(applyRaw(m, samples), samples, 1e-12, `hue-rotate(${deg}) leaves grey invariant`);
  }
});

test('M1305 m718 contract: per-step alpha is preserved by build/compose but not re-applied by applyFilterMatrix', () => {
  const halved = buildFilterMatrix({
    steps: [{ name: 'opacity-step', matrix: I3, offset: [0, 0, 0], alpha: 0.5 }],
    alpha: 1,
  });
  assert.equal(halved.steps[0].alpha, 0.5, 'buildFilterMatrix preserves per-step alpha');
  assert.equal(halved.alpha, 1, 'descriptor alpha stays the top-level alpha');
  assert.equal(composeFilterMatrices(halved.steps).alpha, 0.5, 'composition multiplies preserved step alpha');
  // applyFilterMatrix applies the descriptor alpha only (pre-existing
  // stepwise contract: every step alpha is 1 and the descriptor alpha
  // carries opacity) — a bare step list with alpha on the step alone does
  // NOT halve (m718-gaps pin). This test pins that the two views agree:
  // the value must be applied via the descriptor alpha to take effect.
  assert.deepEqual(applyFilterMatrix(halved, [1, 0.5, 0.25]), [1, 0.5, 0.25], 'step alpha alone does not re-apply (documented contract)');
  assert.deepEqual(applyFilterMatrix(filterMatrixFor('opacity', 0.5), [1, 0.5, 0.25]), [0.5, 0.25, 0.125, 0.5], 'single-step opacity form applies its alpha directly');
  const withAlpha = buildFilterMatrix({ steps: [{ matrix: I3, offset: [0, 0, 0], alpha: 1 }], alpha: 0.5 });
  assert.deepEqual(applyFilterMatrix(withAlpha, [1, 0.5, 0.25]), [0.5, 0.25, 0.125, 0.5], 'descriptor alpha applied once, premultiplied');
});

test('M1305 omitted-arg noop shell: filterMatrixFor defaults drive isNoopFunctionEntry, not return-true', async () => {
  const mod = await import(srcModuleUrl('filters.mjs'));
  const { isIdentityFilterPlan } = mod;
  const base = { supported: true, unsupported: [], bounds: [0, 0, 10, 10], role: 'filter', kind: 9, color: [1, 1, 1, 1] };
  // A functions-only shell with an omitted argument must NOT read as noop
  // identity for grayscale/sepia/invert (omitted default = 1, full effect):
  for (const name of ['grayscale', 'sepia', 'invert']) {
    assert.equal(
      isIdentityFilterPlan({ ...base, functions: [{ name, value: undefined }] }),
      false, `${name}() omitted shell is NOT identity (omitted default 1 = full effect)`,
    );
  }
  // Brightness/contrast/saturate/opacity/hue-rotate omitted shells ARE noop:
  for (const name of ['brightness', 'contrast', 'saturate', 'hue-rotate']) {
    assert.equal(
      isIdentityFilterPlan({ ...base, functions: [{ name, value: undefined }] }),
      true, `${name}() omitted shell IS identity (omitted default is identity)`,
    );
  }
  assert.equal(
    isIdentityFilterPlan({ ...base, functions: [{ name: 'opacity', value: undefined }] }),
    true, 'opacity() omitted shell IS identity',
  );
});

test('M1305 row-major wiring: coefficients land in (row, col) over (R,G,B) — a transposed matrix would fail', () => {
  // saturate(2) has distinct off-diagonals; transposition would move
  // -0.7152 from [1] to [3]. Pin the exact flat order.
  const s2 = filterMatrixFor('saturate', 2).matrix;
  approxArray(s2, [
    1.7874, -0.7152, -0.0722,
    -0.2126, 1.2848, -0.0722,
    -0.2126, -0.7152, 1.9278,
  ], EPS, 'row-major layout of saturate(2)');
  assert.equal(s2[1], -0.7152);
  assert.equal(s2[3], -0.2126);
  // grayscale(1) applied to basis vectors reads off the luma columns:
  const g = filterMatrixFor('grayscale', 1);
  approxArray(applyRaw(g, [1, 0, 0]), [0.2126, 0.2126, 0.2126], EPS, 'red basis -> luma_R column');
  approxArray(applyRaw(g, [0, 1, 0]), [0.7152, 0.7152, 0.7152], EPS, 'green basis -> luma_G column');
  approxArray(applyRaw(g, [0, 0, 1]), [0.0722, 0.0722, 0.0722], EPS, 'blue basis -> luma_B column');
});
