// M1028: CSS Filter Effects numeric matrix verification.
// Pure-Node tests against W3C Filter Effects Level 1 Sec.6 reference values:
// per-function matrices (brightness/contrast/grayscale/sepia/invert/saturate/
// hue-rotate), amount clamping, omitted-argument defaults, % vs number and
// angle-unit parsing, left-to-right chain composition order, and the
// row-major column-vector layout consumed by blur.mjs/filter-exec.mjs.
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
  parseCssFilter,
  buildFilterMatrix,
  buildFilterState,
  filterMatrixFor,
  composeFilterMatrices,
  applyFilterMatrix,
  multiplyColorMatrices,
  omittedFilterDefault,
} = await import(srcModuleUrl('filters.mjs'));

const EPS = 1e-12;

function applyRaw(fnResult, rgb) {
  // Unclamped per-channel evaluation (no [0,1] clamp, no premultiply):
  // exposes exactly what the matrix+offset encode.
  const m = fnResult.matrix;
  const o = fnResult.offset;
  return [
    m[0] * rgb[0] + m[1] * rgb[1] + m[2] * rgb[2] + o[0],
    m[3] * rgb[0] + m[4] * rgb[1] + m[5] * rgb[2] + o[1],
    m[6] * rgb[0] + m[7] * rgb[1] + m[8] * rgb[2] + o[2],
  ];
}

function assertMatrixEq(actual, expected, label) {
  approxArray(actual, expected, EPS, label);
}

test('M1028 contrast: intercept is 0.5 - 0.5*c (contrast(2) maps 0 -> -0.5, 1 -> 1.5, 0.5 -> 0.5)', () => {
  const c = filterMatrixFor('contrast', 2);
  approxArray(c.matrix, [2, 0, 0, 0, 2, 0, 0, 0, 2]);
  approxArray(c.offset, [-0.5, -0.5, -0.5], EPS, 'intercept 0.5 - 0.5*2 = -0.5 (sign-flip bug would give +0.5)');
  approxArray(applyRaw(c, [0, 0, 0]), [-0.5, -0.5, -0.5]);
  approxArray(applyRaw(c, [1, 1, 1]), [1.5, 1.5, 1.5]);
  approxArray(applyRaw(c, [0.5, 0.5, 0.5]), [0.5, 0.5, 0.5], EPS, 'mid-gray is the fixed point at any contrast');

  const half = filterMatrixFor('contrast', 0.5);
  approxArray(half.offset, [0.25, 0.25, 0.25], EPS, 'contrast(0.5) intercept 0.5 - 0.25 = 0.25');
  approxArray(applyRaw(half, [0, 1, 0.4]), [0.25, 0.75, 0.45]);

  const zero = filterMatrixFor('contrast', 0);
  approxArray(applyRaw(zero, [0.9, 0.1, 0.3]), [0.5, 0.5, 0.5], EPS, 'contrast(0) is flat mid-gray per spec');

  const identity = filterMatrixFor('contrast', 1);
  approxArray(identity.matrix, [1, 0, 0, 0, 1, 0, 0, 0, 1]);
  approxArray(identity.offset, [0, 0, 0]);
});

test('M1028 brightness: pure scale with no in-matrix clamp (output clamp happens per step)', () => {
  const b = filterMatrixFor('brightness', 2);
  approxArray(b.matrix, [2, 0, 0, 0, 2, 0, 0, 0, 2]);
  approxArray(b.offset, [0, 0, 0]);
  approxArray(applyRaw(b, [0.8, 0.3, 0.1]), [1.6, 0.6, 0.2], EPS, 'raw matrix output exceeds 1 (no clamp inside the matrix)');
  // applyFilterMatrix clamps after the step (stepwise contract):
  approxArray(applyFilterMatrix(b.matrix, [0.8, 0.3, 0.1], b.offset), [1, 0.6, 0.2], EPS);

  const dark = filterMatrixFor('brightness', 0);
  approxArray(applyRaw(dark, [0.9, 0.5, 0.2]), [0, 0, 0]);

  // >100% is allowed and unclamped above 1:
  assertMatrixEq(filterMatrixFor('brightness', 3).matrix, [3, 0, 0, 0, 3, 0, 0, 0, 3], 'brightness(3)');
  assertMatrixEq(filterMatrixFor('brightness', '300%').matrix, [3, 0, 0, 0, 3, 0, 0, 0, 3], 'brightness(300%) === brightness(3)');
});

test('M1028 amount clamping: negative -> 0, grayscale/sepia/invert/opacity clamp to [0,1], >1 allowed elsewhere', () => {
  // Negatives clamp to 0 in the direct API (CSS parser rejects them instead):
  assertMatrixEq(filterMatrixFor('brightness', -1).matrix, filterMatrixFor('brightness', 0).matrix, 'brightness(-1) clamps to 0');
  assertMatrixEq(filterMatrixFor('contrast', -2).matrix, filterMatrixFor('contrast', 0).matrix, 'contrast(-2) clamps to 0');
  assertMatrixEq(filterMatrixFor('contrast', -2).offset, [0.5, 0.5, 0.5], 'clamped contrast(0) intercept');
  assertMatrixEq(filterMatrixFor('saturate', -0.5).matrix, filterMatrixFor('saturate', 0).matrix, 'saturate(-0.5) clamps to 0');

  // Unit-interval functions clamp both ends:
  assertMatrixEq(filterMatrixFor('grayscale', -0.5).matrix, filterMatrixFor('grayscale', 0).matrix, 'grayscale(-0.5) === identity');
  assertMatrixEq(filterMatrixFor('grayscale', 2).matrix, filterMatrixFor('grayscale', 1).matrix, 'grayscale(2) clamps to 1');
  assertMatrixEq(filterMatrixFor('sepia', 5).matrix, filterMatrixFor('sepia', 1).matrix, 'sepia(5) clamps to 1');
  assert.equal(filterMatrixFor('invert', -1).offset[0], 0, 'invert(-1) clamps to 0');
  assertMatrixEq(filterMatrixFor('invert', 3).offset, [1, 1, 1], 'invert(3) clamps to 1');
  assert.equal(filterMatrixFor('opacity', 2).alpha, 1, 'opacity(2) clamps to 1');
  assert.equal(filterMatrixFor('opacity', -0.25).alpha, 0, 'opacity(-0.25) clamps to 0');

  // contrast/saturate/brightness are NOT clamped above 1:
  assert.equal(filterMatrixFor('contrast', 4).matrix[0], 4);
  // saturate(4) green diagonal = (1-4)*0.7152 + 4 = 1.8544:
  approxEqual(filterMatrixFor('saturate', 4).matrix[4], 1.8544, EPS, 'saturate(4) green diag unclamped');
});

test('M1028 grayscale: interpolates identity <-> Rec.709 luma matrix [0.2126, 0.7152, 0.0722]', () => {
  const full = filterMatrixFor('grayscale', 1);
  for (let row = 0; row < 3; row += 1) {
    approxArray(full.matrix.slice(row * 3, row * 3 + 3), [0.2126, 0.7152, 0.0722], EPS, `grayscale(1) row ${row}`);
  }
  approxArray(full.offset, [0, 0, 0]);
  approxArray(applyRaw(full, [1, 0.4, 0.2]), [0.51312, 0.51312, 0.51312], 1e-12, 'luma of [1,.4,.2] = .2126 + .4*.7152 + .2*.0722');

  const none = filterMatrixFor('grayscale', 0);
  assertMatrixEq(none.matrix, [1, 0, 0, 0, 1, 0, 0, 0, 1], 'grayscale(0) is identity');

  const half = filterMatrixFor('grayscale', 0.5);
  assertMatrixEq(half.matrix, [
    0.6063, 0.3576, 0.0361,
    0.1063, 0.8576, 0.0361,
    0.1063, 0.3576, 0.5361,
  ], 'grayscale(0.5) = 0.5*I + 0.5*luma');

  const quarter = filterMatrixFor('grayscale', 0.25);
  assertMatrixEq(quarter.matrix, [
    0.80315, 0.1788, 0.01805,
    0.05315, 0.9288, 0.01805,
    0.05315, 0.1788, 0.76805,
  ], 'grayscale(0.25) = 0.75*I + 0.25*luma');
});

test('M1028 sepia: interpolates identity <-> spec sepia matrix', () => {
  const full = filterMatrixFor('sepia', 1);
  assertMatrixEq(full.matrix, [
    0.393, 0.769, 0.189,
    0.349, 0.686, 0.168,
    0.272, 0.534, 0.131,
  ], 'sepia(1) spec matrix');
  approxArray(full.offset, [0, 0, 0]);

  const none = filterMatrixFor('sepia', 0);
  assertMatrixEq(none.matrix, [1, 0, 0, 0, 1, 0, 0, 0, 1], 'sepia(0) is identity');

  const half = filterMatrixFor('sepia', 0.5);
  assertMatrixEq(half.matrix, [
    0.6965, 0.3845, 0.0945,
    0.1745, 0.843, 0.084,
    0.136, 0.267, 0.5655,
  ], 'sepia(0.5) = 0.5*I + 0.5*sepia');
});

test('M1028 invert: a = 1 - 2p diagonal with offset p (invert(0.5) maps everything to 0.5 grey)', () => {
  const full = filterMatrixFor('invert', 1);
  assertMatrixEq(full.matrix, [-1, 0, 0, 0, -1, 0, 0, 0, -1], 'invert(1) diagonal');
  approxArray(full.offset, [1, 1, 1]);
  approxArray(applyRaw(full, [0.2, 0.7, 0.9]), [0.8, 0.3, 0.1]);

  const mid = filterMatrixFor('invert', 0.5);
  assertMatrixEq(mid.matrix, [0, 0, 0, 0, 0, 0, 0, 0, 0], 'invert(0.5) zero matrix');
  approxArray(mid.offset, [0.5, 0.5, 0.5]);
  approxArray(applyRaw(mid, [0.1, 0.9, 0.42]), [0.5, 0.5, 0.5], EPS, 'invert(0.5) collapses any colour to mid-grey');

  const quarter = filterMatrixFor('invert', 0.25);
  assertMatrixEq(quarter.matrix, [0.5, 0, 0, 0, 0.5, 0, 0, 0, 0.5], 'invert(0.25) diagonal 1-2p');
  approxArray(quarter.offset, [0.25, 0.25, 0.25]);
  approxArray(applyRaw(quarter, [1, 0, 0.8]), [0.75, 0.25, 0.65]);

  const none = filterMatrixFor('invert', 0);
  assertMatrixEq(none.matrix, [1, 0, 0, 0, 1, 0, 0, 0, 1], 'invert(0) is identity');
  approxArray(none.offset, [0, 0, 0]);
});

test('M1028 saturate: s=0 is luma, s=1 identity, s>1 extrapolates (spec coefficients)', () => {
  const zero = filterMatrixFor('saturate', 0);
  for (let row = 0; row < 3; row += 1) {
    approxArray(zero.matrix.slice(row * 3, row * 3 + 3), [0.2126, 0.7152, 0.0722], EPS, `saturate(0) row ${row} = grayscale(1)`);
  }
  assertMatrixEq(zero.matrix, filterMatrixFor('grayscale', 1).matrix, 'saturate(0) === grayscale(1)');

  const one = filterMatrixFor('saturate', 1);
  assertMatrixEq(one.matrix, [1, 0, 0, 0, 1, 0, 0, 0, 1], 'saturate(1) is identity');

  // Spec form: rows are (1-s)*luma + s*e_i.
  const two = filterMatrixFor('saturate', 2);
  assertMatrixEq(two.matrix, [
    1.7874, -0.7152, -0.0722,
    -0.2126, 1.2848, -0.0722,
    -0.2126, -0.7152, 1.9278,
  ], 'saturate(2) extrapolated matrix');
  // Grey input is invariant at every saturation:
  approxArray(applyRaw(two, [0.4, 0.4, 0.4]), [0.4, 0.4, 0.4], EPS, 'grey fixed point under saturate(2)');
});

test('M1028 hue-rotate: SVG feColorMatrix hueRotate coefficients, angle units, negatives, no normalization', () => {
  // hue-rotate(0) is exactly identity; 360deg returns to identity.
  const h0 = filterMatrixFor('hue-rotate', 0);
  assertMatrixEq(h0.matrix, [1, 0, 0, 0, 1, 0, 0, 0, 1], 'hue-rotate(0)');
  const h360 = filterMatrixFor('hue-rotate', 360);
  approxArray(h360.matrix, [1, 0, 0, 0, 1, 0, 0, 0, 1], 1e-12, 'hue-rotate(360)');

  // Spec SVG type="hueRotate" matrix at 90deg (cos=0, sin=1), luma Rec.709:
  // [0.2126 0.7152 0.0722-0.9278? ...] — assert against the closed form:
  const L = [0.2126, 0.7152, 0.0722];
  const h90 = filterMatrixFor('hue-rotate', 90);
  const expected90 = [
    L[0] - L[0], L[1] - L[1], L[2] + (1 - L[2]),
    L[0] + 0.143, L[1] + 0.140, L[2] - 0.283,
    L[0] - (1 - L[0]), L[1] + L[1], L[2] + L[2],
  ];
  assertMatrixEq(h90.matrix, expected90, 'hue-rotate(90deg) spec coefficients (sin=1, cos=0)');
  // Pure red hue-rotates toward green: r collapses to ~0, g rises, b stays ~0.
  const red = applyRaw(h90, [1, 0, 0]);
  approxEqual(red[0], 0, EPS, 'hue90(red).r');
  approxEqual(red[1], 0.3556, EPS, 'hue90(red).g');
  approxEqual(red[2], -0.5748, EPS, 'hue90(red).b raw (clamped to 0 by the stepwise pipeline)');

  // Every row sums to 1 (grey invariance) at an arbitrary angle:
  const h37 = filterMatrixFor('hue-rotate', 37);
  for (let row = 0; row < 3; row += 1) {
    approxEqual(h37.matrix[row * 3] + h37.matrix[row * 3 + 1] + h37.matrix[row * 3 + 2], 1, EPS, `hue37 row ${row} sum`);
  }
  approxArray(applyRaw(h37, [0.3, 0.3, 0.3]), [0.3, 0.3, 0.3], 1e-12, 'grey invariant under hue-rotate');

  // Angle units all denote the same rotation; negatives are honoured.
  const viaTurn = filterMatrixFor('hue-rotate', '0.25turn');
  assertMatrixEq(viaTurn.matrix, h90.matrix, '0.25turn === 90deg');
  const viaGrad = filterMatrixFor('hue-rotate', '100grad');
  assertMatrixEq(viaGrad.matrix, h90.matrix, '100grad === 90deg');
  const viaRad = filterMatrixFor('hue-rotate', `${Math.PI / 2}rad`);
  approxArray(viaRad.matrix, h90.matrix, 1e-12, 'pi/2 rad === 90deg');
  const neg = filterMatrixFor('hue-rotate', -90);
  const pos270 = filterMatrixFor('hue-rotate', 270);
  approxArray(neg.matrix, pos270.matrix, 1e-12, '-90deg === 270deg (periodic, not clamped to [0,360])');
  const negTurn = filterMatrixFor('hue-rotate', '-0.25turn');
  approxArray(negTurn.matrix, neg.matrix, 1e-12, '-0.25turn === -90deg');

  // Stored angle is NOT normalized (animations beyond 360deg stay observable),
  // while the matrix itself is periodic:
  assert.equal(parseCssFilter('hue-rotate(750deg)').hueRotateDeg, 750);
  assert.equal(parseCssFilter('hue-rotate(-90deg)').hueRotateDeg, -90);
  assertMatrixEq(filterMatrixFor('hue-rotate', 750).matrix, filterMatrixFor('hue-rotate', 30).matrix, '750deg matrix === 30deg matrix');
  assertMatrixEq(filterMatrixFor('hue-rotate', '750deg').matrix, filterMatrixFor('hue-rotate', 30).matrix, '750deg string === 30deg');
});

test('M1028 omitted-argument defaults: grayscale/sepia/invert -> 1, others -> identity defaults', () => {
  assert.equal(omittedFilterDefault('grayscale'), 1);
  assert.equal(omittedFilterDefault('sepia'), 1);
  assert.equal(omittedFilterDefault('invert'), 1);
  assert.equal(omittedFilterDefault('brightness'), 1);
  assert.equal(omittedFilterDefault('contrast'), 1);
  assert.equal(omittedFilterDefault('saturate'), 1);
  assert.equal(omittedFilterDefault('opacity'), 1);
  assert.equal(omittedFilterDefault('hue-rotate'), 0);
  assert.equal(omittedFilterDefault('bogus'), undefined);

  assertMatrixEq(filterMatrixFor('grayscale', undefined).matrix, filterMatrixFor('grayscale', 1).matrix, 'grayscale() omitted === grayscale(1)');
  assertMatrixEq(filterMatrixFor('sepia', null).matrix, filterMatrixFor('sepia', 1).matrix, 'sepia(null) === sepia(1)');
  assertMatrixEq(filterMatrixFor('invert', '').matrix, filterMatrixFor('invert', 1).matrix, 'invert("") === invert(1)');
  assertMatrixEq(filterMatrixFor('brightness', undefined).matrix, [1, 0, 0, 0, 1, 0, 0, 0, 1], 'brightness() omitted === identity');
  assertMatrixEq(filterMatrixFor('hue-rotate', undefined).matrix, [1, 0, 0, 0, 1, 0, 0, 0, 1], 'hue-rotate() omitted === identity');
  assert.equal(filterMatrixFor('opacity', undefined).alpha, 1);

  // The CSS chain path resolves the same defaults (existing behaviour, pinned):
  const parsed = parseCssFilter('grayscale() sepia() invert()');
  assert.equal(parsed.grayscale, 1);
  assert.equal(parsed.sepia, 1);
  assert.equal(parsed.invert, 1);
  const state = buildFilterState('grayscale()');
  assert.equal(state.steps[0].name, 'grayscale');
  assertMatrixEq(state.steps[0].matrix, filterMatrixFor('grayscale', 1).matrix, 'buildFilterState grayscale() matrix');
});

test('M1028 amount parsing: % and bare numbers are interchangeable at every entry point', () => {
  assertMatrixEq(filterMatrixFor('brightness', '200%').matrix, filterMatrixFor('brightness', 2).matrix, 'brightness("200%")');
  assertMatrixEq(filterMatrixFor('contrast', '200%').matrix, filterMatrixFor('contrast', 2).matrix, 'contrast("200%")');
  assertMatrixEq(filterMatrixFor('contrast', '200%').offset, [-0.5, -0.5, -0.5], 'contrast("200%") intercept');
  assertMatrixEq(filterMatrixFor('grayscale', '50%').matrix, filterMatrixFor('grayscale', 0.5).matrix, 'grayscale("50%")');
  assertMatrixEq(filterMatrixFor('saturate', '0%').matrix, filterMatrixFor('saturate', 0).matrix, 'saturate("0%")');
  assertMatrixEq(filterMatrixFor('invert', '25%').offset, [0.25, 0.25, 0.25], 'invert("25%")');
  assert.equal(filterMatrixFor('opacity', '25%').alpha, 0.25);

  // CSS chain: percents above 100% stay unclamped for brightness/contrast/saturate,
  // and clamp to 1 for grayscale/sepia/invert/opacity.
  const r = parseCssFilter('brightness(250%) contrast(200%) saturate(300%) grayscale(150%) sepia(200%) invert(150%) opacity(50%)');
  assert.equal(r.brightness, 2.5);
  assert.equal(r.contrast, 2);
  assert.equal(r.saturate, 3);
  assert.equal(r.grayscale, 1);
  assert.equal(r.sepia, 1);
  assert.equal(r.invert, 1);
  assert.equal(r.opacity, 0.5);
  assert.equal(r.supported, true);

  // CSS Filter Effects 1 §6.1 forbids negative values for every
  // <number-percentage> filter function (canonical parseFilterList rejects the
  // whole chain), while the direct filterMatrixFor API clamps them:
  for (const bad of ['brightness(-1)', 'contrast(-1)', 'saturate(-1)', 'grayscale(-0.5)', 'sepia(-1)', 'invert(-1)', 'opacity(-0.5)']) {
    const parsed = parseCssFilter(bad);
    assert.equal(parsed.supported, false, `${bad} unsupported in CSS parser`);
    assert.ok(parsed.unsupported.includes(bad.slice(0, bad.indexOf('('))), `${bad} reported unsupported`);
  }
});

test('M1028 chain order: leftmost function applies first (stepwise, clamp after every step)', () => {
  // brightness(2) then contrast(0.5) on 0.8: 1.6 -> clamp 1.0 -> 0.75.
  const forward = buildFilterMatrix('brightness(2) contrast(0.5)');
  approxArray(applyFilterMatrix(forward, [0.8, 0.8, 0.8]), [0.75, 0.75, 0.75], EPS, 'stepwise forward');
  // Reversed order differs: contrast(0.5) first: 0.65, then brightness(2): 1.3 -> clamp 1.
  const reversed = buildFilterMatrix('contrast(0.5) brightness(2)');
  approxArray(applyFilterMatrix(reversed, [0.8, 0.8, 0.8]), [1, 1, 1], EPS, 'reversed chain is not equal (order matters)');

  // brightness(2) grayscale(1) on pure red: clamp [2,0,0] -> [1,0,0] -> luma 0.2126.
  const chain = buildFilterMatrix('brightness(2) grayscale(1)');
  approxArray(applyFilterMatrix(chain, [1, 0, 0]), [0.2126, 0.2126, 0.2126], EPS, 'intermediate clamp before grayscale');

  // Manual per-step application must equal the chain descriptor exactly:
  const manual = applyFilterMatrix(filterMatrixFor('contrast', 0.5).matrix, applyFilterMatrix(filterMatrixFor('brightness', 2).matrix, [0.8, 0.8, 0.8], [0, 0, 0]).slice(0, 3), filterMatrixFor('contrast', 0.5).offset);
  approxArray(manual, applyFilterMatrix(forward, [0.8, 0.8, 0.8]), EPS);
});

test('M1028 composition: composeFilterMatrices = M_n ... M_2 M_1 with offset o_n + M_n(...o_1); multiplyColorMatrices is plain A*B', () => {
  // Non-commuting shear pair pins the multiplication convention:
  const A = [1, 2, 0, 0, 1, 0, 0, 0, 1];
  const B = [1, 0, 0, 3, 1, 0, 0, 0, 1];
  assertMatrixEq(multiplyColorMatrices(A, B), [7, 2, 0, 3, 1, 0, 0, 0, 1], 'A*B (row-major, column vectors)');
  assertMatrixEq(multiplyColorMatrices(B, A), [1, 2, 0, 3, 7, 0, 0, 0, 1], 'B*A differs (non-commutative)');

  // Affine composition: brightness(2) then contrast(0.5) composes to scale 1, offset 0.25
  // (without intermediate clamp): v -> 2v -> 0.5*(2v) + 0.25 = v + 0.25.
  const composed = composeFilterMatrices([filterMatrixFor('brightness', 2), filterMatrixFor('contrast', 0.5)]);
  assertMatrixEq(composed.matrix, [1, 0, 0, 0, 1, 0, 0, 0, 1], 'composed scale');
  approxArray(composed.offset, [0.25, 0.25, 0.25], EPS, 'composed offset o2 + M2*o1');
  assert.equal(composed.alpha, 1);

  // Composed (unclamped) evaluation equals sequential raw evaluation:
  const steps = [filterMatrixFor('sepia', 0.7), filterMatrixFor('hue-rotate', 40), filterMatrixFor('contrast', 1.3)];
  const comp = composeFilterMatrices(steps);
  const v = [0.2, 0.5, 0.8];
  let seq = v;
  for (const step of steps) seq = applyRaw(step, seq);
  approxArray(applyRaw(comp, v), seq, 1e-12, 'composed single matrix === sequential raw application');

  // Empty composition is identity:
  const empty = composeFilterMatrices([]);
  assertMatrixEq(empty.matrix, [1, 0, 0, 0, 1, 0, 0, 0, 1], 'empty compose');
  approxArray(empty.offset, [0, 0, 0]);
});

test('M1028 repeated-function composition (parse summary folds) vs stepwise truth', () => {
  // grayscale fold 1-(1-a)(1-b) matches true matrix composition exactly (the
  // luma matrix is idempotent, so the family is closed under composition):
  assert.equal(parseCssFilter('grayscale(0.5) grayscale(0.5)').grayscale, 0.75);
  const g = filterMatrixFor('grayscale', 0.5);
  approxArray(multiplyColorMatrices(g.matrix, g.matrix), filterMatrixFor('grayscale', 0.75).matrix, 1e-12, 'grayscale .5 composed twice === .75');
  // sepia's summary fold is only diagnostic: the sepia matrix is not
  // idempotent, so sepia(0.5) twice is NOT sepia(0.75) stepwise.
  assert.equal(parseCssFilter('sepia(0.5) sepia(0.5)').sepia, 0.75);
  const sepiaTwice = applyRaw(filterMatrixFor('sepia', 0.5), applyRaw(filterMatrixFor('sepia', 0.5), [0.9, 0.4, 0.2]));
  approxArray(sepiaTwice, [0.78573265, 0.599089825, 0.4387598], 1e-12, 'sepia(0.5) applied twice (raw, unclamped)');
  const sepia75 = applyRaw(filterMatrixFor('sepia', 0.75), [0.9, 0.4, 0.2]);
  approxEqual(sepia75[0], 0.749325, 1e-12, 'single sepia(0.75) red channel differs from the double application');

  // saturate folds by multiplication and composition agrees:
  assert.equal(parseCssFilter('saturate(2) saturate(0.5)').saturate, 1);
  approxArray(
    multiplyColorMatrices(filterMatrixFor('saturate', 2).matrix, filterMatrixFor('saturate', 0.5).matrix),
    [1, 0, 0, 0, 1, 0, 0, 0, 1], 1e-12, 'saturate(2) then saturate(0.5) composes to identity');

  // invert fold is a+b-2ab (NOT 1-(1-a)(1-b)): invert(1) twice is identity.
  assert.equal(parseCssFilter('invert(1) invert(1)').invert, 0, 'invert(1) . invert(1) === invert(0)');
  assert.equal(parseCssFilter('invert(0.25) invert(0.75)').invert, 0.625);
  const invComp = composeFilterMatrices([filterMatrixFor('invert', 0.25), filterMatrixFor('invert', 0.75)]);
  assertMatrixEq(invComp.matrix, filterMatrixFor('invert', 0.625).matrix, 'invert composition matrix');
  approxArray(invComp.offset, [0.625, 0.625, 0.625], EPS, 'invert composition offset');

  // contrast folds by multiplication in the summary, but stepwise clamping means
  // contrast(2) contrast(0.5) is NOT identity (summary is diagnostic only):
  assert.equal(parseCssFilter('contrast(2) contrast(0.5)').contrast, 1);
  const stepwise = applyFilterMatrix(buildFilterMatrix('contrast(2) contrast(0.5)'), [0.1, 0.1, 0.1]);
  approxArray(stepwise, [0.25, 0.25, 0.25], EPS, '0.1 -> clamp(2*0.1-0.5)=0 -> 0.5*0+0.25');
  assert.notDeepEqual(stepwise, [0.1, 0.1, 0.1], 'folded summary would wrongly predict identity');

  // hue-rotate folds by addition (angles commute):
  assert.equal(parseCssFilter('hue-rotate(30deg) hue-rotate(60deg)').hueRotateDeg, 90);
  assert.equal(parseCssFilter('brightness(2) brightness(0.5)').brightness, 1);
});

test('M1028 layout contract: row-major column-vector matrices match the shader packing order', () => {
  // grayscale(1) first row must be the luma weights in R,G,B order — this is
  // the exact flat order uploaded to u_filterMatrixData and dotted with
  // (c.r, c.g, c.b) in blur.mjs applyFilterSteps.
  const g = filterMatrixFor('grayscale', 1).matrix;
  approxArray(g.slice(0, 3), [0.2126, 0.7152, 0.0722], EPS, 'row 0 = luma weights (r,g,b order)');
  const pureGreen = applyRaw(filterMatrixFor('grayscale', 1), [0, 1, 0]);
  approxArray(pureGreen, [0.7152, 0.7152, 0.7152], EPS, 'pure green luma dominates');
  const pureBlue = applyRaw(filterMatrixFor('grayscale', 1), [0, 0, 1]);
  approxArray(pureBlue, [0.0722, 0.0722, 0.0722], EPS, 'pure blue luma');
  const pureRed = applyRaw(filterMatrixFor('grayscale', 1), [1, 0, 0]);
  approxArray(pureRed, [0.2126, 0.2126, 0.2126], EPS, 'pure red luma');
});

test('M1028 still rejects non-finite / garbage amounts (clamping never swallows NaN)', () => {
  assert.throws(() => filterMatrixFor('brightness', Number.NaN), RangeError);
  assert.throws(() => filterMatrixFor('contrast', Infinity), RangeError);
  assert.throws(() => filterMatrixFor('grayscale', 'banana'), RangeError);
  assert.throws(() => filterMatrixFor('brightness', '12px'), RangeError);
  assert.throws(() => filterMatrixFor('hue-rotate', 'banana'), RangeError);
  assert.throws(() => filterMatrixFor('hue-rotate', Number.NaN), RangeError);
  assert.throws(() => filterMatrixFor('bogus', 1), RangeError);
  assert.throws(() => filterMatrixFor('bogus', undefined), RangeError);
});
