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
  FILTER_LUMA_WEIGHTS,
  FILTER_MAX_OPS,
} = await import(srcModuleUrl('filters.mjs'));

test('filters: parseCssFilter parses chained brightness/grayscale/blur/contrast/saturate', () => {
  const r = parseCssFilter('brightness(0.8) grayscale(1) blur(4px) contrast(1.2) saturate(1.5)');
  assert.equal(r.brightness, Math.fround(0.8));
  assert.equal(r.grayscale, 1);
  assert.equal(r.contrast, Math.fround(1.2));
  assert.equal(r.saturate, 1.5);
  assert.equal(r.blurPx, 4);
  assert.equal(r.supported, true);
  assert.deepEqual(r.unsupported, []);
  assert.equal(r.functions.length, 5);
});

test('filters: parseCssFilter handles none, empty, whitespace, defaults and percentage arguments', () => {
  for (const s of ['none', 'NONE', '', '   ']) {
    const r = parseCssFilter(s);
    assert.equal(r.supported, true);
    assert.equal(r.brightness, 1);
    assert.equal(r.grayscale, 0);
    assert.equal(r.contrast, 1);
    assert.equal(r.saturate, 1);
    assert.equal(r.blurPx, 0);
  }
  const r = parseCssFilter('brightness(80%) grayscale(50%) contrast(1.1) saturate(0%) invert(100%) opacity(0.5) hue-rotate(90deg)');
  assert.equal(r.brightness, Math.fround(0.8));
  assert.equal(r.grayscale, 0.5);
  assert.equal(r.contrast, Math.fround(1.1));
  assert.equal(r.saturate, 0);
  assert.equal(r.invert, 1);
  assert.equal(r.opacity, 0.5);
  assert.equal(r.hueRotateDeg, 90);
  assert.equal(r.supported, true);

  const defaults = parseCssFilter('grayscale() brightness() blur(0)');
  assert.equal(defaults.grayscale, 1);
  assert.equal(defaults.brightness, 1);
  assert.equal(defaults.blurPx, 0);
  assert.equal(defaults.supported, true);

  const blurEmpty = parseCssFilter('blur()');
  assert.equal(blurEmpty.supported, true, 'blur() with no argument is valid per W3C');
  assert.equal(blurEmpty.blurPx, 0, 'W3C Filter Effects 6.1: blur() omitted argument defaults to 0px');
  assert.equal(blurEmpty.functions[0].value, 0);
});

test('filters: hue-rotate angles are not normalized modulo 360 (animations beyond 360deg stay observable)', () => {
  assert.equal(parseCssFilter('hue-rotate(750deg)').hueRotateDeg, 750);
  assert.equal(parseCssFilter('hue-rotate(750deg)').hueRotate, 750);
  assert.equal(parseCssFilter('hue-rotate(400deg) hue-rotate(-50deg)').hueRotateDeg, 350);
  const raw = parseCssFilter('hue-rotate(750deg)');
  const wrapped = filterMatrixFor('hue-rotate', raw.hueRotateDeg);
  const periodic = filterMatrixFor('hue-rotate', 30);
  approxArray(wrapped.matrix, periodic.matrix, 1e-12, 'matrix is periodic while stored angle is not normalized');
});

test('filters: parseCssFilter records unsupported functions and rejects invalid or nested arguments', () => {
  // M1454: canonical parseFilterList parses drop-shadow into an executable
  // structured record; it is no longer reported unsupported.
  const ds = parseCssFilter('drop-shadow(0 5px 6px rgba(0,0,0,0.35))');
  assert.equal(ds.supported, true);
  assert.deepEqual(ds.unsupported, []);
  assert.equal(ds.functions.length, 1);
  assert.equal(ds.functions[0].name, 'drop-shadow');
  assert.equal(ds.functions[0].value.type, 'drop-shadow');
  assert.equal(ds.functions[0].value.offsetX, 0);
  assert.equal(ds.functions[0].value.offsetY, 5);
  assert.equal(ds.functions[0].value.blur, 6);
  approxArray(
    [ds.functions[0].value.color.r, ds.functions[0].value.color.g, ds.functions[0].value.color.b, ds.functions[0].value.color.a],
    [0, 0, 0, Math.fround(0.35)],
    1e-12,
  );

  const u = parseCssFilter('url("filter.svg#blur")');
  assert.equal(u.supported, false);
  assert.ok(u.unsupported.includes('url'));

  const unknown = parseCssFilter('bloom(2) brightness(1.1)');
  assert.equal(unknown.supported, false);
  assert.ok(unknown.unsupported.includes('bloom'));
  assert.equal(unknown.brightness, Math.fround(1.1), 'supported sibling functions still parse');

  for (const bad of [
    'brightness(-0.2)',
    'contrast(-1)',
    'saturate(-0.5)',
    'blur(-4px)',
    'brightness(abc)',
    'grayscale(0.5) garbage',
    'brightness(0.5',
    'nested(blur(4px))',
    '1px solid red',
  ]) {
    const r = parseCssFilter(bad);
    assert.equal(r.supported, false, `expected unsupported for ${bad}`);
    assert.ok(r.unsupported.length > 0, `unsupported list populated for ${bad}`);
  }

  // Canonical values.mjs length grammar: font-relative and calc() lengths are
  // valid CSS <length> values and resolve to px (blur(4em) -> 64px at 16px default).
  assert.equal(parseCssFilter('blur(4em)').supported, true);
  assert.equal(parseCssFilter('blur(4em)').blurPx, 64);
  assert.equal(parseCssFilter('blur(calc(2px))').supported, true);
  assert.equal(parseCssFilter('blur(calc(2px))').blurPx, 2);
});

test('filters: FILTER_MAX_OPS counts only color matrix steps; opacity() always folds into alpha and never reports chain>8', () => {
  assert.equal(FILTER_MAX_OPS, 8);

  // opacity() consumes no matrix slot (baseline parseCssFilterChain folds it into alpha first).
  const nineOpacity = parseCssFilter('opacity(0.9)'.repeat(9));
  assert.equal(nineOpacity.supported, true, '9 opacity() calls are within the 8 matrix-step budget');
  assert.deepEqual(nineOpacity.unsupported, []);
  approxEqual(nineOpacity.opacity, Math.fround(0.9) ** 9, 1e-12);

  const nineMatrix = parseCssFilter('brightness(1.1)'.repeat(9));
  assert.equal(nineMatrix.supported, false);
  assert.ok(nineMatrix.unsupported.includes('chain>8'), 'unsupported uses baseline chain>8 label');
  assert.ok(nineMatrix.warnings.includes('chain>8'));

  const withOpacity = parseCssFilter('blur(2px) brightness(1) contrast(1) saturate(1) grayscale(0) sepia(0) invert(0) hue-rotate(0deg) opacity(1)');
  assert.equal(withOpacity.supported, true, 'blur and trailing opacity do not count toward the 8-step matrix limit');

  const state = buildFilterState('brightness(1.1)'.repeat(10));
  assert.equal(state.supported, false);
  assert.ok(state.unsupported.includes('chain>8'));
  assert.equal(state.steps.length, 8, 'steps truncated to FILTER_MAX_OPS for shader loop bounds');
  assert.equal(state.truncated, true);

  // 7 matrix steps + 2 opacity(): legal chain; every matrix step (incl. trailing hue-rotate) is kept.
  const mixed = buildFilterState('opacity(0.5) opacity(0.5) brightness(1.1) contrast(1.1) saturate(1.1) grayscale(0.1) sepia(0.1) invert(0.1) hue-rotate(30deg)');
  assert.equal(mixed.supported, true);
  assert.deepEqual(mixed.unsupported, []);
  assert.equal(mixed.truncated, false);
  assert.equal(mixed.stepCount, 7);
  assert.deepEqual(
    mixed.steps.map((s) => s.name),
    ['brightness', 'contrast', 'saturate', 'grayscale', 'sepia', 'invert', 'hue-rotate'],
    'opacity() is folded before the matrix budget; hue-rotate is not dropped',
  );
  approxEqual(mixed.alpha, 0.25, 1e-12);
  const mixedOut = applyFilterMatrix(mixed, [0.2, 0.4, 0.6]);
  approxArray(mixedOut, [0.09898006925604422, 0.10302495098059475, 0.1653385724662157, 0.25], 1e-9, '7-step clamped chain + alpha 0.25');
  let ref = [0.2, 0.4, 0.6];
  for (const [name, value] of [
    ['brightness', Math.fround(1.1)], ['contrast', Math.fround(1.1)], ['saturate', Math.fround(1.1)],
    ['grayscale', Math.fround(0.1)], ['sepia', Math.fround(0.1)], ['invert', Math.fround(0.1)],
    ['hue-rotate', 30],
  ]) {
    ref = applyFilterMatrix(filterMatrixFor(name, value), ref).slice(0, 3);
  }
  approxArray(mixedOut.slice(0, 3), ref.map((v) => v * 0.25), 1e-12, 'all 7 matrix steps incl. hue-rotate retained');

  // 9 opacity() + 1 matrix step: legal, all opacity factors folded into alpha.
  const ninePlusOne = buildFilterState('opacity(0.5)'.repeat(9) + 'brightness(2)');
  assert.equal(ninePlusOne.supported, true);
  assert.deepEqual(ninePlusOne.unsupported, []);
  assert.equal(ninePlusOne.truncated, false);
  assert.equal(ninePlusOne.steps.length, 1);
  assert.equal(ninePlusOne.steps[0].name, 'brightness');
  approxEqual(ninePlusOne.alpha, 0.5 ** 9, 1e-15);
  approxArray(
    applyFilterMatrix(ninePlusOne, [0.3, 0.3, 0.3]),
    [0.6 * 0.5 ** 9, 0.6 * 0.5 ** 9, 0.6 * 0.5 ** 9, 0.5 ** 9],
    1e-12,
  );

  // Opacity placed after the 8th matrix step still folds into alpha for an over-budget chain.
  const overflow = buildFilterState('brightness(1)'.repeat(9) + 'opacity(0.5)');
  assert.equal(overflow.supported, false);
  assert.ok(overflow.unsupported.includes('chain>8'));
  assert.equal(overflow.steps.length, 8);
  assert.equal(overflow.truncated, true);
  approxEqual(overflow.alpha, 0.5, 1e-12, 'opacity beyond the matrix cap still folds into alpha');
});

test('filters: blur() sums multiple radii and keeps functions in order while numeric fields summarize', () => {
  const r = parseCssFilter('blur(2px) brightness(1.5) blur(3px) brightness(0.5)');
  assert.equal(r.blurPx, 5);
  approxEqual(r.brightness, 0.75);
  assert.equal(r.functions[0].name, 'blur');
  assert.equal(r.functions[1].name, 'brightness');
  assert.equal(r.functions[2].name, 'blur');
});

test('filters: grayscale matrix uses CSS luma weights 0.2126 / 0.7152 / 0.0722 and preserves luminance for grey input', () => {
  approxArray(Array.from(FILTER_LUMA_WEIGHTS), [0.2126, 0.7152, 0.0722], 1e-15);
  const g1 = filterMatrixFor('grayscale', 1);
  const [r, gg, b] = [1, 0.4, 0.2];
  const out = applyFilterMatrix(g1.matrix, [r, gg, b], g1.offset);
  const expectedY = 0.2126 * r + 0.7152 * gg + 0.0722 * b;
  approxEqual(out[0], expectedY, 1e-12, 'grayscale red out');
  approxEqual(out[1], expectedY, 1e-12, 'grayscale green out');
  approxEqual(out[2], expectedY, 1e-12, 'grayscale blue out');
  approxEqual(g1.matrix[0] + g1.matrix[1] + g1.matrix[2], 1, 1e-12, 'rows sum to 1 at full grayscale');

  const half = filterMatrixFor('grayscale', 0.5);
  const outHalf = applyFilterMatrix(half.matrix, [r, gg, b], half.offset);
  approxEqual(outHalf[0], (r + expectedY) / 2, 1e-12);
});

test('filters: brightness/contrast/saturate/invert/opacity formulas match CSS filter spec', () => {
  const br = filterMatrixFor('brightness', 0.8);
  approxArray(br.matrix, [0.8, 0, 0, 0, 0.8, 0, 0, 0, 0.8]);
  const brOut = applyFilterMatrix(br.matrix, [1, 0.5, 0.25], br.offset);
  approxArray(brOut.slice(0, 3), [0.8, 0.4, 0.2], 1e-12);

  const ct = filterMatrixFor('contrast', 1.5);
  const ctOut = applyFilterMatrix(ct.matrix, [0.5, 0.5, 0.5], ct.offset);
  approxArray(ctOut.slice(0, 3), [0.5, 0.5, 0.5], 1e-12, 'mid-grey fixed point under contrast');
  const ctBlackRaw = ct.matrix[0] * 0 + ct.offset[0];
  approxEqual(ctBlackRaw, -0.25, 1e-12, 'contrast(1.5) black offset = 0.5 - 0.5*c = -0.25');
  const ctBlack = applyFilterMatrix(ct.matrix, [0, 0, 0], ct.offset);
  approxArray(ctBlack.slice(0, 3), [0, 0, 0], 1e-12, 'clamped black stays 0');
  const ctLower = filterMatrixFor('contrast', 0.5);
  approxArray(applyFilterMatrix(ctLower.matrix, [0, 0, 0], ctLower.offset).slice(0, 3), [0.25, 0.25, 0.25], 1e-12, 'contrast(0.5) black lifts to 0.25');

  const sat0 = filterMatrixFor('saturate', 0);
  const sat1 = filterMatrixFor('saturate', 1);
  const satGray = applyFilterMatrix(sat0.matrix, [0.9, 0.2, 0.1], sat0.offset);
  const y = 0.2126 * 0.9 + 0.7152 * 0.2 + 0.0722 * 0.1;
  approxArray(satGray.slice(0, 3), [y, y, y], 1e-12);
  approxArray(applyFilterMatrix(sat1.matrix, [0.9, 0.2, 0.1]).slice(0, 3), [0.9, 0.2, 0.1], 1e-12);

  const inv = filterMatrixFor('invert', 0.5);
  approxArray(inv.offset, [0.5, 0.5, 0.5]);
  approxArray(applyFilterMatrix(inv.matrix, [1, 1, 1], inv.offset).slice(0, 3), [0.5, 0.5, 0.5], 1e-12);

  const op = filterMatrixFor('opacity', 0.25);
  assert.equal(op.alpha, 0.25);
  approxArray(op.matrix, [1, 0, 0, 0, 1, 0, 0, 0, 1]);

  const hue0 = filterMatrixFor('hue-rotate', 0);
  approxArray(applyFilterMatrix(hue0.matrix, [0.3, 0.6, 0.9], hue0.offset).slice(0, 3), [0.3, 0.6, 0.9], 1e-12);
  const hueFull = filterMatrixFor('hue-rotate', 360);
  approxArray(applyFilterMatrix(hueFull.matrix, [0.3, 0.6, 0.9]).slice(0, 3), [0.3, 0.6, 0.9], 1e-12);
  const hueSum = filterMatrixFor('hue-rotate', 37);
  for (let row = 0; row < 3; row += 1) {
    approxEqual(hueSum.matrix[row * 3] + hueSum.matrix[row * 3 + 1] + hueSum.matrix[row * 3 + 2], 1, 1e-12, `hue row ${row} sum`);
  }
});

test('filters: buildFilterMatrix returns a stepwise descriptor (kind filter-steps) with per-step matrices and alpha', () => {
  const m = buildFilterMatrix('grayscale', 1);
  assert.equal(m.kind, 'filter-steps');
  assert.equal(m.steps.length, 1);
  assert.equal(m.steps[0].name, 'grayscale');
  approxEqual(m.steps[0].matrix[1], 0.7152, 1e-12);
  assert.equal(m.steps[0].offset.length, 3);
  assert.equal(m.clampEachStep, true);
  assert.equal(m.alpha, 1);

  const chain = buildFilterMatrix('brightness(2) grayscale(1)');
  assert.equal(chain.kind, 'filter-steps');
  assert.equal(chain.steps.length, 2);
  assert.equal(chain.steps[0].name, 'brightness');
  assert.equal(chain.steps[1].name, 'grayscale');
  assert.equal(chain.stepCount, 2);

  const state = buildFilterMatrix('opacity(0.5) contrast(2)');
  assert.equal(state.alpha, 0.5);
  assert.equal(state.steps.length, 1);
  assert.equal(state.steps[0].name, 'contrast');

  const fromObject = buildFilterMatrix({ filter: 'brightness(2) contrast(0.5)' });
  assert.equal(fromObject.steps.length, 2);
  const fromSingle = buildFilterMatrix('contrast', 0.5);
  assert.equal(fromSingle.steps.length, 1);
  approxArray(fromSingle.steps[0].offset, [0.25, 0.25, 0.25]);
});

test('filters: stepwise clamp matches Chrome (brightness(2) contrast(0.5) on 0.8 gives 0.75), composed single matrix gives 1.0', () => {
  const descriptor = buildFilterMatrix('brightness(2) contrast(0.5)');
  assert.equal(descriptor.steps.length, 2);
  const stepwise = applyFilterMatrix(descriptor, [0.8, 0.8, 0.8]);
  approxArray(stepwise, [0.75, 0.75, 0.75], 1e-12, 'stepwise clamp: 1.6 -> clamp 1.0 -> 0.5*1 + 0.25');

  // Explicit offline single-matrix composition is NOT equivalent (the negative case docs/03 9.3 calls out).
  const composed = composeFilterMatrices(descriptor.steps);
  const single = applyFilterMatrix(composed.matrix, [0.8, 0.8, 0.8], composed.offset);
  approxArray(single, [1, 1, 1], 1e-12, 'single composed matrix clamps only at the end');
  assert.notDeepEqual(stepwise, single);

  const chain = applyFilterMatrix(buildFilterMatrix('brightness(2) grayscale(1)'), [1, 0, 0]);
  approxArray(chain, [0.2126, 0.2126, 0.2126], 1e-12, 'brightness clamps [2,0,0] to [1,0,0] before grayscale');
  const state2 = buildFilterMatrix('brightness(2) grayscale(1)');
  const composed2 = composeFilterMatrices(state2.steps);
  approxEqual(applyFilterMatrix(composed2.matrix, [1, 0, 0], composed2.offset)[0], 0.4252, 1e-12, 'single matrix would double the luma');
});

test('filters: buildFilterState tracks per-step matrices (preserving clamp semantics), combined matrix and alpha', () => {
  const st = buildFilterState('brightness(1.5) contrast(1.2) opacity(0.6) blur(3px)');
  assert.equal(st.brightness, 1.5);
  assert.equal(st.contrast, Math.fround(1.2));
  assert.equal(st.blurPx, 3);
  assert.equal(st.opacity, Math.fround(0.6));
  approxEqual(st.alpha, Math.fround(0.6));
  assert.equal(st.clampEachStep, true);
  assert.equal(st.stepCount, 2);
  assert.equal(st.truncated, false);
  assert.equal(st.needsOffscreenPass, true);
  assert.equal(st.steps.length, 2, 'opacity is folded into filterAlpha rather than stored as a matrix step');
  assert.deepEqual(st.steps.map((s) => s.name), ['brightness', 'contrast']);
  for (const step of st.steps) {
    assert.equal(step.matrix.length, 9);
    assert.equal(step.offset.length, 3);
  }
  assert.equal(st.matrix.length, 9);
  assert.equal(st.offset.length, 3);
});

test('filters: applyFilterMatrix reads offset/alpha metadata on Array-form matrices and documents premultiplied RGB output', () => {
  const contrast = filterMatrixFor('contrast', 0.5);
  const contrastArray = contrast.matrix.slice();
  Object.defineProperties(contrastArray, {
    offset: { value: contrast.offset.slice(), enumerable: false },
  });
  assert.deepEqual(applyFilterMatrix(contrastArray, [0, 0, 0]), [0.25, 0.25, 0.25], 'array metadata offset is honored');

  const identityAlpha = [1, 0, 0, 0, 1, 0, 0, 0, 1];
  Object.defineProperty(identityAlpha, 'alpha', { value: 0.5, enumerable: false });
  const outAlpha = applyFilterMatrix(identityAlpha, [1, 1, 1]);
  assert.equal(outAlpha.length, 4, 'alpha appended when filter alpha != 1');
  assert.equal(outAlpha[3], 0.5, 'array metadata alpha is honored');
  approxArray(outAlpha, [0.5, 0.5, 0.5, 0.5], 1e-12, 'returned RGB channels are premultiplied by the returned alpha');

  // buildFilterMatrix descriptor forms
  const fromContrast = applyFilterMatrix(buildFilterMatrix('contrast(0.5)'), [0, 0, 0]);
  approxArray(fromContrast, [0.25, 0.25, 0.25], 1e-12, 'contrast(0.5) on black gives 0.25');
  const fromOpacity = applyFilterMatrix(buildFilterMatrix('opacity(0.5)'), [1, 1, 1]);
  assert.equal(fromOpacity.length, 4);
  assert.equal(fromOpacity[3], 0.5, 'opacity(0.5) returns alpha 0.5');
  approxArray(fromOpacity, [0.5, 0.5, 0.5, 0.5], 1e-12);

  // positional overrides win over metadata
  assert.deepEqual(applyFilterMatrix(contrastArray, [0, 0, 0], [0, 0, 0]), [0, 0, 0]);
  const overridden = applyFilterMatrix(identityAlpha, [1, 1, 1], undefined, 1);
  assert.deepEqual(overridden, [1, 1, 1]);

  // non-premultiplied input with its own alpha: alpha out = aIn * filterAlpha, RGB premultiplied once
  const withInputAlpha = applyFilterMatrix(buildFilterMatrix('opacity(0.5)'), [1, 0.5, 0.25, 0.8]);
  approxArray(withInputAlpha, [0.4, 0.2, 0.1, 0.4], 1e-12);
});

test('filters: buildFilterMatrix accepts matrix objects, filterMatrixFor output, array matrices and none/empty CSS defaults', () => {
  // { matrix, offset, alpha } object (e.g. filterMatrixFor output) must not silently become identity.
  const contrast = filterMatrixFor('contrast', 0.5);
  const fromMatrixObj = buildFilterMatrix(contrast);
  assert.equal(fromMatrixObj.kind, 'filter-steps');
  assert.equal(fromMatrixObj.steps.length, 1);
  approxArray(fromMatrixObj.steps[0].matrix, contrast.matrix, 1e-15);
  approxArray(fromMatrixObj.steps[0].offset, [0.25, 0.25, 0.25], 1e-15);
  assert.equal(fromMatrixObj.alpha, 1);
  approxArray(applyFilterMatrix(fromMatrixObj, [0, 0, 0]), [0.25, 0.25, 0.25], 1e-12, 'filterMatrixFor(contrast, 0.5) result applies');

  const explicit = buildFilterMatrix({
    matrix: filterMatrixFor('brightness', 0.5).matrix,
    offset: [0.1, 0.2, 0.3],
    alpha: 0.5,
  });
  assert.equal(explicit.steps.length, 1);
  assert.equal(explicit.alpha, 0.5);
  approxArray(applyFilterMatrix(explicit, [1, 1, 1]), [0.3, 0.35, 0.4, 0.5], 1e-12, 'matrix + offset + alpha applied and premultiplied');

  // Array-form matrix with own offset/alpha metadata (legacy attachMatrixMeta shape).
  const metaArray = contrast.matrix.slice();
  Object.defineProperties(metaArray, {
    offset: { value: [0.25, 0.25, 0.25], enumerable: false },
    alpha: { value: 1, enumerable: false },
  });
  approxArray(applyFilterMatrix(buildFilterMatrix(metaArray), [0, 0, 0]), [0.25, 0.25, 0.25], 1e-12, 'array-form matrix metadata honored');

  // CSS default filter values return an empty step descriptor instead of throwing.
  for (const emptyInput of ['none', 'NONE', '', '   ', undefined, null]) {
    const d = buildFilterMatrix(emptyInput);
    assert.equal(d.kind, 'filter-steps');
    assert.deepEqual(d.steps, []);
    assert.equal(d.alpha, 1);
    assert.equal(d.stepCount, 0);
    assert.equal(d.supported, true);
    assert.equal(d.truncated, false);
    assert.equal(d.hasColorOps, false);
    approxArray(applyFilterMatrix(d, [0.2, 0.3, 0.4]), [0.2, 0.3, 0.4], 1e-12);
  }

  // Invalid matrix shapes still raise structured errors; unknown filter functions report unsupported.
  assert.throws(() => buildFilterMatrix({ matrix: [1, 0, 0] }), TypeError);
  assert.throws(() => buildFilterMatrix({ matrix: [1, 0, 0, 0, 1, 0, 0, 0, Number.NaN] }), RangeError);
  assert.throws(() => buildFilterMatrix([1, 2, 3]), TypeError);
  assert.throws(() => buildFilterMatrix('nonexistent', 1), RangeError);
  const unknown = buildFilterMatrix('nonexistent(1)');
  assert.equal(unknown.supported, false);
  assert.ok(unknown.unsupported.includes('nonexistent'));
  assert.deepEqual(unknown.steps, []);
});

test('filters: composeFilterMatrices multiplies affine steps in order (M2*M1, o2 + M2*o1) and preserves alpha', () => {
  const a = filterMatrixFor('brightness', 2);
  const b = filterMatrixFor('contrast', 1.5);
  const c = composeFilterMatrices([a, b]);
  const v = [0.3, 0.4, 0.5];
  const raw = applyFilterMatrix(b.matrix, [0.3 * 2, 0.4 * 2, 0.5 * 2], b.offset).slice(0, 3);
  // stepwise (first step's unclamped output since 2*0.3 <= 1): chained application
  const seq = applyFilterMatrix(b.matrix, [0.6, 0.8, 1], b.offset).slice(0, 3);
  const combined = applyFilterMatrix(c.matrix, v, c.offset).slice(0, 3);
  approxArray(combined, seq, 1e-12);
  approxArray(raw, seq, 1e-12);

  const withOpacity = composeFilterMatrices([a, b, filterMatrixFor('opacity', 0.5)]);
  approxEqual(withOpacity.alpha, 0.5);

  const ab = multiplyColorMatrices([1, 2, 0, 0, 1, 0, 0, 0, 1], [1, 0, 3, 0, 1, 0, 0, 0, 1]);
  approxArray(ab, [1, 2, 3, 0, 1, 0, 0, 0, 1]);
});

test('filters: invalid filterMatrixFor/applyFilterMatrix arguments throw; out-of-range amounts clamp per CSS rules', () => {
  assert.deepEqual(filterMatrixFor('brightness', -1), filterMatrixFor('brightness', 0), 'direct API clamps negative brightness to 0');
  assert.throws(() => filterMatrixFor('contrast', Number.NaN), RangeError);
  assert.throws(() => filterMatrixFor('nonexistent', 1), RangeError);
  assert.throws(() => applyFilterMatrix(null, [0, 0, 0]), TypeError);
  assert.throws(() => applyFilterMatrix([1, 2, 3], [0, 0, 0]), TypeError);
  assert.throws(() => applyFilterMatrix([1, 0, 0, 0, 1, 0, 0, 0, 1], [0, 0]), TypeError);
  const g = filterMatrixFor('grayscale', 2);
  assert.deepEqual(g.matrix, filterMatrixFor('grayscale', 1).matrix);
  const inv = filterMatrixFor('invert', -0.5);
  assert.equal(inv.offset[0], 0);
});

test('filters: buildFilterMatrix rejects non-finite offset/alpha entries instead of silently zeroing them', () => {
  const identity = [1, 0, 0, 0, 1, 0, 0, 0, 1];
  assert.throws(() => buildFilterMatrix({ matrix: identity, offset: ['x', 0, 0] }), RangeError);
  assert.throws(() => buildFilterMatrix({ matrix: identity, offset: [0, undefined, 0] }), RangeError);
  assert.throws(() => buildFilterMatrix({ matrix: identity, offsets: [0, 0, 'one'] }), RangeError);
  const numericStrings = buildFilterMatrix({ matrix: identity, offsets: ['0', '0', '1'] });
  assert.deepEqual(numericStrings.steps[0].offset, [0, 0, 1]);
  assert.throws(() => buildFilterMatrix({ matrix: identity, offset: [0, Number.NaN, 0] }), RangeError);
  assert.throws(() => buildFilterMatrix({ matrix: identity, offset: [0, Number.POSITIVE_INFINITY, 0] }), RangeError);
  assert.throws(() => buildFilterMatrix({ matrix: identity, alpha: 'opaque' }), RangeError);
  const arrayMeta = identity.slice();
  arrayMeta.offset = ['bad', 0, 0];
  assert.throws(() => buildFilterMatrix(arrayMeta), RangeError);

  const valid = buildFilterMatrix({ matrix: identity, offset: ['0.25', 0.5, -1], alpha: '0.5' });
  assert.deepEqual(valid.steps[0].offset, [0.25, 0.5, -1]);
  assert.deepEqual(valid.composed.offset, [0.25, 0.5, -1]);
  approxEqual(valid.alpha, 0.5);
  assert.throws(() => buildFilterMatrix({ matrix: identity, offset: [0, 0] }), RangeError);
  assert.throws(() => buildFilterMatrix({ matrix: identity, offset: 'bad' }), TypeError);
});
